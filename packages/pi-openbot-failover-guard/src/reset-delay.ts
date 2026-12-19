export const MAX_RESET_DELAY_MS = 6 * 60 * 60 * 1_000;
export const FALLBACK_RESET_DELAY_MS = 10 * 60 * 1_000;
export const MAX_CLOCK_HORIZON_MS = 90 * 24 * 60 * 60 * 1_000;
export const CLOCK_PRECISION_TOLERANCE_MS = 90_000;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;
const SERVER_DATE_SKEW_LIMIT_MS = 365 * DAY_MS;

export interface ProviderResponseSnapshot {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly observedAtMs: number;
}

export type ResetDelaySource =
  | "structured-body"
  | "header-reset"
  | "retry-after"
  | "held-clock"
  | "explicit-text"
  | "google-reset";

export interface ExtractedResetDelay {
  readonly delayMs: number;
  readonly source: ResetDelaySource;
}

export const RESET_DELAY_UNIT =
  "(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])";

const OPENBOT_RESET_DELAY = new RegExp(
  String.raw`\bresets? (?:in|after) ((?:\d+(?:\.\d+)?\s*${RESET_DELAY_UNIT}(?:,?\s*(?:and\s+)?))+)`,
  "iu",
);

const RESET_DELAY_PART = new RegExp(String.raw`(\d+(?:\.\d+)?)\s*(${RESET_DELAY_UNIT})`, "giu");

const RESET_DELAY_UNIT_MS: Readonly<Record<string, number>> = {
  d: DAY_MS,
  h: HOUR_MS,
  m: MINUTE_MS,
  s: SECOND_MS,
};

const GOOGLE_DURATION = String.raw`((?:\d+(?:\.\d+)?[hms])+)(?![\w.])`;
const GOOGLE_QUOTA_RESET_DELAY = new RegExp(String.raw`\bquotaResetDelay:${GOOGLE_DURATION}`, "u");
const GOOGLE_RETRY_DELAY = new RegExp(String.raw`\bretryDelay:${GOOGLE_DURATION}`, "u");
const GOOGLE_RESET_STAMP = /\bquotaResetTimeStamp:(\d{4}-\d\d-\d\dT[^\s\]]+)/u;

const BALANCE_DIAGNOSTIC = /\b(?:credits?|balance|quota|billing)\b/iu;

const SERVER_RETRY_DELAY = /\bServer requested (\d+(?:\.\d+)?)s retry delay\b/iu;
const POOL_USAGE_LIMIT_TEXT =
  /\bTry again (?:on (\d{4}-\d{2}-\d{2}) )?at (\d{1,2}):(\d{2}) UTC \(in about ([^)]+)\)/iu;
const HELD_CLOCK =
  /\b(?:not asked again before|until)\s+(?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+)?(\d{1,2}):(\d{2})\s+(UTC(?:[+-]\d{1,2}(?::\d{2})?)?|GMT|Z)(?![A-Za-z0-9:])/giu;
const RESET_AFTER_HINT = /\(\s*reset after\s+([^)]+)\)/iu;
const ISO_RESET_TIMESTAMP =
  /\b(?:resets? at|try again at|until)\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|GMT|UTC(?:[+-]\d{1,2}(?::\d{2})?)?|[+-]\d{2}:?\d{2})(?![A-Za-z0-9:])/giu;
const ZHIPU_RESET_TIMESTAMP =
  /(?:\bYour limit will reset at|您的限额将在)\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?!\s*(?:[:+\-Z\d]|UTC|GMT))/iu;
const RESETS_IN_SECONDS_FIELD = /"resets_in_seconds"\s*:\s*(-?\d+(?:\.\d+)?)/u;
const RESETS_AT_NUMBER_FIELD = /"resets_at"\s*:\s*(-?\d+(?:\.\d+)?)/u;
const RESETS_AT_STRING_FIELD = /"resets_at"\s*:\s*"([^"]+)"/u;

const MONTH_INDEX: Readonly<Record<string, number>> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

export function isOpenBotBalanceDiagnostic(message: string): boolean {
  return BALANCE_DIAGNOSTIC.test(message);
}

