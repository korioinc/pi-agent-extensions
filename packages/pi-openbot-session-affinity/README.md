# @korioinc/pi-openbot-session-affinity

Pi extension that attaches Pi's session ID as HTTP session-affinity headers on OpenBot custom `openai-completions` endpoints using Pi's `before_provider_headers` hook.

It activates only inside OpenBot Pi sessions (skipping registration in T3 Code Desktop Pi and standalone CLI Pi sessions).

## Why HTTP headers instead of body mutation

OpenBot registers most custom endpoints with `api: "openai-completions"` and without `sendSessionAffinityHeaders`. Pi's `openai-completions` adapter defaults `sendSessionAffinityHeaders` to `false` for non-OpenRouter hosts, so proxies such as Magpie do not receive Pi's session ID and fall back to first-message hashing with empty session logs.

By default this extension sets these three headers to `ctx.sessionManager.getSessionId()`:

- `session-id` (hyphenated so reverse proxies such as nginx keep it under default `underscores_in_headers off`; recognized by Magpie and `codex-pooler`)
- `x-session-affinity`
- `x-client-request-id`

It intentionally does not inject JSON body fields such as `prompt_cache_key`, because strict third-party OpenAI-compatible servers may reject unknown body fields with HTTP 400. Configure `prompt_cache_key` in your proxy (for example Magpie's `Extra body` setting `{"prompt_cache_key": "${sessionId}"}`) or per model in `~/.pi/agent/models.json` with `promptCacheKeyMode: "enabled"`.

## Scope and precedence

- Targets only providers declared in OpenBot custom endpoints (`Symbol.for("openbot.pi.customEndpoints")` or `OPENBOT_PI_CUSTOM_ENDPOINTS`) using `api: "openai-completions"`.
- Reads endpoint IDs without mutating or deleting OpenBot's environment variable or global symbol, and does not retain or log endpoint credentials.
- Leaves built-in providers, `models.json`-only providers, `mistral-conversations`, `google-generative-ai`, `openai-responses`, and native `openrouter.ai` endpoints unchanged.
- Honors `model.compat.sendSessionAffinityHeaders: false` and `model.compat.sessionAffinityFormat`:
  - `"openai"`: `session-id`, `x-session-affinity`, `x-client-request-id`
  - `"openai-nosession"`: `x-session-affinity`, `x-client-request-id`
  - `"openrouter"`: `x-session-id`
- Preserves existing request headers (case-insensitively, including explicit `null` deletions from earlier `before_provider_headers` handlers) and non-empty static `model.headers`.
- Rejects empty, whitespace-only, non-ASCII, or control-character session IDs.

## Known Pi hook limitations

- Pi's `before_provider_headers` event (`1.6.x`–`1.10.x`) does not expose per-request `model`, `sessionId`, or `cacheRetention`. As a result:
  - Compaction, branch-summary, and bug-report summarization calls (which Pi runs with `cacheRetention: "none"` and synthetic routing IDs) still receive `ctx.sessionManager.getSessionId()` when `ctx.model` is an OpenBot custom `openai-completions` model.
  - Virtual models or auth-overridden `baseUrl` values are scoped using `ctx.model` rather than the resolved physical request model.
- When `compat.sendSessionAffinityHeaders: true` and `compat.sessionAffinityFormat: "openai"` are explicitly set, Pi also emits underscore `session_id`, so both `session_id` and hyphenated `session-id` are sent.
- When a proxy URL contains `openrouter.ai` in its path (not its hostname), Pi's substring check emits `x-session-id` while this extension also emits the default OpenAI affinity headers.

## Installation

Install on the machine where OpenBot executes Pi:

```sh
pi install npm:@korioinc/pi-openbot-session-affinity
```
