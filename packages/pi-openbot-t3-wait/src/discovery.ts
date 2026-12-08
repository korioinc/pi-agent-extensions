export type T3ToolKind = "t3_thread_read" | "t3_pending_request";

const T3_TOOL_KINDS = new Set<T3ToolKind>(["t3_thread_read", "t3_pending_request"]);
const EXCLUDED_T3_BRIDGE_SERVERS = new Set(["t3-code", "t3_code"]);
const EXCLUDED_T3_BRIDGE_NAMESPACES = new Set(["mcp__t3-code", "mcp__t3_code"]);
const T3_HOST_ENV_KEYS = [
  "T3_PI_MCP_EXTENSION_PATH",
  "T3_MCP_URL",
  "T3_MCP_BEARER_TOKEN",
  "T3_PI_RUNTIME_MODE",
] as const;
const OPENBOT_MCP_SERVERS_SYMBOL = Symbol.for("openbot.pi.mcpServers");

export interface CallableToolLike {
  readonly name: string;
  readonly label?: string;
}

export interface ToolInfoLike {
  readonly name: string;
  readonly exposure?: string;
  readonly namespace?: {
    readonly name: string;
    readonly aliases?: readonly string[];
    readonly description?: string;
  };
}

export interface RegisteredMcpServerLike {
  readonly name: string;
  readonly config?: {
    readonly description?: string;
  };
}

export interface T3McpConnection {
  readonly namespace: string;
  readonly serverName: string;
  readonly aliases: readonly string[];
  readonly label?: string;
  readonly readToolName?: string;
  readonly pendingRequestToolName?: string;
}

export interface T3ServerSummary {
  readonly namespace: string;
  readonly name: string;
  readonly label?: string;
}

