import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import {
  FALLBACK_RESET_DELAY_MS,
  MAX_RESET_DELAY_MS,
  clampResetDelayMs,
  formatResetDuration,
  isOpenBotBalanceDiagnostic,
  parseOpenBotResetDelayMs,
  resolveResetDelay,
} from "../src/reset-delay.ts";
import { rewriteFailoverError } from "../src/rewrite.ts";

const FIREFLY_NOW_MS = Date.parse("2026-12-19T08:00:00Z");
const FIREFLY_MAGPIE_BODY =
  '429: {"code":"insufficient_quota","message":"codex-pooler-hermes: upstream quota is exhausted until its reset time (out of its allowance: not asked again before Dec 21 23:00 UTC+0)","param":null,"type":"rate_limit_error"}';

function makeAssistantError(errorMessage: string, timestamp: number) {
  return {
    role: "assistant" as const,
    content: [],
    api: "openai-completions" as const,
    provider: "local",
    model: "codex-pooler-hermes/gpt-6.3-astra",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error" as const,
    errorMessage,
    timestamp,
  };
}

function isOpenBotSpent(message: string, nowMs: number): boolean {
  return parseOpenBotResetDelayMs(message, nowMs) === null && isOpenBotBalanceDiagnostic(message);
}

describe("formatResetDuration and clampResetDelayMs", () => {
  it("formats durations cleanly and caps values above 6h", () => {
    assert.equal(formatResetDuration(1), "1s");
    assert.equal(formatResetDuration(30_000), "30s");
    assert.equal(formatResetDuration(45 * 60_000), "45m");
    assert.equal(formatResetDuration(2 * 3_600_000 + 15 * 60_000), "2h 15m");
    assert.equal(formatResetDuration(2 * 3_600_000 + 15 * 60_000 + 30_000), "2h 15m 30s");
    assert.equal(formatResetDuration(MAX_RESET_DELAY_MS), "6h");
    assert.equal(formatResetDuration(2 * 86_400_000 + 15 * 3_600_000), "2d 15h");
    assert.equal(clampResetDelayMs(500), 1_000);
    assert.equal(clampResetDelayMs(1_001), 2_000);
    assert.equal(clampResetDelayMs(226_800_000), MAX_RESET_DELAY_MS);
  });
});

