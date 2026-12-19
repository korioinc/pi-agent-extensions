import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getOpenBotCustomEndpointIds } from "./host.ts";
import type { ProviderResponseSnapshot } from "./reset-delay.ts";
import { rewriteFailoverError } from "./rewrite.ts";

export interface FailoverGuardOptions {
  readonly now?: () => number;
  readonly globals?: Readonly<Record<PropertyKey, unknown>>;
  readonly maxResetDelayMs?: number;
  readonly fallbackResetDelayMs?: number;
}

export function registerFailoverGuard(pi: ExtensionAPI, options: FailoverGuardOptions = {}): void {
  const now = options.now ?? Date.now;
  let lastErrorResponse: ProviderResponseSnapshot | undefined;

  const clearLastErrorResponse = (): void => {
    lastErrorResponse = undefined;
  };

  pi.on("session_start", clearLastErrorResponse);
  pi.on("session_shutdown", clearLastErrorResponse);
  pi.on("agent_start", clearLastErrorResponse);
  pi.on("turn_start", clearLastErrorResponse);
  pi.on("before_provider_request", () => {
    lastErrorResponse = undefined;
    return undefined;
  });

  pi.on("after_provider_response", (event) => {
    if (event.status >= 400) {
      lastErrorResponse = {
        status: event.status,
        headers: event.headers,
        observedAtMs: now(),
      };
    } else {
      lastErrorResponse = undefined;
    }
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return undefined;
    const response = lastErrorResponse;
    lastErrorResponse = undefined;
    if (event.message.stopReason !== "error") return undefined;
    const errorMessage = event.message.errorMessage;
    if (typeof errorMessage !== "string" || errorMessage.trim().length === 0) return undefined;
    const rewritten = rewriteFailoverError({
      errorMessage,
      provider: event.message.provider,
      response,
      customEndpointIds: getOpenBotCustomEndpointIds(options.globals),
      nowMs: now(),
      maxResetDelayMs: options.maxResetDelayMs,
      fallbackResetDelayMs: options.fallbackResetDelayMs,
    });
    if (rewritten === errorMessage) return undefined;
    return { message: { ...event.message, errorMessage: rewritten } };
  });
}