export function parseDurationTextMs(text: string): number {
  let delay = 0;
  for (const [, amount, unit] of text.matchAll(RESET_DELAY_PART)) {
    const unitMs = RESET_DELAY_UNIT_MS[unit?.[0]?.toLowerCase() ?? ""] ?? 0;
    const value = Number(amount);
    if (!Number.isFinite(value) || value < 0) continue;
    delay += value * unitMs;
  }
  return Number.isFinite(delay) && delay > 0 ? delay : 0;
}

export function parseOpenBotNamedResetDelayMs(message: string): number | null {
  const named = OPENBOT_RESET_DELAY.exec(message)?.[1];
  if (!named) return null;
  const delay = parseDurationTextMs(named);
  return delay > 0 ? delay : null;
}

function parseGoogleResetDelayMs(message: string, nowMs: number): number {
  const quota = GOOGLE_QUOTA_RESET_DELAY.exec(message)?.[1];
  if (quota) return parseDurationTextMs(quota);
  const stampText = GOOGLE_RESET_STAMP.exec(message)?.[1];
  if (stampText) {
    const stamp = Date.parse(stampText);
    if (Number.isFinite(stamp)) return stamp - nowMs;
  }
  const retry = GOOGLE_RETRY_DELAY.exec(message)?.[1];
  return retry ? parseDurationTextMs(retry) : 0;
}

export function parseOpenBotResetDelayMs(message: string, nowMs = Date.now()): number | null {
  const named = parseOpenBotNamedResetDelayMs(message);
  if (named !== null) return named;
  const delay = parseGoogleResetDelayMs(message, nowMs);
  return delay > 0 ? delay : null;
}

export function clampResetDelayMs(delayMs: number, maxResetDelayMs = MAX_RESET_DELAY_MS): number {
  const roundedMs = Math.max(Math.ceil(delayMs / SECOND_MS) * SECOND_MS, SECOND_MS);
  return Math.min(roundedMs, maxResetDelayMs);
}