describe("firefly Magpie far-429 reproduction and resolution", () => {
  it("caps Retry-After 226800s to 6h and clears OpenBot spent-balance state", () => {
    assert.equal(isOpenBotSpent(FIREFLY_MAGPIE_BODY, FIREFLY_NOW_MS), true);
    const rewritten = rewriteFailoverError({
      errorMessage: FIREFLY_MAGPIE_BODY,
      provider: "local",
      nowMs: FIREFLY_NOW_MS,
      response: {
        status: 429,
        headers: { "retry-after": "226800", "x-should-retry": "false" },
        observedAtMs: FIREFLY_NOW_MS,
      },
    });
    assert.equal(rewritten, `${FIREFLY_MAGPIE_BODY} (resets in 6h)`);
    assert.equal(parseOpenBotResetDelayMs(rewritten, FIREFLY_NOW_MS), MAX_RESET_DELAY_MS);
    assert.equal(isOpenBotSpent(rewritten, FIREFLY_NOW_MS), false);
    assert.equal(isRetryableAssistantError(makeAssistantError(rewritten, FIREFLY_NOW_MS)), false);
  });

  it("extracts heldClock without headers when over 6h and caps to 6h", () => {
    const rewritten = rewriteFailoverError({
      errorMessage: FIREFLY_MAGPIE_BODY,
      provider: "local",
      nowMs: FIREFLY_NOW_MS,
    });
    assert.equal(rewritten, `${FIREFLY_MAGPIE_BODY} (resets in 6h)`);
    assert.equal(parseOpenBotResetDelayMs(rewritten, FIREFLY_NOW_MS), MAX_RESET_DELAY_MS);
  });

  it("extracts heldClock without headers when under 6h", () => {
    const nowMs = Date.parse("2026-12-21T20:15:00Z");
    const rewritten = rewriteFailoverError({
      errorMessage: FIREFLY_MAGPIE_BODY,
      provider: "local",
      nowMs,
    });
    assert.equal(rewritten, `${FIREFLY_MAGPIE_BODY} (resets in 2h 45m)`);
    assert.equal(parseOpenBotResetDelayMs(rewritten, nowMs), (2 * 60 + 45) * 60_000);
  });

  it("prefers real heldClock over Magpie RetryAfterCap header", () => {
    const nowMs = Date.parse("2026-12-21T18:30:00Z");
    const extracted = resolveResetDelay(
      FIREFLY_MAGPIE_BODY,
      {
        status: 429,
        headers: { "retry-after": "300" },
        observedAtMs: nowMs,
      },
      nowMs,
    );
    assert.deepEqual(extracted, {
      delayMs: (4 * 60 + 30) * 60_000,
      source: "held-clock",
    });
    const rewritten = rewriteFailoverError({
      errorMessage: FIREFLY_MAGPIE_BODY,
      provider: "local",
      nowMs,
      response: {
        status: 429,
        headers: { "retry-after": "300" },
        observedAtMs: nowMs,
      },
    });
    assert.equal(rewritten, `${FIREFLY_MAGPIE_BODY} (resets in 4h 30m)`);
  });

  it("prefers real heldClock capped to 6h when RetryAfterCap is 300s and reset is 2d 15h away", () => {
    const rewritten = rewriteFailoverError({
      errorMessage: FIREFLY_MAGPIE_BODY,
      provider: "local",
      nowMs: FIREFLY_NOW_MS,
      response: {
        status: 429,
        headers: { "retry-after": "300" },
        observedAtMs: FIREFLY_NOW_MS,
      },
    });
    assert.equal(rewritten, `${FIREFLY_MAGPIE_BODY} (resets in 6h)`);
  });

  it("prefers second-precise Retry-After over minute-truncated heldClock", () => {
    const nowMs = Date.parse("2026-12-21T20:29:48Z");
    const extracted = resolveResetDelay(
      FIREFLY_MAGPIE_BODY,
      {
        status: 429,
        headers: { "retry-after": "9012" },
        observedAtMs: nowMs,
      },
      nowMs,
    );
    assert.deepEqual(extracted, {
      delayMs: 9_012_000,
      source: "retry-after",
    });
    const rewritten = rewriteFailoverError({
      errorMessage: FIREFLY_MAGPIE_BODY,
      provider: "local",
      nowMs,
      response: {
        status: 429,
        headers: { "retry-after": "9012" },
        observedAtMs: nowMs,
      },
    });
    assert.equal(rewritten, `${FIREFLY_MAGPIE_BODY} (resets in 2h 30m 12s)`);
  });
});

