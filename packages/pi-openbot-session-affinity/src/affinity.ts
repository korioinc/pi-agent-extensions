export type SessionAffinityFormat = "openai" | "openai-nosession" | "openrouter";

export type MutableRequestHeaders = Record<string, string | null>;

export interface AffinityModelLike {
  readonly provider: string;
  readonly api: string;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly compat?: unknown;
}

export interface ApplySessionAffinityOptions {
  readonly model: AffinityModelLike | undefined;
  readonly sessionId: unknown;
  readonly customEndpointIds: ReadonlySet<string>;
}

export const OPENAI_AFFINITY_HEADERS = [
  "session-id",
  "x-session-affinity",
  "x-client-request-id",
] as const;

export const OPENAI_NOSESSION_AFFINITY_HEADERS = [
  "x-session-affinity",
  "x-client-request-id",
] as const;

export const OPENROUTER_AFFINITY_HEADERS = ["x-session-id"] as const;

const PRINTABLE_ASCII_PATTERN = /^[\x20-\x7e]+$/u;

export function sanitizeSessionId(sessionId: unknown): string | undefined {
  if (typeof sessionId !== "string") return undefined;
  if (!PRINTABLE_ASCII_PATTERN.test(sessionId)) return undefined;
  const trimmed = sessionId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isOpenRouterBaseUrl(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== "string") return false;
  const parsed = URL.parse(baseUrl.trim());
  if (!parsed) return false;
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/u, "");
  return hostname === "openrouter.ai" || hostname.endsWith(".openrouter.ai");
}

function readCompatSettings(compat: unknown): {
  readonly sendSessionAffinityHeaders: boolean | undefined;
  readonly sessionAffinityFormat: SessionAffinityFormat | undefined;
} {
  if (typeof compat !== "object" || compat === null) {
    return { sendSessionAffinityHeaders: undefined, sessionAffinityFormat: undefined };
  }
  const sendSessionAffinityHeaders =
    Object.hasOwn(compat, "sendSessionAffinityHeaders") &&
    "sendSessionAffinityHeaders" in compat &&
    typeof compat.sendSessionAffinityHeaders === "boolean"
      ? compat.sendSessionAffinityHeaders
      : undefined;
  let sessionAffinityFormat: SessionAffinityFormat | undefined;
  if (Object.hasOwn(compat, "sessionAffinityFormat") && "sessionAffinityFormat" in compat) {
    const value = compat.sessionAffinityFormat;
    if (value === "openai" || value === "openai-nosession" || value === "openrouter") {
      sessionAffinityFormat = value;
    }
  }
  return { sendSessionAffinityHeaders, sessionAffinityFormat };
}

export function resolveAffinityHeaderNames(
  model: AffinityModelLike | undefined,
  customEndpointIds: ReadonlySet<string>,
): readonly string[] {
  if (!model || !customEndpointIds.has(model.provider) || model.api !== "openai-completions") {
    return [];
  }

  const compat = readCompatSettings(model.compat);
  if (compat.sendSessionAffinityHeaders === false) return [];
  if (compat.sessionAffinityFormat === "openrouter") return OPENROUTER_AFFINITY_HEADERS;
  if (compat.sessionAffinityFormat === "openai-nosession") return OPENAI_NOSESSION_AFFINITY_HEADERS;
  if (compat.sessionAffinityFormat === "openai") return OPENAI_AFFINITY_HEADERS;
  if (model.provider === "openrouter" || isOpenRouterBaseUrl(model.baseUrl)) return [];
  return OPENAI_AFFINITY_HEADERS;
}

function hasDefinedRequestHeader(headers: MutableRequestHeaders, targetName: string): boolean {
  const expected = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === expected && value !== undefined) return true;
  }
  return false;
}

function hasNonEmptyModelHeader(
  headers: Readonly<Record<string, string>> | undefined,
  targetName: string,
): boolean {
  if (!headers) return false;
  const expected = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === expected && typeof value === "string" && value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

export function applySessionAffinityHeaders(
  headers: MutableRequestHeaders,
  options: ApplySessionAffinityOptions,
): readonly string[] {
  const sessionId = sanitizeSessionId(options.sessionId);
  if (sessionId === undefined) return [];

  const headerNames = resolveAffinityHeaderNames(options.model, options.customEndpointIds);
  if (headerNames.length === 0) return [];

  const applied: string[] = [];
  for (const name of headerNames) {
    if (hasDefinedRequestHeader(headers, name)) continue;
    if (hasNonEmptyModelHeader(options.model?.headers, name)) continue;
    headers[name] = sessionId;
    applied.push(name);
  }
  return applied;
}
