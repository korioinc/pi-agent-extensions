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
import openbotSessionAffinityExtension from "../index.ts";
import {
  OPENBOT_CUSTOM_ENDPOINTS_ENV,
  OPENBOT_CUSTOM_ENDPOINTS_SYMBOL,
  OPENBOT_MCP_SERVERS_ENV,
  OPENBOT_MCP_SERVERS_SYMBOL,
  T3_HOST_ENV_KEYS,
} from "../src/host.ts";

interface CapturedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown>;
}

interface EndpointSpec {
  readonly id: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly compat?: Readonly<Record<string, unknown>>;
  readonly registerAsOpenBotCustom?: boolean;
}

const MANAGED_ENV_KEYS = [
  ...T3_HOST_ENV_KEYS,
  OPENBOT_MCP_SERVERS_ENV,
  OPENBOT_CUSTOM_ENDPOINTS_ENV,
  "PI_CODING_AGENT_DIR",
] as const;

async function startCaptureServer(t: TestContext) {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed: unknown = rawBody.length > 0 ? JSON.parse(rawBody) : {};
      const body =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      const model = typeof body.model === "string" ? body.model : "test-model";
      const sseBody = [
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1797654000, model, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}`,
        "",
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1797654000, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
        "",
        "data: [DONE]",
        "",
      ].join("\n");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseBody);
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
    requests,
  };
}

function isolateOpenBotEnv(t: TestContext, agentDir: string): void {
  const globalRecord = globalThis as Record<PropertyKey, unknown>;
  const hadMcp = Object.hasOwn(globalRecord, OPENBOT_MCP_SERVERS_SYMBOL);
  const originalMcp = globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
  const hadEndpoints = Object.hasOwn(globalRecord, OPENBOT_CUSTOM_ENDPOINTS_SYMBOL);
  const originalEndpoints = globalRecord[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL];
  const originalEnv = new Map<string, string | undefined>();

  for (const key of MANAGED_ENV_KEYS) {
    originalEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  delete globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
  delete globalRecord[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL];
  process.env.PI_CODING_AGENT_DIR = agentDir;

  t.after(() => {
    for (const key of MANAGED_ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (hadMcp) globalRecord[OPENBOT_MCP_SERVERS_SYMBOL] = originalMcp;
    else delete globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
    if (hadEndpoints) globalRecord[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL] = originalEndpoints;
    else delete globalRecord[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL];
  });
}

function createProviderFactory(
  endpoints: readonly EndpointSpec[],
  options: { readonly moveEnvToSymbol?: boolean } = {},
): ExtensionFactory {
  return (pi) => {
    if (options.moveEnvToSymbol) {
      const globalRecord = globalThis as Record<PropertyKey, unknown>;
      globalRecord[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL] ??= process.env[OPENBOT_CUSTOM_ENDPOINTS_ENV];
      delete process.env[OPENBOT_CUSTOM_ENDPOINTS_ENV];
    }
    for (const endpoint of endpoints) {
      pi.registerProvider(endpoint.id, {
        name: endpoint.id,
        baseUrl: endpoint.baseUrl,
        api: "openai-completions",
        apiKey: endpoint.apiKey ?? "test-key",
        authHeader: true,
        ...(endpoint.headers ? { headers: { ...endpoint.headers } } : {}),
        models: [
          {
            type: "chat",
            id: "codex-pooler-hermes/gpt-6.3-astra",
            name: "Test Model",
            reasoning: false,
            input: ["text"],
            ...(endpoint.compat ? { compat: { ...endpoint.compat } } : {}),
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 4_096,
          },
        ],
      });
    }
  };
}

async function createTestSession(
  t: TestContext,
  endpoints: readonly EndpointSpec[],
  options: { readonly affinityFirst?: boolean; readonly useEnvPayload?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "pi-openbot-session-affinity-int-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  isolateOpenBotEnv(t, root);

  const customPayload = JSON.stringify(
    endpoints
      .filter((endpoint) => endpoint.registerAsOpenBotCustom !== false)
      .map((endpoint) => ({ id: endpoint.id })),
  );
  if (options.useEnvPayload) {
    process.env[OPENBOT_CUSTOM_ENDPOINTS_ENV] = customPayload;
  } else {
    (globalThis as Record<PropertyKey, unknown>)[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL] = customPayload;
  }

  const providerFactory = createProviderFactory(endpoints, {
    moveEnvToSymbol: options.useEnvPayload === true,
  });
  const extensionFactories = options.affinityFirst
    ? [openbotSessionAffinityExtension, providerFactory]
    : [providerFactory, openbotSessionAffinityExtension];

  const settings = SettingsManager.inMemory({ retry: { enabled: false } });
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    settingsManager: settings,
    noExtensions: true,
    extensionFactories,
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

  const selectProvider = async (providerId: string) => {
    const model = session.modelRuntime.getModel(providerId, "codex-pooler-hermes/gpt-6.3-astra");
    assert.ok(model);
    await session.setModel(model);
  };

  await selectProvider(endpoints[0]!.id);

  const runPrompt = async (text: string) => {
    await session.prompt(text);
    const last = session.state.messages.at(-1);
    assert.ok(last && last.role === "assistant");
    assert.equal(last.stopReason, "stop");
  };

  return { session, selectProvider, runPrompt };
}

test("sends consistent session affinity headers across turns without mutating prompt_cache_key", async (t) => {
  const server = await startCaptureServer(t);
  const { session, runPrompt } = await createTestSession(t, [
    {
      id: "local",
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsLongCacheRetention: false,
      },
    },
  ]);

  const initialSessionId = session.sessionId;
  await runPrompt("first turn");
  await runPrompt("second turn");

  assert.equal(server.requests.length, 2);
  for (const request of server.requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.headers["session-id"], initialSessionId);
    assert.equal(request.headers["x-session-affinity"], initialSessionId);
    assert.equal(request.headers["x-client-request-id"], initialSessionId);
    assert.equal(request.headers.authorization, "Bearer test-key");
    assert.equal("prompt_cache_key" in request.body, false);
  }
});

test("supports loading before OpenBot custom-endpoints extension with non-local provider IDs", async (t) => {
  const server = await startCaptureServer(t);
  const { session, runPrompt } = await createTestSession(
    t,
    [
      {
        id: "magpie-gateway",
        baseUrl: server.baseUrl,
        compat: {
          supportsStore: false,
          supportsDeveloperRole: false,
          supportsLongCacheRetention: false,
        },
      },
    ],
    { affinityFirst: true, useEnvPayload: true },
  );

  await runPrompt("hello");

  assert.equal(server.requests.length, 1);
  const headers = server.requests[0]!.headers;
  assert.equal(headers["session-id"], session.sessionId);
  assert.equal(headers["x-session-affinity"], session.sessionId);
  assert.equal(headers["x-client-request-id"], session.sessionId);
});

test("preserves case-insensitive static endpoint headers while filling missing affinity headers", async (t) => {
  const server = await startCaptureServer(t);
  const { session, runPrompt } = await createTestSession(t, [
    {
      id: "local",
      baseUrl: server.baseUrl,
      headers: { "Session-Id": "static-override" },
    },
  ]);

  await runPrompt("hello");

  assert.equal(server.requests.length, 1);
  const headers = server.requests[0]!.headers;
  assert.equal(headers["session-id"], "static-override");
  assert.equal(headers["x-session-affinity"], session.sessionId);
  assert.equal(headers["x-client-request-id"], session.sessionId);
});

test("honors sendSessionAffinityHeaders false and sessionAffinityFormat overrides", async (t) => {
  const server = await startCaptureServer(t);
  const { session, selectProvider, runPrompt } = await createTestSession(t, [
    {
      id: "opt-out",
      baseUrl: server.baseUrl,
      compat: { sendSessionAffinityHeaders: false },
    },
    {
      id: "nosession",
      baseUrl: server.baseUrl,
      compat: { sessionAffinityFormat: "openai-nosession" },
    },
    {
      id: "or-format",
      baseUrl: server.baseUrl,
      compat: { sessionAffinityFormat: "openrouter" },
    },
    {
      id: "non-custom",
      baseUrl: server.baseUrl,
      registerAsOpenBotCustom: false,
    },
  ]);

  await runPrompt("opt-out turn");
  await selectProvider("nosession");
  await runPrompt("nosession turn");
  await selectProvider("or-format");
  await runPrompt("or-format turn");
  await selectProvider("non-custom");
  await runPrompt("non-custom turn");

  assert.equal(server.requests.length, 4);

  assert.equal(server.requests[0]!.headers["session-id"], undefined);
  assert.equal(server.requests[0]!.headers["x-session-affinity"], undefined);
  assert.equal(server.requests[0]!.headers["x-client-request-id"], undefined);
  assert.equal(server.requests[0]!.headers["x-session-id"], undefined);

  assert.equal(server.requests[1]!.headers["session-id"], undefined);
  assert.equal(server.requests[1]!.headers["x-session-affinity"], session.sessionId);
  assert.equal(server.requests[1]!.headers["x-client-request-id"], session.sessionId);

  assert.equal(server.requests[2]!.headers["session-id"], undefined);
  assert.equal(server.requests[2]!.headers["x-session-affinity"], undefined);
  assert.equal(server.requests[2]!.headers["x-client-request-id"], undefined);
  assert.equal(server.requests[2]!.headers["x-session-id"], session.sessionId);

  assert.equal(server.requests[3]!.headers["session-id"], undefined);
  assert.equal(server.requests[3]!.headers["x-session-affinity"], undefined);
  assert.equal(server.requests[3]!.headers["x-client-request-id"], undefined);
  assert.equal(server.requests[3]!.headers["x-session-id"], undefined);
});

test("uses the new session ID after starting a new session", async (t) => {
  const server = await startCaptureServer(t);
  const { session, runPrompt } = await createTestSession(t, [
    {
      id: "local",
      baseUrl: server.baseUrl,
    },
  ]);

  const firstSessionId = session.sessionId;
  await runPrompt("turn in first session");

  session.sessionManager.newSession();
  const secondSessionId = session.sessionId;
  assert.notEqual(secondSessionId, firstSessionId);

  await runPrompt("turn in second session");

  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[0]!.headers["session-id"], firstSessionId);
  assert.equal(server.requests[0]!.headers["x-session-affinity"], firstSessionId);
  assert.equal(server.requests[0]!.headers["x-client-request-id"], firstSessionId);
  assert.equal(server.requests[1]!.headers["session-id"], secondSessionId);
  assert.equal(server.requests[1]!.headers["x-session-affinity"], secondSessionId);
  assert.equal(server.requests[1]!.headers["x-client-request-id"], secondSessionId);
});
