import { isKeyOnlyBuiltInProvider } from "./host.ts";
import {
  FALLBACK_RESET_DELAY_MS,
  MAX_RESET_DELAY_MS,
  RESET_DELAY_UNIT,
  clampResetDelayMs,
  formatResetDuration,
  getHeader,
  isOpenBotBalanceDiagnostic,
  parseDurationTextMs,
  parseOpenBotNamedResetDelayMs,
  parseOpenBotResetDelayMs,
  resolveResetDelay,
  type ProviderResponseSnapshot,
} from "./reset-delay.ts";

export interface FailoverGuardInput {
  readonly errorMessage: string;
  readonly provider?: string;
  readonly response?: ProviderResponseSnapshot;
  readonly customEndpointIds?: ReadonlySet<string>;
  readonly nowMs?: number;
  readonly maxResetDelayMs?: number;
  readonly fallbackResetDelayMs?: number;
}

export const FAR_QUOTA_RETRY_STOP_THRESHOLD_MS = 5 * 60 * 1_000;

const LEADING_STATUS = /^\s*([1-5]\d\d)(?::|\s)/u;
const EMBEDDED_RETRY_DELAY_STATUS =
  /\bServer requested \d+(?:\.\d+)?s retry delay\b[^\n]*?\b([1-5]\d\d)(?::|\s)/iu;
const PURE_TRANSPORT_OR_ABORT =
  /\b(?:connection error|econnreset|econnrefused|econnaborted|etimedout|enotfound|eai_again|fetch failed|socket hang up|request aborted)\b/iu;
const QUOTA_OR_RATE_LIMIT =
  /\b(?:rate[_ -]?limit(?:ed|ing|_error|_exceeded)?|too many requests|usage[_ -]?limit|quota[_ -]?exhausted|insufficient[_ -]?quota|out of its allowance|usage cap reached|spend cap reached|budget reached|budget unknown)\b/iu;
const FAR_QUOTA_EXHAUSTION_TEXT =
  /\b(?:quota[_ -]?exhausted|usage[_ -]?limit[_ -]?reached|out of its allowance)\b/iu;
const PI_NON_RETRYABLE_LIMIT_MARKER =
  /\b(?:insufficient_quota|quota exceeded|out of budget|billing|GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded)\b|"code"\s*:\s*"?1308(?![0-9])/iu;
const TRANSPORT_EXEMPTION =
  /\b(?:quota|rate|limit|retry delay|allowance|usage cap|spend cap|budget)\b/iu;

const RESET_DELAY_REPLACE = new RegExp(
  String.raw`\bresets? (?:in|after) (\d+(?:\.\d+)?\s*${RESET_DELAY_UNIT}(?:(?:,?\s*(?:and\s+)?)\d+(?:\.\d+)?\s*${RESET_DELAY_UNIT})*)`,
  "giu",
);

function selectApplicableResponse(
  errorMessage: string,
  response: ProviderResponseSnapshot | undefined,
  leadingStatus: number | undefined,
): ProviderResponseSnapshot | undefined {
  if (!response || response.status < 400) return undefined;
  if (leadingStatus !== undefined && leadingStatus !== response.status) return undefined;
  if (
    leadingStatus === undefined &&
    PURE_TRANSPORT_OR_ABORT.test(errorMessage) &&
    !TRANSPORT_EXEMPTION.test(errorMessage)
  ) {
    return undefined;
  }
  return response;
}

function clampNamedResetDelays(errorMessage: string, maxResetDelayMs: number): string {
  const replacement = `resets in ${formatResetDuration(maxResetDelayMs)}`;
  return errorMessage.replace(RESET_DELAY_REPLACE, (fullMatch, durationText: string) => {
    const parsedMs = parseDurationTextMs(durationText);
    return parsedMs > maxResetDelayMs ? replacement : fullMatch;
  });
}

function shouldSuppressPiRetry(
  errorMessage: string,
  effectiveStatus: number | undefined,
  applicableResponse: ProviderResponseSnapshot | undefined,
  rawDelayMs: number,
): boolean {
  if (effectiveStatus !== 429) return false;
  if (rawDelayMs <= FAR_QUOTA_RETRY_STOP_THRESHOLD_MS) return false;
  if (PI_NON_RETRYABLE_LIMIT_MARKER.test(errorMessage)) return false;
  const shouldNotRetry =
    applicableResponse !== undefined &&
    getHeader(applicableResponse.headers, "x-should-retry")?.toLowerCase() === "false";
  return shouldNotRetry || FAR_QUOTA_EXHAUSTION_TEXT.test(errorMessage);
}

