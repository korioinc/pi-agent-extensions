import assert from "node:assert/strict";
import test from "node:test";
import {
  OPENAI_AFFINITY_HEADERS,
  applySessionAffinityHeaders,
  type MutableRequestHeaders,
} from "../src/affinity.ts";
import {
  OPENBOT_CUSTOM_ENDPOINTS_ENV,
  OPENBOT_CUSTOM_ENDPOINTS_SYMBOL,
  OPENBOT_MCP_SERVERS_ENV,
  OPENBOT_MCP_SERVERS_SYMBOL,
  T3_HOST_ENV_KEYS,
  isOpenBotPiHost,
} from "../src/host.ts";

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function randomCasing(rng: () => number, input: string): string {
  return [...input].map((char) => (rng() < 0.5 ? char.toUpperCase() : char.toLowerCase())).join("");
}

test("randomized property invariants for header application and host isolation", () => {
  const rng = createRng(20261221);
  const formats = [undefined, "openai", "openai-nosession", "openrouter"] as const;
  const sendFlags = [undefined, true, false] as const;
  const apis = [
    "openai-completions",
    "openai-responses",
    "mistral-conversations",
    "google-generative-ai",
  ] as const;

  for (let trial = 0; trial < 350; trial += 1) {
    const provider = rng() < 0.7 ? `custom-${trial % 5}` : `other-${trial % 5}`;
    const customEndpointIds = new Set(
      provider.startsWith("custom-") && rng() < 0.85 ? [provider] : ["unrelated"],
    );
    const api = rng() < 0.65 ? "openai-completions" : apis[Math.floor(rng() * apis.length)]!;
    const sendSessionAffinityHeaders = sendFlags[Math.floor(rng() * sendFlags.length)];
    const sessionAffinityFormat = formats[Math.floor(rng() * formats.length)];
    const baseUrl = rng() < 0.2 ? "https://openrouter.ai/api/v1" : "http://magpie.internal/v1";

    const headers: MutableRequestHeaders = { Authorization: "Bearer test-token" };
    const modelHeaders: Record<string, string> = {};
    const expectedPreserved = new Map<string, string | null>();

    for (const canonical of OPENAI_AFFINITY_HEADERS) {
      const roll = rng();
      if (roll < 0.2) {
        const key = randomCasing(rng, canonical);
        const value = `req-${trial}-${canonical}`;
        headers[key] = value;
        expectedPreserved.set(key, value);
      } else if (roll < 0.35) {
        const key = randomCasing(rng, canonical);
        headers[key] = null;
        expectedPreserved.set(key, null);
      }
      if (rng() < 0.25) {
        const key = randomCasing(rng, canonical);
        const value = rng() < 0.7 ? `model-${trial}-${canonical}` : "   ";
        modelHeaders[key] = value;
      }
    }

    const sessionIdRoll = rng();
    const sessionId =
      sessionIdRoll < 0.1
        ? `bad-${trial}\r\ninjected`
        : sessionIdRoll < 0.18
          ? `bad-${trial}\r\n`
          : sessionIdRoll < 0.3
            ? `  sess-${trial}  `
            : `sess-${trial}`;
    const sendValue = rng() < 0.1 ? "invalid" : sendSessionAffinityHeaders;
    const finalModelHeaders =
      rng() < 0.1
        ? ({ ...modelHeaders, "session-id": null as unknown as string } as Record<string, string>)
        : modelHeaders;
    const protectedFromModel = new Set<string>();
    for (const [key, value] of Object.entries(finalModelHeaders)) {
      if (typeof value === "string" && value.trim().length > 0) {
        protectedFromModel.add(key.toLowerCase());
      }
    }
    const model = {
      provider,
      api,
      baseUrl,
      headers: finalModelHeaders,
      compat: {
        ...(sendValue !== undefined ? { sendSessionAffinityHeaders: sendValue } : {}),
        ...(sessionAffinityFormat !== undefined ? { sessionAffinityFormat } : {}),
      },
    };
    const snapshot = { ...headers };

    const firstApplied = applySessionAffinityHeaders(headers, {
      model,
      sessionId,
      customEndpointIds,
    });
    const afterFirst = { ...headers };
    const secondApplied = applySessionAffinityHeaders(headers, {
      model,
      sessionId,
      customEndpointIds,
    });

    assert.deepEqual(secondApplied, []);
    assert.deepEqual(headers, afterFirst);

    const expectedHeaderNames =
      sessionAffinityFormat === "openrouter"
        ? ["x-session-id"]
        : sessionAffinityFormat === "openai-nosession"
          ? ["x-session-affinity", "x-client-request-id"]
          : OPENAI_AFFINITY_HEADERS;
    const outOfScope =
      !customEndpointIds.has(provider) ||
      api !== "openai-completions" ||
      sendValue === false ||
      sessionId.includes("\r") ||
      (sessionAffinityFormat === undefined && baseUrl === "https://openrouter.ai/api/v1");
    if (outOfScope) {
      assert.deepEqual(firstApplied, []);
      assert.deepEqual(headers, snapshot);
    } else {
      for (const name of expectedHeaderNames) {
        const presentInRequest = [...expectedPreserved.keys()].some(
          (key) => key.toLowerCase() === name.toLowerCase(),
        );
        const presentInModel = protectedFromModel.has(name.toLowerCase());
        if (!presentInRequest && !presentInModel) {
          assert.equal(firstApplied.includes(name), true);
          assert.equal(headers[name], sessionId.trim());
        }
      }
    }

    for (const [key, value] of expectedPreserved) {
      assert.equal(headers[key], value);
    }

    const lowerSeen = new Set<string>();
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase();
      assert.equal(lowerSeen.has(lower), false, `duplicate header casing: ${key}`);
      lowerSeen.add(lower);
      if (value !== null) {
        assert.doesNotThrow(() => new Headers([[key, value]]));
      }
    }

    for (const name of firstApplied) {
      assert.equal(protectedFromModel.has(name.toLowerCase()), false);
      assert.equal(headers[name], sessionId.trim());
    }

    const env: Record<string, string | undefined> = {};
    const globals: Record<PropertyKey, unknown> = {};
    if (rng() < 0.5) env[OPENBOT_MCP_SERVERS_ENV] = "[]";
    if (rng() < 0.5) env[OPENBOT_CUSTOM_ENDPOINTS_ENV] = JSON.stringify([{ id: provider }]);
    if (rng() < 0.5) globals[OPENBOT_MCP_SERVERS_SYMBOL] = [];
    if (rng() < 0.5) globals[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL] = JSON.stringify([{ id: provider }]);
    const t3Key = T3_HOST_ENV_KEYS[Math.floor(rng() * T3_HOST_ENV_KEYS.length)]!;
    env[t3Key] = `active-${trial}`;
    assert.equal(isOpenBotPiHost(env, globals), false);
  }
});