describe("heldClock calendar, timezone, and multi-account edge cases", () => {
  it("parses same-day UTC+8 time-only heldClock", () => {
    const nowMs = Date.parse("2026-10-15T10:12:00Z");
    const msg = "429: quota hit (out of its allowance: not asked again before 20:12 UTC+8)";
    assert.deepEqual(resolveResetDelay(msg, undefined, nowMs), {
      delayMs: 2 * 3_600_000,
      source: "held-clock",
    });
  });

  it("parses negative half-hour UTC offset with month and day", () => {
    const nowMs = Date.parse("2026-10-16T12:00:00Z");
    const msg =
      "429: quota hit (out of its allowance: not asked again before Oct 16 09:00 UTC-5:30)";
    assert.deepEqual(resolveResetDelay(msg, undefined, nowMs), {
      delayMs: 2 * 3_600_000 + 30 * 60_000,
      source: "held-clock",
    });
  });

  it("wraps across year boundary from Dec 31 to Jan 2", () => {
    const nowMs = Date.parse("2026-12-31T22:00:00Z");
    const msg = "429: quota hit (out of its allowance: not asked again before Jan 2 01:00 UTC+0)";
    assert.equal(resolveResetDelay(msg, undefined, nowMs)?.delayMs, 27 * 3_600_000);
    assert.equal(
      rewriteFailoverError({ errorMessage: msg, nowMs }),
      `${msg} (quota exceeded; resets in 6h)`,
    );
  });

  it("accepts Feb 29 on leap years and rejects invalid Feb 30", () => {
    const leapNow = Date.parse("2028-02-28T22:00:00Z");
    const leapMsg =
      "429: quota hit (out of its allowance: not asked again before Feb 29 01:00 UTC+0)";
    assert.equal(resolveResetDelay(leapMsg, undefined, leapNow)?.delayMs, 3 * 3_600_000);

    const invalidMsg =
      "429: quota hit (out of its allowance: not asked again before Feb 30 01:00 UTC+0)";
    assert.equal(resolveResetDelay(invalidMsg, undefined, leapNow), null);
  });

  it("handles midnight rollover for time-only heldClock", () => {
    const nowMs = Date.parse("2026-12-19T23:59:50Z");
    const msg = "429: quota hit (out of its allowance: not asked again before 00:05 UTC+0)";
    assert.equal(resolveResetDelay(msg, undefined, nowMs)?.delayMs, 310_000);
  });

  it("rejects recent-past time-only and dated heldClock values instead of wrapping forward", () => {
    const nowMs = Date.parse("2026-12-19T12:00:00Z");
    const pastTimeOnly =
      "429: quota hit (out of its allowance: not asked again before 11:30 UTC+0)";
    assert.equal(resolveResetDelay(pastTimeOnly, undefined, nowMs), null);

    const pastDated =
      "429: quota hit (out of its allowance: not asked again before Dec 18 12:00 UTC+0)";
    assert.equal(resolveResetDelay(pastDated, undefined, nowMs), null);
  });

  it("picks the soonest future reset across multiple accounts in Magpie cappedError", () => {
    const nowMs = Date.parse("2026-12-19T08:00:00Z");
    const msg =
      '429: usage limit reached: every account that serves "gpt-5" is held — acct-a (a) is at 100%, until Dec 21 23:00 UTC+0; acct-b (b) is at 100%, until 10:15 UTC+0';
    assert.deepEqual(resolveResetDelay(msg, undefined, nowMs), {
      delayMs: (2 * 60 + 15) * 60_000,
      source: "held-clock",
    });
    assert.equal(
      rewriteFailoverError({ errorMessage: msg, nowMs }),
      `${msg} (quota exceeded; resets in 2h 15m)`,
    );
  });
});