export function formatResetDuration(delayMs: number): string {
  let remaining = Math.max(1, Math.ceil(delayMs / SECOND_MS));
  const days = Math.floor(remaining / 86_400);
  remaining %= 86_400;
  const hours = Math.floor(remaining / 3_600);
  remaining %= 3_600;
  const minutes = Math.floor(remaining / 60);
  const seconds = remaining % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function getHeader(
  headers: Readonly<Record<string, string>>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function referenceClock(
  response: ProviderResponseSnapshot | undefined,
  nowMs: number,
): { readonly refNowMs: number; readonly elapsedMs: number } {
  if (!response) return { refNowMs: nowMs, elapsedMs: 0 };
  const elapsedMs = Math.max(0, nowMs - response.observedAtMs);
  const dateHeader = getHeader(response.headers, "date");
  if (dateHeader) {
    const serverDateMs = Date.parse(dateHeader);
    if (
      Number.isFinite(serverDateMs) &&
      Math.abs(serverDateMs - nowMs) <= SERVER_DATE_SKEW_LIMIT_MS
    ) {
      return { refNowMs: serverDateMs + elapsedMs, elapsedMs };
    }
  }
  return { refNowMs: nowMs, elapsedMs };
}

function parseZoneOffsetMs(zone: string): number | null {
  const normalized = zone.trim().toUpperCase();
  if (normalized === "UTC" || normalized === "GMT" || normalized === "Z") return 0;
  const match = /^(?:UTC)?([+-])(\d{1,2})(?::?(\d{2}))?$/u.exec(normalized);
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = match[3] ? Number(match[3]) : 0;
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours > 14 || minutes > 59 || (hours === 14 && minutes > 0)) return null;
  return sign * (hours * HOUR_MS + minutes * MINUTE_MS);
}

function validatedUtcTimestampMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  offsetMs: number,
): number | null {
  if (month < 0 || month > 11 || day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  const localAsUtc = Date.UTC(year, month, day, hour, minute, second, millisecond);
  const check = new Date(localAsUtc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  return localAsUtc - offsetMs;
}

function soonestPositive(current: number | null, candidate: number): number | null {
  if (!Number.isFinite(candidate) || candidate <= 0 || candidate > MAX_CLOCK_HORIZON_MS) {
    return current;
  }
  if (current === null || candidate < current) return candidate;
  return current;
}

function extractHeaderResetMs(
  response: ProviderResponseSnapshot | undefined,
  refNowMs: number,
): number | null {
  if (!response) return null;
  const value = getHeader(response.headers, "x-magpie-limit-reset");
  if (!value) return null;
  const targetMs = Date.parse(value);
  if (!Number.isFinite(targetMs)) return null;
  const delay = targetMs - refNowMs;
  return delay > 0 && delay <= MAX_CLOCK_HORIZON_MS ? delay : null;
}

function parseRetryAfterHeaderMs(
  response: ProviderResponseSnapshot | undefined,
  refNowMs: number,
  elapsedMs: number,
): number | null {
  if (!response) return null;
  const retryAfterMs = getHeader(response.headers, "retry-after-ms");
  if (retryAfterMs) {
    const parsed = Number.parseFloat(retryAfterMs);
    if (Number.isFinite(parsed) && parsed > 0) {
      const remaining = parsed - elapsedMs;
      if (remaining > 0) return remaining;
    }
  }
  const retryAfter = getHeader(response.headers, "retry-after");
  if (!retryAfter) return null;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) {
    const remaining = seconds * SECOND_MS - elapsedMs;
    return remaining > 0 ? remaining : null;
  }
  const httpDateMs = Date.parse(retryAfter);
  if (!Number.isFinite(httpDateMs)) return null;
  const delay = httpDateMs - refNowMs;
  return delay > 0 && delay <= MAX_CLOCK_HORIZON_MS ? delay : null;
}

function parseServerRetryDelayTextMs(message: string, elapsedMs: number): number | null {
  const match = SERVER_RETRY_DELAY.exec(message);
  if (!match) return null;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const remaining = seconds * SECOND_MS - elapsedMs;
  return remaining > 0 ? remaining : null;
}

function collectJsonObjects(message: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (let start = 0; start < message.length; start += 1) {
    if (message[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < message.length; index += 1) {
      const char = message[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
      } else if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed: unknown = JSON.parse(message.slice(start, index + 1));
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
              objects.push(parsed as Record<string, unknown>);
            }
          } catch {}
          start = index;
          break;
        }
      }
    }
  }
  return objects;
}

function extractResetsFromObject(
  record: Record<string, unknown>,
  refNowMs: number,
  elapsedMs: number,
): number | null {
  const nestedError = record.error;
  const candidates: Record<string, unknown>[] = [];
  if (nestedError !== null && typeof nestedError === "object" && !Array.isArray(nestedError)) {
    candidates.push(nestedError as Record<string, unknown>);
  }
  candidates.push(record);
  for (const source of candidates) {
    const resetsInSeconds = source.resets_in_seconds;
    if (
      typeof resetsInSeconds === "number" &&
      Number.isFinite(resetsInSeconds) &&
      resetsInSeconds > 0
    ) {
      const remaining = resetsInSeconds * SECOND_MS - elapsedMs;
      if (remaining > 0) return remaining;
    }
  }
  for (const source of candidates) {
    const resetsAt = source.resets_at;
    if (typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0) {
      const targetMs = resetsAt >= 1e12 ? resetsAt : resetsAt * SECOND_MS;
      const remaining = targetMs - refNowMs;
      if (remaining > 0 && remaining <= MAX_CLOCK_HORIZON_MS) return remaining;
    } else if (typeof resetsAt === "string") {
      const targetMs = Date.parse(resetsAt);
      if (Number.isFinite(targetMs)) {
        const remaining = targetMs - refNowMs;
        if (remaining > 0 && remaining <= MAX_CLOCK_HORIZON_MS) return remaining;
      }
    }
  }
  return null;
}

