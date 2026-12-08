import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  discoverT3Connections,
  resolveT3Connection,
  type CallableToolLike,
  type ToolInfoLike,
} from "../src/discovery.ts";
import { type ToolOutcomeLike } from "../src/mcp-payload.ts";
import { waitForNextT3Event } from "../src/wait-engine.ts";

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mcpStructuredOutcome(payload: unknown): ToolOutcomeLike {
  return {
    isError: false,
    result: {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      },
    },
  };
}

const ACTIVE_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;
const TERMINAL_STATUSES = [
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
  "idle",
] as const;

describe("randomized property invariants", () => {
  it("never calls t3_thread_wait, gates list calls, skips lastRequestId, and bounds polls under backoff", async () => {
    for (let trial = 0; trial < 250; trial += 1) {
      const rng = createRng(10_000 + trial);
      const serverName = `openbot_srv${trial}`;
      const namespace = `mcp__${serverName}`;
      const readName = `${namespace}__t3_thread_read`;
      const waitName = `${namespace}__t3_thread_wait`;
      const pendingName = `${namespace}__t3_pending_request`;

      const callable: CallableToolLike[] = [
        { name: readName, label: `${serverName}/t3_thread_read` },
        { name: waitName, label: `${serverName}/t3_thread_wait` },
        { name: pendingName, label: `${serverName}/t3_pending_request` },
      ];
      const allTools: ToolInfoLike[] = callable.map((tool) => ({
        name: tool.name,
        exposure: "deferred",
        namespace: { name: namespace, aliases: [serverName], description: "Mac Studio" },
      }));
      const [connection] = discoverT3Connections(callable, allTools);
      assert.ok(connection);
      assert.equal(connection.readToolName, readName);
      assert.equal(connection.pendingRequestToolName, pendingName);

      const lastRequestId = rng() < 0.65 ? `seen-${Math.floor(rng() * 3)}` : undefined;
      const useDefaultBackoff = rng() < 0.5;
      const timeoutMs = useDefaultBackoff ? 12_000 : 300;

      let clock = 0;
      let lastObservedStatus: string | undefined;
      let lastObservedPendingCount = 0;
      let readCallCount = 0;
      const staleIds = new Set<string>();

      const result = await waitForNextT3Event(
        {
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          ...(useDefaultBackoff ? {} : { pollIntervalMs: 50 }),
          executeTool: async (name, args) => {
            assert.notEqual(name, waitName, "t3_thread_wait must never be called");
            if (name === readName) {
              readCallCount += 1;
              const finishNow = readCallCount >= 4 && rng() < 0.45;
              const status = finishNow
                ? TERMINAL_STATUSES[Math.floor(rng() * TERMINAL_STATUSES.length)]!
                : ACTIVE_STATUSES[Math.floor(rng() * ACTIVE_STATUSES.length)]!;
              const pendingRequestCount =
                status === "waiting" ? (rng() < 0.8 ? 1 : 0) : !finishNow && rng() < 0.25 ? 1 : 0;
              lastObservedStatus = status;
              lastObservedPendingCount = pendingRequestCount;
              return mcpStructuredOutcome({
                thread: {
                  threadId: "thread-prop",
                  status,
                  activeRunId: finishNow ? null : "run-prop",
                  latestRunId: "run-prop",
                  pendingRequestCount,
                },
              });
            }
            if (name === pendingName) {
              const payload = args as { action: string; requestId?: string };
              if (payload.action === "list") {
                assert.ok(
                  lastObservedStatus === "waiting" || lastObservedPendingCount > 0,
                  `list called illegally for status=${lastObservedStatus}, count=${lastObservedPendingCount}`,
                );
                const list: string[] = [];
                if (lastRequestId !== undefined && rng() < 0.7) {
                  list.push(lastRequestId);
                }
                if (rng() < 0.35) {
                  list.push(`stale-${readCallCount}`);
                }
                if (rng() < 0.45) {
                  list.push(`fresh-${readCallCount}`);
                }
                return mcpStructuredOutcome({ requestIds: list });
              }
              if (payload.action === "read" && payload.requestId) {
                assert.notEqual(
                  payload.requestId,
                  lastRequestId,
                  `read called for lastRequestId ${lastRequestId}`,
                );
                assert.equal(
                  staleIds.has(payload.requestId),
                  false,
                  `read retried stale requestId ${payload.requestId} in the same call`,
                );
                if (payload.requestId.startsWith("stale-")) {
                  staleIds.add(payload.requestId);
                  return {
                    isError: true,
                    result: {
                      content: [
                        { type: "text", text: "The user-input request was already answered." },
                      ],
                      isError: true,
                    },
                  };
                }
                return mcpStructuredOutcome({
                  requestId: payload.requestId,
                  questions: [
                    {
                      id: "q1",
                      header: "Math",
                      question: "1 + 1?",
                      options: [{ label: "Two", description: "2", value: "val_2" }],
                    },
                  ],
                });
              }
            }
            throw new Error(`Unexpected call: ${name}`);
          },
        },
        {
          connection,
          threadId: "thread-prop",
          timeoutMs,
          ...(lastRequestId !== undefined ? { lastRequestId } : {}),
        },
      );

      assert.ok(["question", "finished", "timeout"].includes(result.outcome));
      if (useDefaultBackoff) {
        assert.ok(readCallCount <= 9, `unexpectedly high poll count: ${readCallCount}`);
      }
      if (result.outcome === "question") {
        assert.notEqual(result.requestId, lastRequestId);
        assert.equal(result.questions[0]?.options[0]?.value, "val_2");
      }
    }
  });

  it("never guesses among multiple T3 MCP servers when server is omitted or ambiguous", () => {
    const pairs = [
      ["Mac Studio", "Mac Mini"],
      ["Studio Primary", "Studio Secondary"],
      ["openbot_a1111111", "openbot_b2222222"],
    ] as const;

    for (const [leftLabel, rightLabel] of pairs) {
      const callable: CallableToolLike[] = [
        { name: "mcp__srv_left__t3_thread_read", label: "srv_left/t3_thread_read" },
        { name: "mcp__srv_left__t3_pending_request", label: "srv_left/t3_pending_request" },
        { name: "mcp__srv_right__t3_thread_read", label: "srv_right/t3_thread_read" },
        { name: "mcp__srv_right__t3_pending_request", label: "srv_right/t3_pending_request" },
      ];
      const allTools: ToolInfoLike[] = [
        {
          name: "mcp__srv_left__t3_thread_read",
          exposure: "deferred",
          namespace: { name: "mcp__srv_left", aliases: ["srv_left"], description: leftLabel },
        },
        {
          name: "mcp__srv_left__t3_pending_request",
          exposure: "deferred",
          namespace: { name: "mcp__srv_left", aliases: ["srv_left"], description: leftLabel },
        },
        {
          name: "mcp__srv_right__t3_thread_read",
          exposure: "deferred",
          namespace: { name: "mcp__srv_right", aliases: ["srv_right"], description: rightLabel },
        },
        {
          name: "mcp__srv_right__t3_pending_request",
          exposure: "deferred",
          namespace: { name: "mcp__srv_right", aliases: ["srv_right"], description: rightLabel },
        },
      ];
      const connections = discoverT3Connections(callable, allTools);
      assert.equal(connections.length, 2);
      assert.equal(resolveT3Connection(connections).ok, false);
      assert.equal(resolveT3Connection(connections, leftLabel).ok, true);
      assert.equal(resolveT3Connection(connections, rightLabel).ok, true);
    }
  });
});