describe("Codex Pooler, Magpie headers, Zhipu, Antigravity, and Pi retry-delay formats", () => {
  it("reads resets_in_seconds and resets_at from Codex Pooler direct 429 bodies and suppresses Pi retries", () => {
    const nowMs = Date.parse("2026-12-19T08:00:00Z");
    const underCap =
      '429: {"error":{"type":"usage_limit_reached","code":"quota_exhausted","message":"upstream quota is exhausted until its reset time","resets_in_seconds":5400,"resets_at":1797672600}}';
    const underCapRewritten = rewriteFailoverError({ errorMessage: underCap, nowMs });
    assert.equal(underCapRewritten, `${underCap} (quota exceeded; resets in 1h 30m)`);
    assert.equal(isRetryableAssistantError(makeAssistantError(underCapRewritten, nowMs)), false);
    assert.equal(isOpenBotSpent(underCapRewritten, nowMs), false);

    const overCap =
      '429: {"error":{"type":"usage_limit_reached","code":"quota_exhausted","message":"upstream quota is exhausted until its reset time","resets_in_seconds":226800}}';
    const overCapRewritten = rewriteFailoverError({ errorMessage: overCap, nowMs });
    assert.equal(overCapRewritten, `${overCap} (quota exceeded; resets in 6h)`);
    assert.equal(isRetryableAssistantError(makeAssistantError(overCapRewritten, nowMs)), false);
    assert.equal(isOpenBotSpent(overCapRewritten, nowMs), false);

    const resetsAtOnly = `429: {"error":{"type":"usage_limit_reached","code":"quota_exhausted","message":"upstream quota is exhausted","resets_at":${Math.floor((nowMs + 7200_000) / 1000)}}}`;
    const resetsAtRewritten = rewriteFailoverError({ errorMessage: resetsAtOnly, nowMs });
    assert.equal(resetsAtRewritten, `${resetsAtOnly} (quota exceeded; resets in 2h)`);
    assert.equal(isRetryableAssistantError(makeAssistantError(resetsAtRewritten, nowMs)), false);
    assert.equal(isOpenBotSpent(resetsAtRewritten, nowMs), false);
  });

  it("handles real firefly Hit #1 Magpie pass-through and RetryAfterCap=60s Hit #2 without retries", () => {
    const hit1Now = Date.parse("2026-12-17T18:58:10Z");
    const hit1 =
      '429: {"code":"quota_exhausted","message":"codex-pooler-hermes: upstream quota is exhausted until its reset time (HTTP 429, quota_exhausted, request id GPIfjKSZmRCFgIIArWIB)","param":"model","resets_at":1797894052,"resets_in_seconds":360162,"type":"usage_limit_reached"}';
    const hit1Rewritten = rewriteFailoverError({
      errorMessage: hit1,
      provider: "local",
      nowMs: hit1Now,
      response: {
        status: 429,
        headers: { "retry-after": "360162", "x-should-retry": "false" },
        observedAtMs: hit1Now,
      },
    });
    assert.equal(hit1Rewritten, `${hit1} (quota exceeded; resets in 6h)`);
    assert.equal(parseOpenBotResetDelayMs(hit1Rewritten, hit1Now), MAX_RESET_DELAY_MS);
    assert.equal(isOpenBotSpent(hit1Rewritten, hit1Now), false);
    assert.equal(isRetryableAssistantError(makeAssistantError(hit1Rewritten, hit1Now)), false);

    const cappedHit2 =
      '429: {"code":null,"message":"codex-pooler-hermes: upstream quota is exhausted until its reset time (out of its allowance: not asked again before Dec 21 23:00 UTC+0)","param":null,"type":"rate_limit_error"}';
    const cappedHit2Rewritten = rewriteFailoverError({
      errorMessage: cappedHit2,
      provider: "local",
      nowMs: FIREFLY_NOW_MS,
      response: {
        status: 429,
        headers: { "retry-after": "60" },
        observedAtMs: FIREFLY_NOW_MS,
      },
    });
    assert.equal(cappedHit2Rewritten, `${cappedHit2} (quota exceeded; resets in 6h)`);
    assert.equal(parseOpenBotResetDelayMs(cappedHit2Rewritten, FIREFLY_NOW_MS), MAX_RESET_DELAY_MS);
    assert.equal(isOpenBotSpent(cappedHit2Rewritten, FIREFLY_NOW_MS), false);
    assert.equal(
      isRetryableAssistantError(makeAssistantError(cappedHit2Rewritten, FIREFLY_NOW_MS)),
      false,
    );
  });

  it("keeps short transient 429 rate limits retryable", () => {
    const short429 =
      '429: {"code":null,"message":"rate limit exceeded","param":null,"type":"rate_limit_error"}';
    const rewritten = rewriteFailoverError({
      errorMessage: short429,
      provider: "local",
      nowMs: FIREFLY_NOW_MS,
      response: {
        status: 429,
        headers: { "retry-after": "5" },
        observedAtMs: FIREFLY_NOW_MS,
      },
    });
    assert.equal(rewritten, `${short429} (resets in 5s)`);
    assert.equal(parseOpenBotResetDelayMs(rewritten, FIREFLY_NOW_MS), 5_000);
    assert.equal(isRetryableAssistantError(makeAssistantError(rewritten, FIREFLY_NOW_MS)), true);
  });

  it("parses Codex Pooler Desktop pool_usage_limit_message and api_key_policy_limit_exceeded", () => {
    const nowMs = Date.parse("2026-12-19T08:00:00Z");
    const desktopMsg =
      '400: {"error":{"code":"invalid_prompt","message":"The Pool\'s usage limit is reached. Try again on 2026-12-21 at 23:00 UTC (in about 2 days 15 h)."}}';
    assert.equal(
      rewriteFailoverError({ errorMessage: desktopMsg, nowMs }),
      `${desktopMsg} (resets in 6h)`,
    );

    const policyWithHeader =
      '429: {"error":{"code":"api_key_policy_limit_exceeded","message":"key policy window exceeded"}}';
    assert.equal(
      rewriteFailoverError({
        errorMessage: policyWithHeader,
        nowMs,
        response: { status: 429, headers: { "retry-after": "3600" }, observedAtMs: nowMs },
      }),
      `${policyWithHeader} (resets in 1h)`,
    );

    const policyNoHeader =
      '429: {"error":{"code":"api_key_policy_limit_exceeded","message":"key quota exceeded"}}';
    assert.equal(
      rewriteFailoverError({ errorMessage: policyNoHeader, nowMs }),
      `${policyNoHeader} (resets in 10m)`,
    );
  });

  it("parses X-Magpie-Limit-Reset, HTTP-date Retry-After, Retry-After-Ms, and server Date skew", () => {
    const clientNow = Date.parse("2026-12-19T08:00:00Z");
    const serverDate = "Sat, 19 Dec 2026 08:05:00 GMT";
    const targetIso = "2026-12-19T10:05:00Z";
    const msg = '429: {"error":{"message":"magpie gateway key limit reached"}}';

    assert.deepEqual(
      resolveResetDelay(
        msg,
        {
          status: 429,
          headers: { date: serverDate, "x-magpie-limit-reset": targetIso },
          observedAtMs: clientNow,
        },
        clientNow,
      ),
      { delayMs: 2 * 3_600_000, source: "header-reset" },
    );

    assert.deepEqual(
      resolveResetDelay(
        msg,
        {
          status: 429,
          headers: { date: serverDate, "retry-after": "Sat, 19 Dec 2026 09:35:00 GMT" },
          observedAtMs: clientNow,
        },
        clientNow,
      ),
      { delayMs: 90 * 60_000, source: "retry-after" },
    );

    assert.deepEqual(
      resolveResetDelay(
        msg,
        {
          status: 429,
          headers: { "retry-after-ms": "125000", "retry-after": "300" },
          observedAtMs: clientNow,
        },
        clientNow + 5_000,
      ),
      { delayMs: 120_000, source: "retry-after" },
    );
  });

  it("parses Magpie reset after hint and Zhipu UTC+8 timestamps", () => {
    const resetAfterMsg = "429: usage limit reached (reset after 115h0m0s)";
    assert.equal(
      rewriteFailoverError({ errorMessage: resetAfterMsg, nowMs: FIREFLY_NOW_MS }),
      "429: usage limit reached (resets in 6h)",
    );

    const zhipuNow = Date.parse("2026-10-15T10:12:00Z");
    const zhipuMsg =
      "429: Usage limit reached for 5 hour. Your limit will reset at 2026-10-15 20:12";
    assert.equal(
      rewriteFailoverError({ errorMessage: zhipuMsg, nowMs: zhipuNow }),
      `${zhipuMsg} (quota exceeded; resets in 2h)`,
    );
  });

  it("clamps Antigravity Resets in duration in place without consuming trailing punctuation", () => {
    const msg =
      "agy bridge: Antigravity quota reached: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 115h0m0s. (out of its allowance: not asked again before 18:20)";
    const rewritten = rewriteFailoverError({ errorMessage: msg, nowMs: FIREFLY_NOW_MS });
    assert.equal(
      rewritten,
      "agy bridge: Antigravity quota reached: Individual quota reached. Please upgrade your subscription to increase your limits. resets in 6h. (out of its allowance: not asked again before 18:20)",
    );
    assert.equal(parseOpenBotResetDelayMs(rewritten, FIREFLY_NOW_MS), MAX_RESET_DELAY_MS);
  });

  it("prepends 429 and appends clamped duration for Pi retry delay errors", () => {
    const msg = `Server requested 226800s retry delay (max: 60s). ${FIREFLY_MAGPIE_BODY}`;
    const rewritten = rewriteFailoverError({
      errorMessage: msg,
      provider: "local",
      nowMs: FIREFLY_NOW_MS,
      response: {
        status: 429,
        headers: { "retry-after": "226800" },
        observedAtMs: FIREFLY_NOW_MS,
      },
    });
    assert.equal(rewritten, `429 ${msg} (resets in 6h)`);
    assert.equal(parseOpenBotResetDelayMs(rewritten, FIREFLY_NOW_MS), MAX_RESET_DELAY_MS);
  });
});

