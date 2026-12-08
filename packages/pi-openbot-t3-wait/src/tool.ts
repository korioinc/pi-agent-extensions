import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { discoverT3Connections, resolveT3Connection } from "./discovery.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  waitForNextT3Event,
  type T3WaitNextResult,
} from "./wait-engine.ts";

export const t3WaitNextParameters = Type.Object(
  {
    threadId: Type.String({
      minLength: 1,
      description: "Target T3 Code thread ID.",
    }),
    server: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          'Optional T3 MCP server selector (namespace, server name, or description label such as "Mac Studio" or "Mac Mini"). Required when multiple T3 MCP connections are registered.',
      }),
    ),
    timeoutMs: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_WAIT_TIMEOUT_MS,
        description: `Maximum wait time in milliseconds (default ${DEFAULT_WAIT_TIMEOUT_MS}, max ${MAX_WAIT_TIMEOUT_MS}).`,
      }),
    ),
    lastRequestId: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Most recently returned or answered pending requestId so already-handled questions are skipped.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type T3WaitNextInput = Static<typeof t3WaitNextParameters>;

function toToolResponse(result: T3WaitNextResult) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    details: result,
    ...(result.outcome === "error" ? { isError: true } : {}),
  };
}

export function registerT3WaitNextTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "t3_wait_next",
    label: "Wait for next T3 event",
    description:
      "Wait in a single call for the next unseen pending user-input question or run completion on a T3 Code thread using the session's registered MCP tools. Pass `server` when multiple T3 MCP servers are available. After answering a returned question with `respondTool` (`t3_pending_request` action `respond`), call `t3_wait_next` again with `lastRequestId`.",
    promptSnippet: "Wait for the next T3 thread question or run completion",
    exposure: "model-only",
    reachesTools: (input) => {
      const server = typeof input.server === "string" ? input.server.trim() : "";
      return server.startsWith("mcp__") ? [server] : "all";
    },
    parameters: t3WaitNextParameters,
    async execute(
      _toolCallId,
      params: T3WaitNextInput,
      signal: AbortSignal | undefined,
      _onUpdate,
      ctx: ExtensionToolContext,
    ) {
      if (!ctx || typeof ctx.executeTool !== "function") {
        return toToolResponse({
          outcome: "error",
          stage: "runtime_unavailable",
          message: "ExtensionToolContext.executeTool() is unavailable in this Pi runtime.",
          threadId: params.threadId,
          waitedMs: 0,
        });
      }

      const threadId = params.threadId.trim();
      if (threadId.length === 0) {
        return toToolResponse({
          outcome: "error",
          stage: "invalid_input",
          message: "`threadId` must be a non-empty string.",
          threadId,
          waitedMs: 0,
        });
      }

      const registeredMcpServers = typeof pi.getMcpServers === "function" ? pi.getMcpServers() : [];
      const connections = discoverT3Connections(ctx.tools, pi.getAllTools(), registeredMcpServers);
      const resolved = resolveT3Connection(connections, params.server);
      if (!resolved.ok) {
        return toToolResponse({
          outcome: "error",
          stage: "resolve_server",
          message: resolved.message,
          threadId,
          availableServers: resolved.availableServers,
          waitedMs: 0,
        });
      }

      const result = await waitForNextT3Event(
        {
          executeTool: (name, args, callSignal) =>
            ctx.executeTool(name, args, { signal: callSignal }),
        },
        {
          connection: resolved.connection,
          threadId,
          timeoutMs: params.timeoutMs,
          lastRequestId: params.lastRequestId,
          signal,
        },
      );
      return toToolResponse(result);
    },
  });
}
