import assert from "node:assert/strict";
import test from "node:test";
import {
  OPENAI_AFFINITY_HEADERS,
  OPENAI_NOSESSION_AFFINITY_HEADERS,
  OPENROUTER_AFFINITY_HEADERS,
  applySessionAffinityHeaders,
  isOpenRouterBaseUrl,
  resolveAffinityHeaderNames,
  sanitizeSessionId,
  type MutableRequestHeaders,
} from "../src/affinity.ts";
import {
  OPENBOT_CUSTOM_ENDPOINTS_ENV,
  OPENBOT_CUSTOM_ENDPOINTS_SYMBOL,
  OPENBOT_MCP_SERVERS_ENV,
  OPENBOT_MCP_SERVERS_SYMBOL,
  T3_HOST_ENV_KEYS,
  getOpenBotCustomEndpointIds,
  isOpenBotPiHost,
} from "../src/host.ts";

test("isOpenBotPiHost handles markers, whitespace, non-array symbols, and T3 precedence", () => {
  assert.equal(isOpenBotPiHost({}, {}), false);
  assert.equal(isOpenBotPiHost({ [OPENBOT_MCP_SERVERS_ENV]: "   " }, {}), false);
  assert.equal(isOpenBotPiHost({ [OPENBOT_CUSTOM_ENDPOINTS_ENV]: "\n\t" }, {}), false);
  assert.equal(isOpenBotPiHost({}, { [OPENBOT_MCP_SERVERS_SYMBOL]: "not-an-array" }), false);
  assert.equal(isOpenBotPiHost({}, { [OPENBOT_CUSTOM_ENDPOINTS_SYMBOL]: "   " }), false);

  assert.equal(isOpenBotPiHost({}, { [OPENBOT_MCP_SERVERS_SYMBOL]: [] }), true);
  assert.equal(isOpenBotPiHost({ [OPENBOT_MCP_SERVERS_ENV]: "[]" }, {}), true);
  assert.equal(isOpenBotPiHost({}, { [OPENBOT_CUSTOM_ENDPOINTS_SYMBOL]: "[]" }), true);
  assert.equal(isOpenBotPiHost({ [OPENBOT_CUSTOM_ENDPOINTS_ENV]: "[]" }, {}), true);

  for (const key of T3_HOST_ENV_KEYS) {
    assert.equal(
      isOpenBotPiHost(
        {
          [key]: "value",
          [OPENBOT_MCP_SERVERS_ENV]: "[]",
          [OPENBOT_CUSTOM_ENDPOINTS_ENV]: "[]",
        },
        {
          [OPENBOT_MCP_SERVERS_SYMBOL]: [],
          [OPENBOT_CUSTOM_ENDPOINTS_SYMBOL]: "[]",
        },
      ),
      false,
      key,
    );
    assert.equal(isOpenBotPiHost({ [key]: "   ", [OPENBOT_MCP_SERVERS_ENV]: "[]" }, {}), true, key);
  }
});

test("getOpenBotCustomEndpointIds reads symbol before env without mutating sources", () => {
  const symbolPayload = JSON.stringify([
    { id: " local ", apiKey: "secret-a" },
    { id: "magpie-2" },
    { id: "" },
    { id: 123 },
    null,
    "invalid",
  ]);
  const envPayload = JSON.stringify([{ id: "from-env" }]);
  const env: Record<string, string | undefined> = { [OPENBOT_CUSTOM_ENDPOINTS_ENV]: envPayload };
  const globals: Record<PropertyKey, unknown> = {
    [OPENBOT_CUSTOM_ENDPOINTS_SYMBOL]: symbolPayload,
  };

  assert.deepEqual([...getOpenBotCustomEndpointIds(env, globals)], ["local", "magpie-2"]);
  assert.equal(env[OPENBOT_CUSTOM_ENDPOINTS_ENV], envPayload);
  assert.equal(globals[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL], symbolPayload);

  assert.deepEqual([...getOpenBotCustomEndpointIds(env, {})], ["from-env"]);
  assert.equal(env[OPENBOT_CUSTOM_ENDPOINTS_ENV], envPayload);

  assert.deepEqual(
    [...getOpenBotCustomEndpointIds({ [OPENBOT_CUSTOM_ENDPOINTS_ENV]: "{" }, {})],
    [],
  );
  assert.deepEqual(
    [...getOpenBotCustomEndpointIds({ [OPENBOT_CUSTOM_ENDPOINTS_ENV]: "{}" }, {})],
    [],
  );
  assert.deepEqual([...getOpenBotCustomEndpointIds({}, {})], []);
});

