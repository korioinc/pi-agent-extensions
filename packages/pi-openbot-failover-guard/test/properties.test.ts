import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import {
  MAX_RESET_DELAY_MS,
  isOpenBotBalanceDiagnostic,
  parseOpenBotResetDelayMs,
} from "../src/reset-delay.ts";
import { rewriteFailoverError } from "../src/rewrite.ts";

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function makeErrorMessage(errorMessage: string, timestamp: number) {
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

describe("property invariants across generated inputs", () => {
  it("never produces OpenBot spent state, caps at 6h, matches exact clamped delays, is idempotent, and preserves non-retryable and non-quota behavior", () => {
    const baseNowMs = Date.parse("2026-12-19T08:00:00Z");
    const rng = createRng(20261219);
    const nonQuotaStatuses = [400, 401, 403, 404, 500, 502, 503] as const;

    for (let trial = 0; trial < 350; trial += 1) {
      const delaySeconds =
        trial % 5 === 0 ? 1 + Math.floor(rng() * 21_600) : 21_601 + Math.floor(rng() * 500_000);
      const expectedMs = Math.min(delaySeconds * 1_000, MAX_RESET_DELAY_MS);
      const mode = trial % 6;

      let message: string;
      let response:
        | {
            readonly status: number;
            readonly headers: Record<string, string>;
            readonly observedAtMs: number;
          }
        | undefined;

      if (mode === 0) {
        message =
          '429: {"code":"insufficient_quota","message":"codex-pooler-hermes: upstream quota is exhausted until its reset time","type":"rate_limit_error"}';
        response = {
          status: 429,
          headers: { "retry-after": String(delaySeconds) },
          observedAtMs: baseNowMs,
        };
      } else if (mode === 1) {
        message = `429: {"error":{"code":"quota_exhausted","type":"usage_limit_reached","message":"upstream quota is exhausted","resets_in_seconds":${delaySeconds}}}`;
      } else if (mode === 2) {
        const resetsAt = Math.floor(baseNowMs / 1_000) + delaySeconds;
        message = `429: {"error":{"code":"quota_exhausted","type":"usage_limit_reached","message":"upstream quota is exhausted","resets_at":${resetsAt}}}`;
      } else if (mode === 3) {
        message = `Server requested ${delaySeconds}s retry delay (max: 60s). 429: {"code":"insufficient_quota","message":"quota exhausted"}`;
      } else if (mode === 4) {
        message = `429: Individual quota reached. Resets in ${delaySeconds}s.`;
      } else {
        message =
          '429: {"code":"insufficient_quota","message":"upstream quota exhausted with no timestamp","type":"rate_limit_error"}';
      }

      const rewritten = rewriteFailoverError({
        errorMessage: message,
        provider: "local",
        response,
        nowMs: baseNowMs,
      });

      const parsedMs = parseOpenBotResetDelayMs(rewritten, baseNowMs);
      assert.notEqual(parsedMs, null, `trial ${trial}: missing reset delay in ${rewritten}`);
      assert.ok(parsedMs! <= MAX_RESET_DELAY_MS, `trial ${trial}: ${parsedMs} exceeded 6h`);

      const spent = parsedMs === null && isOpenBotBalanceDiagnostic(rewritten);
      assert.equal(spent, false, `trial ${trial}: OpenBot spent became true`);

      if (mode !== 5) {
        assert.equal(parsedMs, expectedMs, `trial ${trial} mode ${mode}: mismatch`);
      }

      if ((mode === 1 || mode === 2) && delaySeconds > 300) {
        assert.equal(
          isRetryableAssistantError(makeErrorMessage(rewritten, baseNowMs)),
          false,
          `trial ${trial} mode ${mode}: far quota exhaustion stayed retryable`,
        );
      }

      if (mode === 0) {
        const target = new Date(baseNowMs + delaySeconds * 1_000);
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
        const month = months[target.getUTCMonth()];
        const day = target.getUTCDate();
        const hh = String(target.getUTCHours()).padStart(2, "0");
        const mm = String(target.getUTCMinutes()).padStart(2, "0");
        const exactClockMessage = `429: {"code":"insufficient_quota","message":"upstream quota exhausted (out of its allowance: not asked again before ${month} ${day} ${hh}:${mm} UTC+0)"}`;
        const clockRewritten = rewriteFailoverError({
          errorMessage: exactClockMessage,
          provider: "local",
          response: {
            status: 429,
            headers: { "retry-after": String(delaySeconds) },
            observedAtMs: baseNowMs,
          },
          nowMs: baseNowMs,
        });
        assert.equal(parseOpenBotResetDelayMs(clockRewritten, baseNowMs), expectedMs);
      }

      const secondPass = rewriteFailoverError({
        errorMessage: rewritten,
        provider: "local",
        response,
        nowMs: baseNowMs,
      });
      assert.equal(secondPass, rewritten, `trial ${trial}: rewrite is not idempotent`);

      if (!isRetryableAssistantError(makeErrorMessage(message, baseNowMs))) {
        assert.equal(
          isRetryableAssistantError(makeErrorMessage(rewritten, baseNowMs)),
          false,
          `trial ${trial}: non-retryable error became retryable`,
        );
      }

      const status = nonQuotaStatuses[trial % nonQuotaStatuses.length];
      const plainError = `${status}: {"error":{"message":"plain error number ${trial}"}}`;
      const plainHeaders: Record<string, string> =
        status >= 500 ? { "retry-after": String(delaySeconds) } : {};
      assert.equal(
        rewriteFailoverError({
          errorMessage: plainError,
          provider: "local",
          response: { status, headers: plainHeaders, observedAtMs: baseNowMs },
          nowMs: baseNowMs,
        }),
        plainError,
      );
    }
  });
});