function formatRewrittenMessage(
  errorMessage: string,
  applicableResponse: ProviderResponseSnapshot | undefined,
  delayMs: number,
  maxResetDelayMs: number,
  suppressRetry: boolean,
): string {
  const clampedMs = clampResetDelayMs(delayMs, maxResetDelayMs);
  const needsStatusPrefix =
    applicableResponse?.status === 429 && !LEADING_STATUS.test(errorMessage);
  const prefix = needsStatusPrefix ? "429 " : "";
  const duration = formatResetDuration(clampedMs);
  const detail = suppressRetry ? `quota exceeded; resets in ${duration}` : `resets in ${duration}`;
  return `${prefix}${errorMessage} (${detail})`;
}

export function rewriteFailoverError(input: FailoverGuardInput): string {
  const errorMessage = input.errorMessage;
  if (errorMessage.trim().length === 0) return errorMessage;

  const nowMs = input.nowMs ?? Date.now();
  const maxResetDelayMs = input.maxResetDelayMs ?? MAX_RESET_DELAY_MS;
  const fallbackResetDelayMs = Math.min(
    input.fallbackResetDelayMs ?? FALLBACK_RESET_DELAY_MS,
    maxResetDelayMs,
  );

  const leadingStatusMatch = LEADING_STATUS.exec(errorMessage);
  const leadingStatus = leadingStatusMatch ? Number(leadingStatusMatch[1]) : undefined;
  const applicableResponse = selectApplicableResponse(errorMessage, input.response, leadingStatus);
  const embeddedStatusMatch = EMBEDDED_RETRY_DELAY_STATUS.exec(errorMessage);
  const effectiveStatus =
    applicableResponse?.status ??
    leadingStatus ??
    (embeddedStatusMatch ? Number(embeddedStatusMatch[1]) : undefined);

  const hasBalanceWord = isOpenBotBalanceDiagnostic(errorMessage);
  if (effectiveStatus !== undefined && effectiveStatus >= 500 && !hasBalanceWord) {
    return errorMessage;
  }
  const isQuotaOrRateLimit = effectiveStatus === 429 || QUOTA_OR_RATE_LIMIT.test(errorMessage);
  const isCustomEndpoint =
    input.provider !== undefined && (input.customEndpointIds?.has(input.provider) ?? false);
  const isBuiltInKeyOnly402 = effectiveStatus === 402 && isKeyOnlyBuiltInProvider(input.provider);

  const existingNamedDelayMs = parseOpenBotNamedResetDelayMs(errorMessage);
  const existingOpenBotDelayMs = parseOpenBotResetDelayMs(errorMessage, nowMs);
  const extracted = resolveResetDelay(errorMessage, applicableResponse, nowMs);

  if (isBuiltInKeyOnly402 && extracted === null && existingOpenBotDelayMs === null) {
    return errorMessage;
  }

  if (existingNamedDelayMs !== null) {
    return clampNamedResetDelays(errorMessage, maxResetDelayMs);
  }

  if (
    extracted !== null &&
    (isQuotaOrRateLimit ||
      hasBalanceWord ||
      (existingOpenBotDelayMs !== null && existingOpenBotDelayMs > maxResetDelayMs))
  ) {
    return formatRewrittenMessage(
      errorMessage,
      applicableResponse,
      extracted.delayMs,
      maxResetDelayMs,
      shouldSuppressPiRetry(errorMessage, effectiveStatus, applicableResponse, extracted.delayMs),
    );
  }

  if (
    hasBalanceWord &&
    existingOpenBotDelayMs === null &&
    !isBuiltInKeyOnly402 &&
    (isQuotaOrRateLimit || isCustomEndpoint)
  ) {
    return formatRewrittenMessage(
      errorMessage,
      applicableResponse,
      fallbackResetDelayMs,
      maxResetDelayMs,
      false,
    );
  }

  return errorMessage;
}