test("sanitizeSessionId trims valid ASCII and rejects invalid header values", () => {
  assert.equal(
    sanitizeSessionId("01a29183-1111-7222-8333-444455556666"),
    "01a29183-1111-7222-8333-444455556666",
  );
  assert.equal(sanitizeSessionId("  session-123  "), "session-123");
  assert.equal(sanitizeSessionId(undefined), undefined);
  assert.equal(sanitizeSessionId(null), undefined);
  assert.equal(sanitizeSessionId(42), undefined);
  assert.equal(sanitizeSessionId(""), undefined);
  assert.equal(sanitizeSessionId("   "), undefined);
  assert.equal(sanitizeSessionId("abc\r\nx-injected: 1"), undefined);
  assert.equal(sanitizeSessionId("abc\ndef"), undefined);
  assert.equal(sanitizeSessionId("abc\0def"), undefined);
  assert.equal(sanitizeSessionId("abc\tdef"), undefined);
  assert.equal(sanitizeSessionId("session-1\r\n"), undefined);
  assert.equal(sanitizeSessionId("\tsession-1"), undefined);
  assert.equal(sanitizeSessionId("session-\u{d55c}\u{ae00}"), undefined);
  assert.equal(sanitizeSessionId("session-\u007f"), undefined);
});

test("isOpenRouterBaseUrl matches only openrouter.ai hostnames", () => {
  assert.equal(isOpenRouterBaseUrl("https://openrouter.ai/api/v1"), true);
  assert.equal(isOpenRouterBaseUrl("https://openrouter.ai./api/v1"), true);
  assert.equal(isOpenRouterBaseUrl("https://eu.openrouter.ai/api/v1"), true);
  assert.equal(isOpenRouterBaseUrl("https://OPENROUTER.AI/api/v1"), true);
  assert.equal(isOpenRouterBaseUrl("http://magpie.internal/openrouter.ai/v1"), false);
  assert.equal(isOpenRouterBaseUrl("https://notopenrouter.ai/v1"), false);
  assert.equal(isOpenRouterBaseUrl("not a url"), false);
  assert.equal(isOpenRouterBaseUrl(undefined), false);
});

test("resolveAffinityHeaderNames enforces scope, OpenRouter rules, and compat settings", () => {
  const customIds = new Set(["local", "openrouter", "custom-or"]);

  assert.deepEqual(resolveAffinityHeaderNames(undefined, customIds), []);
  assert.deepEqual(
    resolveAffinityHeaderNames({ provider: "openai", api: "openai-completions" }, customIds),
    [],
  );
  assert.deepEqual(
    resolveAffinityHeaderNames({ provider: "local", api: "openai-responses" }, customIds),
    [],
  );
  assert.deepEqual(
    resolveAffinityHeaderNames({ provider: "local", api: "mistral-conversations" }, customIds),
    [],
  );
  assert.deepEqual(
    resolveAffinityHeaderNames({ provider: "local", api: "google-generative-ai" }, customIds),
    [],
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "local",
        api: "openai-completions",
        baseUrl: "http://magpie.internal/v1",
        compat: {
          supportsStore: false,
          supportsDeveloperRole: false,
          supportsLongCacheRetention: false,
        },
      },
      customIds,
    ),
    OPENAI_AFFINITY_HEADERS,
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "local",
        api: "openai-completions",
        baseUrl: "http://magpie.internal/openrouter.ai/v1",
      },
      customIds,
    ),
    OPENAI_AFFINITY_HEADERS,
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "openrouter",
        api: "openai-completions",
        baseUrl: "https://openrouter.ai/api/v1",
      },
      customIds,
    ),
    [],
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "openrouter",
        api: "openai-completions",
        baseUrl: "http://proxy.internal/v1",
      },
      customIds,
    ),
    [],
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "custom-or",
        api: "openai-completions",
        baseUrl: "https://openrouter.ai/api/v1",
      },
      customIds,
    ),
    [],
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "local",
        api: "openai-completions",
        compat: { sendSessionAffinityHeaders: false },
      },
      customIds,
    ),
    [],
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "local",
        api: "openai-completions",
        compat: { sendSessionAffinityHeaders: false, sessionAffinityFormat: "openrouter" },
      },
      customIds,
    ),
    [],
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "local",
        api: "openai-completions",
        baseUrl: "https://openrouter.ai/api/v1",
        compat: { sendSessionAffinityHeaders: true, sessionAffinityFormat: "openai" },
      },
      customIds,
    ),
    OPENAI_AFFINITY_HEADERS,
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "local",
        api: "openai-completions",
        compat: { sessionAffinityFormat: "openai-nosession" },
      },
      customIds,
    ),
    OPENAI_NOSESSION_AFFINITY_HEADERS,
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "local",
        api: "openai-completions",
        compat: { sessionAffinityFormat: "openrouter" },
      },
      customIds,
    ),
    OPENROUTER_AFFINITY_HEADERS,
  );

  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "local",
        api: "openai-completions",
        compat: { sendSessionAffinityHeaders: "yes", sessionAffinityFormat: "unknown" },
      },
      customIds,
    ),
    OPENAI_AFFINITY_HEADERS,
  );

  const inheritedCompat = Object.create({
    sendSessionAffinityHeaders: false,
    sessionAffinityFormat: "openrouter",
  }) as Record<string, unknown>;
  assert.deepEqual(
    resolveAffinityHeaderNames(
      {
        provider: "local",
        api: "openai-completions",
        compat: inheritedCompat,
      },
      customIds,
    ),
    OPENAI_AFFINITY_HEADERS,
  );
});