function extractStructuredBodyResetMs(
  message: string,
  refNowMs: number,
  elapsedMs: number,
): number | null {
  for (const object of collectJsonObjects(message)) {
    const extracted = extractResetsFromObject(object, refNowMs, elapsedMs);
    if (extracted !== null) return extracted;
  }
  const secondsMatch = RESETS_IN_SECONDS_FIELD.exec(message);
  if (secondsMatch) {
    const seconds = Number(secondsMatch[1]);
    if (Number.isFinite(seconds) && seconds > 0) {
      const remaining = seconds * SECOND_MS - elapsedMs;
      if (remaining > 0) return remaining;
    }
  }
  const atNumberMatch = RESETS_AT_NUMBER_FIELD.exec(message);
  if (atNumberMatch) {
    const raw = Number(atNumberMatch[1]);
    if (Number.isFinite(raw) && raw > 0) {
      const targetMs = raw >= 1e12 ? raw : raw * SECOND_MS;
      const remaining = targetMs - refNowMs;
      if (remaining > 0 && remaining <= MAX_CLOCK_HORIZON_MS) return remaining;
    }
  }
  const atStringMatch = RESETS_AT_STRING_FIELD.exec(message);
  if (atStringMatch) {
    const targetMs = Date.parse(atStringMatch[1]);
    if (Number.isFinite(targetMs)) {
      const remaining = targetMs - refNowMs;
      if (remaining > 0 && remaining <= MAX_CLOCK_HORIZON_MS) return remaining;
    }
  }
  return null;
}

function extractPoolUsageLimitMessageMs(message: string, refNowMs: number): number | null {
  const match = POOL_USAGE_LIMIT_TEXT.exec(message);
  if (!match) return null;
  const durationMs = parseDurationTextMs(match[4]);
  if (durationMs > 0) return durationMs;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  if (match[1]) {
    const [year, month, day] = match[1].split("-").map(Number);
    const utcMs = validatedUtcTimestampMs(year, month - 1, day, hour, minute, 0, 0, 0);
    if (utcMs === null) return null;
    const delay = utcMs - refNowMs;
    return delay > 0 && delay <= MAX_CLOCK_HORIZON_MS ? delay : null;
  }
  return resolveTimeOnlyDelayMs(hour, minute, 0, refNowMs);
}

function resolveTimeOnlyDelayMs(
  hour: number,
  minute: number,
  offsetMs: number,
  refNowMs: number,
): number | null {
  const refInZone = new Date(refNowMs + offsetMs);
  const year = refInZone.getUTCFullYear();
  const month = refInZone.getUTCMonth();
  const day = refInZone.getUTCDate();
  const todayTarget = validatedUtcTimestampMs(year, month, day, hour, minute, 0, 0, offsetMs);
  if (todayTarget === null) return null;
  const delta0 = todayTarget - refNowMs;
  if (delta0 > 0 && delta0 <= DAY_MS) return delta0;
  if (delta0 < -12 * HOUR_MS) {
    const tomorrow = new Date(Date.UTC(year, month, day + 1));
    const tomorrowTarget = validatedUtcTimestampMs(
      tomorrow.getUTCFullYear(),
      tomorrow.getUTCMonth(),
      tomorrow.getUTCDate(),
      hour,
      minute,
      0,
      0,
      offsetMs,
    );
    if (tomorrowTarget !== null) {
      const delta1 = tomorrowTarget - refNowMs;
      if (delta1 > 0 && delta1 <= 12 * HOUR_MS) return delta1;
    }
  }
  return null;
}