describe("fallbacks, built-in 402 preservation, and non-quota isolation", () => {
  it("falls back to 10m on missing or past reset for quota 429 and custom-endpoint balance errors", () => {
    const noReset429 = '429: {"code":"insufficient_quota","message":"quota exhausted"}';
    const rewritten429 = rewriteFailoverError({
      errorMessage: noReset429,
      provider: "local",
      nowMs: FIREFLY_NOW_MS,
    });
    assert.equal(rewritten429, `${noReset429} (resets in 10m)`);
    assert.equal(parseOpenBotResetDelayMs(rewritten429, FIREFLY_NOW_MS), FALLBACK_RESET_DELAY_MS);
    assert.equal(isOpenBotSpent(rewritten429, FIREFLY_NOW_MS), false);

    const customEndpointError = '500: {"error":{"message":"upstream quota service unavailable"}}';
    assert.equal(
      rewriteFailoverError({
        errorMessage: customEndpointError,
        provider: "local",
        customEndpointIds: new Set(["local"]),
        nowMs: FIREFLY_NOW_MS,
      }),
      `${customEndpointError} (resets in 10m)`,
    );
  });

  it("leaves real firefly 5xx restart and overload errors unchanged and retryable", () => {
    const serverCases = [
      {
        status: 502,
        headers: { "retry-after": "5" },
        errorMessage: '502: {"error":{"message":"bad gateway"}}',
        expectRetryable: true,
      },
      {
        status: 503,
        headers: { "retry-after": "10" },
        errorMessage: '503: {"error":{"message":"service unavailable"}}',
        expectRetryable: true,
      },
      {
        status: 503,
        headers: { "retry-after": "10" },
        errorMessage:
          "codex-pooler-hermes: upstream request failed (HTTP 503, quota_exhausted, request id GPD_km6tDE6amC4Bco4B)",
        expectRetryable: true,
      },
      {
        status: 529,
        headers: { "retry-after": "30" },
        errorMessage:
          '529: {"code":null,"message":"upstream request failed (overloaded: not asked again before 13:15 UTC+0)","param":null,"type":"overloaded_error"}',
        expectRetryable: true,
      },
    ];
    for (const tc of serverCases) {
      const rewritten = rewriteFailoverError({
        errorMessage: tc.errorMessage,
        provider: "local",
        customEndpointIds: new Set(["local"]),
        nowMs: FIREFLY_NOW_MS,
        response: { status: tc.status, headers: tc.headers, observedAtMs: FIREFLY_NOW_MS },
      });
      assert.equal(rewritten, tc.errorMessage);
      assert.equal(
        isRetryableAssistantError(makeAssistantError(rewritten, FIREFLY_NOW_MS)),
        tc.expectRetryable,
      );
    }
  });

  it("preserves built-in key-only 402 errors without reset time", () => {
    const msg = '402: {"error":{"message":"Insufficient credits"}}';
    for (const provider of ["openrouter", "deepseek", "inception"]) {
      assert.equal(
        rewriteFailoverError({
          errorMessage: msg,
          provider,
          nowMs: FIREFLY_NOW_MS,
          response: { status: 402, headers: {}, observedAtMs: FIREFLY_NOW_MS },
        }),
        msg,
      );
    }
  });

  it("leaves non-quota errors unchanged and ignores stale 429 response snapshots", () => {
    const nonQuotaCases = [
      '500: {"error":{"message":"internal server error"}}',
      '502: {"error":{"message":"bad gateway"}}',
      '503: {"error":{"message":"service unavailable"}}',
      '401: {"error":{"message":"invalid api key"}}',
      '400: {"error":{"code":"invalid_request","message":"bad argument"}}',
      '400: {"error":{"code":"context_length_exceeded","message":"context too long"}}',
      "Connection error: connect ECONNRESET 127.0.0.1:8080",
    ];
    for (const errorMessage of nonQuotaCases) {
      assert.equal(
        rewriteFailoverError({
          errorMessage,
          provider: "local",
          nowMs: FIREFLY_NOW_MS,
          response: {
            status: 429,
            headers: { "retry-after": "3600" },
            observedAtMs: FIREFLY_NOW_MS,
          },
        }),
        errorMessage,
      );
    }
  });
});
