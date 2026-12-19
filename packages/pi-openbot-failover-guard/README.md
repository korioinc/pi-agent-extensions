# @korioinc/pi-openbot-failover-guard

Pi extension that prevents OpenBot from misclassifying Magpie, Codex Pooler, and proxy quota or rate-limit errors as permanent prepaid-credit exhaustion, and normalizes remaining reset times into OpenBot-parseable `resets in <duration>` text capped at `6h`.

## Problem

In the `OpenBot -> Pi -> Magpie -> Codex Pooler` call chain:

1. Codex Pooler returns HTTP `429` with `type: "usage_limit_reached"`, `code: "quota_exhausted"`, `resets_at`, `resets_in_seconds`, and `Retry-After`.
2. On the first live response (**Hit #1**), Magpie's Chat pass-through keeps `quota_exhausted`, `usage_limit_reached`, `resets_at`, and `resets_in_seconds` intact (which lacks Pi's `insufficient_quota` non-retryable marker, so Pi with `retry: true` would otherwise wait and retry once).
3. On subsequent cached responses (**Hit #2+**), Magpie's `quotaHeld` path drops those structured reset fields, sets `code: "insufficient_quota"` (or leaves `code: null` when `RetryAfterCap` lowers `Retry-After` to `<= 5m`), and appends an absolute clock hint such as `(out of its allowance: not asked again before Dec 21 23:00 UTC+0)`.
4. OpenBot marks a failover as permanent spent balance (`spent = true`, `usageLimitReturn = null`, prompting users to add credits) whenever `isBalanceDiagnostic(message)` matches `quota`/`credit(s)`/`balance`/`billing` and `providerResetDelayMs(message)` returns `null`. Because OpenBot only parses relative `resets in/after <duration>` phrases, Magpie's absolute timestamp cannot be parsed.

## How It Works

The extension listens to `after_provider_response` (capturing error response status and headers for the active request) and `message_end` (rewriting failed assistant `errorMessage` values before OpenBot reads them):

1. Clears any saved error response on `session_start`, `session_shutdown`, `agent_start`, `turn_start`, `before_provider_request`, successful HTTP responses, and consumption in `message_end`.
2. Ignores mismatched response snapshots (for example, a different leading HTTP status or a pure transport/abort error).
3. Resolves the soonest valid remaining reset time in this order:
   1. Structured JSON body fields (`resets_in_seconds`, then `resets_at`)
   2. `X-Magpie-Limit-Reset` response header (RFC 3339)
   3. `Retry-After-Ms` / `Retry-After` (or Pi's `Server requested <n>s retry delay` message) reconciled with Magpie's `not asked again before` / `until` clock text, Codex Pooler's `Try again ... UTC (in about ...)`, `(reset after ...)`, ISO-8601 reset timestamps, and Zhipu UTC+8 timestamps — if a clock text exceeds `Retry-After` by more than `90s` (such as when Magpie's `RetryAfterCap` caps the header), the real clock text wins; otherwise second-precise `Retry-After` wins
   4. Existing `resets in/after <duration>` text
   5. Google `quotaResetDelay` / `quotaResetTimeStamp` / `retryDelay` fields
4. Rounds delays up to whole seconds with a minimum of `1s`, and caps every delay at `6h` so models retry periodically instead of staying held for days when pool capacity is replenished or reset credits are used early.
5. Appends `(resets in <duration>)` (and prepends `429 ` when an HTTP `429` error message has no leading status code) when a quota/rate-limit or balance diagnostic lacks OpenBot-parseable relative text. For far HTTP `429` quota exhaustion (`> 5m`) that lacks a Pi non-retryable limit marker (such as Hit #1 `code: "quota_exhausted"` or `RetryAfterCap` Hit #2 with `code: null`), and carries `X-Should-Retry: false` or quota-exhaustion wording (`quota_exhausted`, `usage_limit_reached`, `out of its allowance`), it appends `(quota exceeded; resets in <duration>)` so Pi fails over immediately without burning `retry` attempts.
6. Falls back to `(resets in 10m)` when a quota/rate-limit or custom-endpoint balance error has no future reset time, preserving temporary failover and auto-return.

## Host Gating and Safety

- Activates only inside OpenBot Pi sessions (detected via `Symbol.for("openbot.pi.mcpServers")`, `OPENBOT_PI_MCP_SERVERS`, or `Symbol.for("openbot.pi.customEndpoints")`, and disabled when T3 Code host environment variables are present). It registers no handlers in standalone CLI Pi or T3 Code Desktop Pi.
- Preserves built-in key-only provider `402` billing failures (`openrouter`, `deepseek`, `inception`) when no reset time is present.
- Leaves non-quota errors (`400`, `401`, `403`, `404`, `500`, `502`, `503`, `504`, `529`, `context_length_exceeded`, transport disconnects) unchanged, including `5xx` responses with `Retry-After` headers during Magpie restarts and `503` responses without balance words (`quota`/`credit(s)`/`balance`/`billing`).
- Keeps Pi's retry behavior intact for transient `5xx` / overload errors and short transient `429` rate limits (`<= 5m`), while keeping `insufficient_quota` non-retryable and marking far quota-exhaustion `429` responses (`> 5m`) non-retryable so they fail over immediately.

## OpenBot Limitation

OpenBot's channel-routing and profile-generation turns (`profileGeneration: true`) spawn Pi with `--no-extensions` when the model is already registered through OpenBot's built-in Custom Providers (`custom-endpoints.mjs`) or `models.json`. Regular agent turns and models registered by a Pi extension (such as `@korioinc/pi-model-catalog`) load this extension normally.

## Local Development

```sh
OPENBOT_PI_MCP_SERVERS='[]' npx pi -e ./packages/pi-openbot-failover-guard/index.ts
```