function extractHeldClockDelayMs(message: string, refNowMs: number): number | null {
  let best: number | null = null;
  for (const match of message.matchAll(HELD_CLOCK)) {
    const monthName = match[1];
    const dayRaw = match[2];
    const hour = Number(match[3]);
    const minute = Number(match[4]);
    const offsetMs = parseZoneOffsetMs(match[5]);
    if (offsetMs === null || hour < 0 || hour > 23 || minute < 0 || minute > 59) continue;
    if (monthName !== undefined && dayRaw !== undefined) {
      const month = MONTH_INDEX[monthName.toLowerCase()];
      const day = Number(dayRaw);
      if (month === undefined || !Number.isInteger(day) || day < 1 || day > 31) continue;
      const refYear = new Date(refNowMs + offsetMs).getUTCFullYear();
      for (const year of [refYear, refYear + 1]) {
        const utcMs = validatedUtcTimestampMs(year, month, day, hour, minute, 0, 0, offsetMs);
        if (utcMs === null) continue;
        const delta = utcMs - refNowMs;
        if (delta > 0 && delta <= MAX_CLOCK_HORIZON_MS) {
          best = soonestPositive(best, delta);
          break;
        }
      }
    } else {
      const delta = resolveTimeOnlyDelayMs(hour, minute, offsetMs, refNowMs);
      if (delta !== null) best = soonestPositive(best, delta);
    }
  }
  const poolMessageMs = extractPoolUsageLimitMessageMs(message, refNowMs);
  if (poolMessageMs !== null) best = soonestPositive(best, poolMessageMs);
  const resetAfterMatch = RESET_AFTER_HINT.exec(message);
  if (resetAfterMatch) {
    const hintMs = parseDurationTextMs(resetAfterMatch[1]);
    if (hintMs > 0) best = soonestPositive(best, hintMs);
  }
  for (const match of message.matchAll(ISO_RESET_TIMESTAMP)) {
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] ? Number(match[6]) : 0;
    const fraction = match[7] ? Number(`0.${match[7]}`) * SECOND_MS : 0;
    const offsetMs = parseZoneOffsetMs(match[8]);
    if (offsetMs === null) continue;
    const utcMs = validatedUtcTimestampMs(
      year,
      month,
      day,
      hour,
      minute,
      second,
      fraction,
      offsetMs,
    );
    if (utcMs === null) continue;
    best = soonestPositive(best, utcMs - refNowMs);
  }
  const zhipuMatch = ZHIPU_RESET_TIMESTAMP.exec(message);
  if (zhipuMatch) {
    const utcMs = validatedUtcTimestampMs(
      Number(zhipuMatch[1]),
      Number(zhipuMatch[2]) - 1,
      Number(zhipuMatch[3]),
      Number(zhipuMatch[4]),
      Number(zhipuMatch[5]),
      zhipuMatch[6] ? Number(zhipuMatch[6]) : 0,
      0,
      8 * HOUR_MS,
    );
    if (utcMs !== null) best = soonestPositive(best, utcMs - refNowMs);
  }
  return best;
}

export function resolveResetDelay(
  errorMessage: string,
  response?: ProviderResponseSnapshot,
  nowMs = Date.now(),
): ExtractedResetDelay | null {
  const { refNowMs, elapsedMs } = referenceClock(response, nowMs);
  const structuredMs = extractStructuredBodyResetMs(errorMessage, refNowMs, elapsedMs);
  if (structuredMs !== null) return { delayMs: structuredMs, source: "structured-body" };
  const headerResetMs = extractHeaderResetMs(response, refNowMs);
  if (headerResetMs !== null) return { delayMs: headerResetMs, source: "header-reset" };
  const retryAfterMs =
    parseRetryAfterHeaderMs(response, refNowMs, elapsedMs) ??
    parseServerRetryDelayTextMs(errorMessage, elapsedMs);
  const heldClockMs = extractHeldClockDelayMs(errorMessage, refNowMs);
  if (retryAfterMs !== null && heldClockMs !== null) {
    if (heldClockMs > retryAfterMs + CLOCK_PRECISION_TOLERANCE_MS) {
      return { delayMs: heldClockMs, source: "held-clock" };
    }
    return { delayMs: retryAfterMs, source: "retry-after" };
  }
  if (retryAfterMs !== null) return { delayMs: retryAfterMs, source: "retry-after" };
  if (heldClockMs !== null) return { delayMs: heldClockMs, source: "held-clock" };
  const explicitMs = parseOpenBotNamedResetDelayMs(errorMessage);
  if (explicitMs !== null) return { delayMs: explicitMs, source: "explicit-text" };
  const googleMs = parseGoogleResetDelayMs(errorMessage, refNowMs);
  if (googleMs > 0) return { delayMs: googleMs, source: "google-reset" };
  return null;
}
