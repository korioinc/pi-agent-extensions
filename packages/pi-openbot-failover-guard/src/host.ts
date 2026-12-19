const T3_HOST_ENV_KEYS = [
  "T3_PI_MCP_EXTENSION_PATH",
  "T3_MCP_URL",
  "T3_MCP_BEARER_TOKEN",
  "T3_PI_RUNTIME_MODE",
] as const;

const OPENBOT_MCP_SERVERS_SYMBOL = Symbol.for("openbot.pi.mcpServers");
const OPENBOT_CUSTOM_ENDPOINTS_SYMBOL = Symbol.for("openbot.pi.customEndpoints");

const KEY_ONLY_BUILT_IN_PROVIDERS = new Set(["openrouter", "deepseek", "inception"]);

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
  if (nonEmptyTrimmed(env.OPENBOT_PI_MCP_SERVERS) !== undefined) return true;
  return nonEmptyTrimmed(globals[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL]) !== undefined;
}

export function getOpenBotCustomEndpointIds(
  globals: Readonly<Record<PropertyKey, unknown>> = globalThis as Record<PropertyKey, unknown>,
): ReadonlySet<string> {
  const raw = globals[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL];
  if (typeof raw !== "string") return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();
  const ids = new Set<string>();
  for (const entry of parsed) {
    if (entry === null || typeof entry !== "object") continue;
    const id = nonEmptyTrimmed((entry as Record<string, unknown>).id);
    if (id !== undefined) ids.add(id);
  }
  return ids;
}

export function isKeyOnlyBuiltInProvider(provider: string | undefined): boolean {
  if (typeof provider !== "string") return false;
  return KEY_ONLY_BUILT_IN_PROVIDERS.has(provider.trim().toLowerCase());
}