test("applySessionAffinityHeaders preserves existing request headers, null deletions, and static model headers", () => {
  const customIds = new Set(["local"]);
  const headers: MutableRequestHeaders = {
    "Session-Id": "existing-session",
    "X-Session-Affinity": null,
    "x-client-request-id": undefined as unknown as null,
  };
  const model = {
    provider: "local",
    api: "openai-completions",
    headers: { "X-Custom": "keep" },
  };

  assert.deepEqual(
    applySessionAffinityHeaders(headers, {
      model,
      sessionId: "  sess-1  ",
      customEndpointIds: customIds,
    }),
    ["x-client-request-id"],
  );
  assert.equal(headers["Session-Id"], "existing-session");
  assert.equal(headers["X-Session-Affinity"], null);
  assert.equal(headers["x-client-request-id"], "sess-1");
  assert.equal("session-id" in headers, false);
  assert.equal("x-session-affinity" in headers, false);

  const headersWithStaticModelHeader: MutableRequestHeaders = {};
  assert.deepEqual(
    applySessionAffinityHeaders(headersWithStaticModelHeader, {
      model: {
        provider: "local",
        api: "openai-completions",
        headers: {
          "SESSION-ID": "model-static",
          "X-Session-Affinity": "   ",
        },
      },
      sessionId: "sess-2",
      customEndpointIds: customIds,
    }),
    ["x-session-affinity", "x-client-request-id"],
  );
  assert.deepEqual(headersWithStaticModelHeader, {
    "x-session-affinity": "sess-2",
    "x-client-request-id": "sess-2",
  });

  const beforeIdempotent = { ...headersWithStaticModelHeader };
  assert.deepEqual(
    applySessionAffinityHeaders(headersWithStaticModelHeader, {
      model: {
        provider: "local",
        api: "openai-completions",
        headers: {
          "SESSION-ID": "model-static",
          "X-Session-Affinity": "   ",
        },
      },
      sessionId: "sess-3",
      customEndpointIds: customIds,
    }),
    [],
  );
  assert.deepEqual(headersWithStaticModelHeader, beforeIdempotent);

  const untouched: MutableRequestHeaders = { Authorization: "Bearer secret" };
  assert.deepEqual(
    applySessionAffinityHeaders(untouched, {
      model,
      sessionId: "bad\r\nid",
      customEndpointIds: customIds,
    }),
    [],
  );
  assert.deepEqual(untouched, { Authorization: "Bearer secret" });

  const nonStringModelHeaders: MutableRequestHeaders = {};
  assert.deepEqual(
    applySessionAffinityHeaders(nonStringModelHeaders, {
      model: {
        provider: "local",
        api: "openai-completions",
        headers: {
          "Session-Id": undefined as unknown as string,
          "X-Session-Affinity": null as unknown as string,
        },
      },
      sessionId: "sess-4",
      customEndpointIds: customIds,
    }),
    ["session-id", "x-session-affinity", "x-client-request-id"],
  );
  assert.deepEqual(nonStringModelHeaders, {
    "session-id": "sess-4",
    "x-session-affinity": "sess-4",
    "x-client-request-id": "sess-4",
  });
});