export type ResolveT3ConnectionResult =
  | { readonly ok: true; readonly connection: T3McpConnection }
  | {
      readonly ok: false;
      readonly message: string;
      readonly availableServers: T3ServerSummary[];
    };

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = nonEmptyTrimmed(value);
    if (trimmed === undefined || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function isOpenBotPiHost(
  env: Readonly<Record<string, string | undefined>> = process.env,
  globals: Readonly<Record<PropertyKey, unknown>> = globalThis as Record<PropertyKey, unknown>,
): boolean {
  for (const key of T3_HOST_ENV_KEYS) {
    if (nonEmptyTrimmed(env[key]) !== undefined) return false;
  }
  if (Array.isArray(globals[OPENBOT_MCP_SERVERS_SYMBOL])) return true;
  return nonEmptyTrimmed(env.OPENBOT_PI_MCP_SERVERS) !== undefined;
}

export function identifyT3ToolKind(tool: {
  readonly name: string;
  readonly label?: string;
}): { readonly serverName: string; readonly kind: T3ToolKind } | undefined {
  if (!tool.name.startsWith("mcp__")) return undefined;

  if (typeof tool.label === "string") {
    const slashIndex = tool.label.lastIndexOf("/");
    if (slashIndex > 0) {
      const serverName = tool.label.slice(0, slashIndex).trim();
      const rawToolName = tool.label.slice(slashIndex + 1).trim();
      if (serverName.length > 0 && T3_TOOL_KINDS.has(rawToolName as T3ToolKind)) {
        if (EXCLUDED_T3_BRIDGE_SERVERS.has(serverName.toLowerCase())) return undefined;
        return { serverName, kind: rawToolName as T3ToolKind };
      }
    }
  }

  const match = /^mcp__(.+?)__(t3_thread_read|t3_pending_request)$/u.exec(tool.name);
  if (!match || EXCLUDED_T3_BRIDGE_SERVERS.has(match[1].toLowerCase())) return undefined;
  return { serverName: match[1], kind: match[2] as T3ToolKind };
}

export function toServerSummary(connection: T3McpConnection): T3ServerSummary {
  return {
    namespace: connection.namespace,
    name: connection.serverName,
    ...(connection.label !== undefined ? { label: connection.label } : {}),
  };
}

export function discoverT3Connections(
  callableTools: readonly CallableToolLike[],
  allTools: readonly ToolInfoLike[],
  registeredMcpServers: readonly RegisteredMcpServerLike[] = [],
): T3McpConnection[] {
  const infoByName = new Map<string, ToolInfoLike>();
  for (const info of allTools) {
    infoByName.set(info.name, info);
  }

  const registeredLabelByName = new Map<string, string>();
  for (const server of registeredMcpServers) {
    const description = nonEmptyTrimmed(server.config?.description);
    if (description !== undefined) registeredLabelByName.set(server.name, description);
  }

  interface MutableConnection {
    namespace: string;
    serverName: string;
    aliases: string[];
    label?: string;
    readToolName?: string;
    pendingRequestToolName?: string;
  }

  const grouped = new Map<string, MutableConnection>();

  for (const tool of callableTools) {
    const identified = identifyT3ToolKind(tool);
    if (!identified) continue;

    const info = infoByName.get(tool.name);
    if (info?.exposure === "hidden") continue;
    const namespace =
      nonEmptyTrimmed(info?.namespace?.name) ?? `mcp__${identified.serverName.replace(/-/gu, "_")}`;
    const serverName = nonEmptyTrimmed(info?.namespace?.aliases?.[0]) ?? identified.serverName;
    if (
      EXCLUDED_T3_BRIDGE_SERVERS.has(serverName.toLowerCase()) ||
      EXCLUDED_T3_BRIDGE_NAMESPACES.has(namespace.toLowerCase())
    ) {
      continue;
    }
    const aliases = uniqueStrings([
      ...(info?.namespace?.aliases ?? []),
      identified.serverName,
      serverName,
    ]);
    const label =
      nonEmptyTrimmed(info?.namespace?.description) ??
      registeredLabelByName.get(serverName) ??
      registeredLabelByName.get(identified.serverName);

    let entry = grouped.get(namespace);
    if (!entry) {
      entry = {
        namespace,
        serverName,
        aliases,
        ...(label !== undefined ? { label } : {}),
      };
      grouped.set(namespace, entry);
    } else {
      entry.aliases = uniqueStrings([...entry.aliases, ...aliases]);
      if (entry.label === undefined && label !== undefined) entry.label = label;
    }

    if (identified.kind === "t3_thread_read") entry.readToolName ??= tool.name;
    else if (identified.kind === "t3_pending_request") entry.pendingRequestToolName ??= tool.name;
  }

  return [...grouped.values()].sort((left, right) => {
    const leftName = (left.label ?? left.namespace).toLowerCase();
    const rightName = (right.label ?? right.namespace).toLowerCase();
    if (leftName !== rightName) return leftName.localeCompare(rightName);
    return left.namespace.localeCompare(right.namespace);
  });
}

function connectionIdentifiers(connection: T3McpConnection): string[] {
  return uniqueStrings([
    connection.namespace,
    connection.serverName,
    ...connection.aliases,
    connection.label,
  ]);
}

export function resolveT3Connection(
  connections: readonly T3McpConnection[],
  requestedServer?: string,
): ResolveT3ConnectionResult {
  const availableServers = connections.map(toServerSummary);
  if (connections.length === 0) {
    return {
      ok: false,
      message: "No callable T3 MCP connection is registered in this session.",
      availableServers,
    };
  }

  if (requestedServer === undefined) {
    if (connections.length === 1) {
      return { ok: true, connection: connections[0] };
    }
    return {
      ok: false,
      message: "Multiple T3 MCP connections are registered; pass `server` to select one.",
      availableServers,
    };
  }

  const query = nonEmptyTrimmed(requestedServer)?.toLowerCase();
  if (query === undefined) {
    return {
      ok: false,
      message: "`server` must be a non-empty string.",
      availableServers,
    };
  }

  const exactMatches = connections.filter((connection) =>
    connectionIdentifiers(connection).some((identifier) => identifier.toLowerCase() === query),
  );
  if (exactMatches.length === 1) {
    return { ok: true, connection: exactMatches[0] };
  }
  if (exactMatches.length > 1) {
    return {
      ok: false,
      message: `Server selector "${requestedServer}" matched multiple T3 MCP connections.`,
      availableServers,
    };
  }

  const partialMatches = connections.filter((connection) =>
    connectionIdentifiers(connection).some((identifier) =>
      identifier.toLowerCase().includes(query),
    ),
  );
  if (partialMatches.length === 1) {
    return { ok: true, connection: partialMatches[0] };
  }
  if (partialMatches.length > 1) {
    return {
      ok: false,
      message: `Server selector "${requestedServer}" is ambiguous across multiple T3 MCP connections.`,
      availableServers,
    };
  }

  return {
    ok: false,
    message: `No T3 MCP connection matched "${requestedServer}".`,
    availableServers,
  };
}
