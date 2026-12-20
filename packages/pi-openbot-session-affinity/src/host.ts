export const T3_HOST_ENV_KEYS = [
  "T3_PI_MCP_EXTENSION_PATH",
  "T3_MCP_URL",
  "T3_MCP_BEARER_TOKEN",
  "T3_PI_RUNTIME_MODE",
] as const;

export const OPENBOT_MCP_SERVERS_SYMBOL = Symbol.for("openbot.pi.mcpServers");
export const OPENBOT_CUSTOM_ENDPOINTS_SYMBOL = Symbol.for("openbot.pi.customEndpoints");
export const OPENBOT_MCP_SERVERS_ENV = "OPENBOT_PI_MCP_SERVERS";
export const OPENBOT_CUSTOM_ENDPOINTS_ENV = "OPENBOT_PI_CUSTOM_ENDPOINTS";

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isOpenBotPiHost(
  env: Readonly<Record<string, string | undefined>> = process.env,
  globals: Readonly<Record<PropertyKey, unknown>> = globalThis as Record<PropertyKey, unknown>,
): boolean {
  for (const key of T3_HOST_ENV_KEYS) {
    if (nonEmptyTrimmed(env[key]) !== undefined) return false;
  }
  if (Array.isArray(globals[OPENBOT_MCP_SERVERS_SYMBOL])) return true;
  if (nonEmptyTrimmed(env[OPENBOT_MCP_SERVERS_ENV]) !== undefined) return true;
  if (nonEmptyTrimmed(globals[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL]) !== undefined) return true;
  return nonEmptyTrimmed(env[OPENBOT_CUSTOM_ENDPOINTS_ENV]) !== undefined;
}

export function getOpenBotCustomEndpointIds(
  env: Readonly<Record<string, string | undefined>> = process.env,
  globals: Readonly<Record<PropertyKey, unknown>> = globalThis as Record<PropertyKey, unknown>,
): ReadonlySet<string> {
  const raw =
    nonEmptyTrimmed(globals[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL]) ??
    nonEmptyTrimmed(env[OPENBOT_CUSTOM_ENDPOINTS_ENV]);
  if (raw === undefined) return new Set();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();

  const ids = new Set<string>();
  for (const entry of parsed) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !Object.hasOwn(entry, "id") ||
      !("id" in entry)
    ) {
      continue;
    }
    const id = nonEmptyTrimmed(entry.id);
    if (id !== undefined) ids.add(id);
  }
  return ids;
}
