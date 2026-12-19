import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import openbotFailoverGuardExtension from "../index.ts";
import {
  FALLBACK_RESET_DELAY_MS,
  MAX_RESET_DELAY_MS,
  isOpenBotBalanceDiagnostic,
  parseOpenBotResetDelayMs,
} from "../src/reset-delay.ts";

interface MockResponse {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body: string;
}

const OPENBOT_MCP_SERVERS_SYMBOL = Symbol.for("openbot.pi.mcpServers");
const SSE_OK_BODY = [
  `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1797654000, model: "codex-pooler-hermes/gpt-6.3-astra", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}`,
  "",
  `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1797654000, model: "codex-pooler-hermes/gpt-6.3-astra", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
  "",
  "data: [DONE]",
  "",
].join("\n");

async function startMockServer(t: TestContext, responses: MockResponse[]) {
  let requestCount = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      const next = responses[Math.min(requestCount, responses.length - 1)];
      requestCount += 1;
      res.writeHead(next.status, {
        "content-type": "application/json",
        ...next.headers,
      });
      res.end(next.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    getRequestCount: () => requestCount,
  };
}

async function runSingleTurn(
  t: TestContext,
  options: {
    readonly baseUrl: string;
    readonly withGuard: boolean;
    readonly retryEnabled: boolean;
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
  },
) {
  const root = await mkdtemp(join(tmpdir(), "pi-openbot-failover-guard-int-"));
  const globalRecord = globalThis as Record<PropertyKey, unknown>;
  const hadSymbol = Object.hasOwn(globalRecord, OPENBOT_MCP_SERVERS_SYMBOL);
  const originalSymbol = globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
  globalRecord[OPENBOT_MCP_SERVERS_SYMBOL] = [];
  t.after(async () => {
    if (hadSymbol) globalRecord[OPENBOT_MCP_SERVERS_SYMBOL] = originalSymbol;
    else delete globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
    await rm(root, { recursive: true, force: true });
  });

  const registerProvider: ExtensionFactory = (pi) => {
    pi.registerProvider("local", {
      baseUrl: options.baseUrl,
      apiKey: "test-key",
      api: "openai-completions",
      models: [
        {
          id: "codex-pooler-hermes/gpt-6.3-astra",
          name: "Test Pool Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4_096,
        },
      ],
    });
  };

  const settings = SettingsManager.inMemory({
    retry: {
      enabled: options.retryEnabled,
      ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      ...(options.baseDelayMs !== undefined
        ? { baseDelayMs: options.baseDelayMs }
        : options.retryEnabled
          ? { baseDelayMs: 10 }
          : {}),
    },
  });
  const factories: ExtensionFactory[] = [registerProvider];
  if (options.withGuard) factories.push(openbotFailoverGuardExtension);

  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    settingsManager: settings,
    noExtensions: true,
    extensionFactories: factories,
  });
  await loader.reload();

  const { session, extensionsResult } = await createAgentSession({
    cwd: root,
    agentDir: root,
    settingsManager: settings,
    sessionManager: SessionManager.inMemory(root),
    resourceLoader: loader,
  });
  t.after(() => session.dispose());
  assert.deepEqual(extensionsResult.errors, []);

  const model = session.modelRuntime.getModel("local", "codex-pooler-hermes/gpt-6.3-astra");
  assert.ok(model);
  await session.setModel(model);

  const errors: string[] = [];
  let retryCount = 0;
  let lastAssistant: { stopReason?: string; errorMessage?: string } | undefined;
  session.subscribe((event) => {
    if (event.type === "auto_retry_start") {
      retryCount += 1;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      lastAssistant = {
        stopReason: event.message.stopReason,
        errorMessage:
          typeof event.message.errorMessage === "string" ? event.message.errorMessage : undefined,
      };
      if (event.message.stopReason === "error" && typeof event.message.errorMessage === "string") {
        errors.push(event.message.errorMessage);
      }
    }
  });

  const prompt = async () => {
    errors.length = 0;
    retryCount = 0;
    lastAssistant = undefined;
    await session.prompt("hello");
    return errors[errors.length - 1];
  };

  return {
    prompt,
    getErrors: () => [...errors],
    getLastAssistant: () => lastAssistant,
    getRetryCount: () => retryCount,
  };
}

test("baseline without guard reproduces OpenBot spent-balance misclassification", async (t) => {
  const server = await startMockServer(t, [
    {
      status: 429,
      headers: { "retry-after": "226800", "x-should-retry": "false" },
      body: JSON.stringify({
        error: {
          code: "insufficient_quota",
          message:
            "codex-pooler-hermes: upstream quota is exhausted until its reset time (out of its allowance: not asked again before Dec 21 23:00 UTC+0)",
          param: null,
          type: "rate_limit_error",
        },
      }),
    },
  ]);

  const { prompt } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: false,
    retryEnabled: true,
  });
  const errorMessage = await prompt();
  assert.ok(errorMessage);
  assert.equal(parseOpenBotResetDelayMs(errorMessage), null);
  assert.equal(isOpenBotBalanceDiagnostic(errorMessage), true);
  assert.equal(server.getRequestCount(), 1);
});

test("guard caps Magpie far-429 to 6h without retrying insufficient_quota", async (t) => {
  const server = await startMockServer(t, [
    {
      status: 429,
      headers: { "retry-after": "226800", "x-should-retry": "false" },
      body: JSON.stringify({
        error: {
          code: "insufficient_quota",
          message:
            "codex-pooler-hermes: upstream quota is exhausted until its reset time (out of its allowance: not asked again before Dec 21 23:00 UTC+0)",
          param: null,
          type: "rate_limit_error",
        },
      }),
    },
  ]);

  const { prompt } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: true,
    retryEnabled: true,
  });
  const errorMessage = await prompt();
  assert.ok(errorMessage);
  assert.match(errorMessage, /\(resets in 6h\)$/u);
  assert.equal(parseOpenBotResetDelayMs(errorMessage), MAX_RESET_DELAY_MS);
  assert.equal(server.getRequestCount(), 1);
});

test("guard preserves exact remaining delay under 6h for Magpie 429", async (t) => {
  const server = await startMockServer(t, [
    {
      status: 429,
      headers: { "retry-after": "9000", "x-should-retry": "false" },
      body: JSON.stringify({
        error: {
          code: "insufficient_quota",
          message: "codex-pooler-hermes: upstream quota is exhausted until its reset time",
          type: "rate_limit_error",
        },
      }),
    },
  ]);

  const { prompt } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: true,
    retryEnabled: true,
  });
  const errorMessage = await prompt();
  assert.ok(errorMessage);
  const parsedMs = parseOpenBotResetDelayMs(errorMessage);
  assert.ok(parsedMs !== null && parsedMs >= 8_990_000 && parsedMs <= 9_000_000);
});

test("guard reads direct Codex Pooler 429 resets_in_seconds without retrying", async (t) => {
  const server = await startMockServer(t, [
    {
      status: 429,
      headers: { "retry-after": "5400", "x-should-retry": "false" },
      body: JSON.stringify({
        error: {
          type: "usage_limit_reached",
          code: "quota_exhausted",
          message: "upstream quota is exhausted until its reset time",
          resets_in_seconds: 5400,
        },
      }),
    },
  ]);

  const { prompt, getRetryCount } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: true,
    retryEnabled: true,
  });
  const errorMessage = await prompt();
  assert.ok(errorMessage);
  assert.equal(parseOpenBotResetDelayMs(errorMessage), 5_400_000);
  assert.equal(isOpenBotBalanceDiagnostic(errorMessage), true);
  assert.equal(getRetryCount(), 0);
  assert.equal(server.getRequestCount(), 1);
});

test("guard fails fast on Hit #1 quota_exhausted far-429 with retry enabled", async (t) => {
  const server = await startMockServer(t, [
    {
      status: 429,
      headers: { "retry-after": "226800", "x-should-retry": "false" },
      body: JSON.stringify({
        error: {
          code: "quota_exhausted",
          message:
            "codex-pooler-hermes: upstream quota is exhausted until its reset time (HTTP 429, quota_exhausted, request id GPSimReq0001)",
          param: "model",
          resets_in_seconds: 226800,
          type: "usage_limit_reached",
        },
      }),
    },
  ]);

  const { prompt, getRetryCount } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: true,
    retryEnabled: true,
  });
  const errorMessage = await prompt();
  assert.ok(errorMessage);
  assert.equal(parseOpenBotResetDelayMs(errorMessage), MAX_RESET_DELAY_MS);
  assert.match(errorMessage, /\(quota exceeded; resets in 6h\)$/u);
  assert.equal(getRetryCount(), 0);
  assert.equal(server.getRequestCount(), 1);
});

test("guard fails fast on RetryAfterCap=60s Hit #2 with code null and retry enabled", async (t) => {
  const futureDate = new Date(Date.now() + 2 * 86_400_000 + 15 * 3_600_000);
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const heldLabel = `${months[futureDate.getUTCMonth()]} ${futureDate.getUTCDate()} ${String(futureDate.getUTCHours()).padStart(2, "0")}:${String(futureDate.getUTCMinutes()).padStart(2, "0")} UTC+0`;
  const server = await startMockServer(t, [
    {
      status: 429,
      headers: { "retry-after": "60" },
      body: JSON.stringify({
        error: {
          code: null,
          message: `codex-pooler-hermes: upstream quota is exhausted until its reset time (out of its allowance: not asked again before ${heldLabel})`,
          param: null,
          type: "rate_limit_error",
        },
      }),
    },
  ]);

  const { prompt, getRetryCount } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: true,
    retryEnabled: true,
  });
  const errorMessage = await prompt();
  assert.ok(errorMessage);
  assert.equal(parseOpenBotResetDelayMs(errorMessage), MAX_RESET_DELAY_MS);
  assert.match(errorMessage, /\(quota exceeded; resets in 6h\)$/u);
  assert.equal(getRetryCount(), 0);
  assert.equal(server.getRequestCount(), 1);
});

test("guard keeps Magpie restart 502 and 503 retryable until recovery", async (t) => {
  const server = await startMockServer(t, [
    {
      status: 502,
      body: JSON.stringify({ error: { message: "bad gateway" } }),
    },
    {
      status: 503,
      headers: { "retry-after": "5" },
      body: JSON.stringify({ error: { message: "service unavailable" } }),
    },
    {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: SSE_OK_BODY,
    },
  ]);

  const { prompt, getErrors, getLastAssistant, getRetryCount } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: true,
    retryEnabled: true,
    maxRetries: 5,
    baseDelayMs: 10,
  });
  await prompt();
  assert.equal(server.getRequestCount(), 3);
  assert.equal(getRetryCount(), 2);
  assert.equal(getLastAssistant()?.stopReason, "stop");
  for (const errorMessage of getErrors()) {
    assert.doesNotMatch(errorMessage, /resets in|quota exceeded/u);
  }
});

test("guard keeps short transient 429 rate limits retryable until recovery", async (t) => {
  const server = await startMockServer(t, [
    {
      status: 429,
      headers: { "retry-after": "5" },
      body: JSON.stringify({
        error: {
          code: null,
          message: "rate limit exceeded",
          param: null,
          type: "rate_limit_error",
        },
      }),
    },
    {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: SSE_OK_BODY,
    },
  ]);

  const { prompt, getErrors, getLastAssistant, getRetryCount } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: true,
    retryEnabled: true,
    maxRetries: 3,
    baseDelayMs: 10,
  });
  await prompt();
  assert.equal(server.getRequestCount(), 2);
  assert.equal(getRetryCount(), 1);
  assert.equal(getLastAssistant()?.stopReason, "stop");
  assert.equal(getErrors().length, 1);
  assert.match(getErrors()[0], /\(resets in 5s\)$/u);
  assert.doesNotMatch(getErrors()[0], /quota exceeded/u);
});

test("guard applies 10m fallback when Magpie 429 has no reset time", async (t) => {
  const server = await startMockServer(t, [
    {
      status: 429,
      headers: { "x-should-retry": "false" },
      body: JSON.stringify({
        error: {
          code: "insufficient_quota",
          message: "upstream quota exhausted",
          type: "rate_limit_error",
        },
      }),
    },
  ]);

  const { prompt } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: true,
    retryEnabled: true,
  });
  const errorMessage = await prompt();
  assert.ok(errorMessage);
  assert.equal(parseOpenBotResetDelayMs(errorMessage), FALLBACK_RESET_DELAY_MS);
  assert.equal(server.getRequestCount(), 1);
});

test("guard clears saved 429 response before a subsequent 500 turn", async (t) => {
  const server = await startMockServer(t, [
    {
      status: 429,
      headers: { "retry-after": "3600", "x-should-retry": "false" },
      body: JSON.stringify({
        error: {
          code: "insufficient_quota",
          message: "upstream quota exhausted",
          type: "rate_limit_error",
        },
      }),
    },
    {
      status: 500,
      headers: { "x-should-retry": "false" },
      body: JSON.stringify({
        error: {
          message: "internal server error",
          type: "server_error",
        },
      }),
    },
  ]);

  const { prompt } = await runSingleTurn(t, {
    baseUrl: server.baseUrl,
    withGuard: true,
    retryEnabled: false,
  });

  const firstError = await prompt();
  assert.ok(firstError);
  assert.equal(parseOpenBotResetDelayMs(firstError), 3_600_000);

  const secondError = await prompt();
  assert.ok(secondError);
  assert.equal(parseOpenBotResetDelayMs(secondError), null);
  assert.match(secondError, /internal server error/u);
});
