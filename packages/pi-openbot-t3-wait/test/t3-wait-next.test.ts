import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import openbotT3WaitExtension from "../index.ts";
import {
  discoverT3Connections,
  identifyT3ToolKind,
  isOpenBotPiHost,
  resolveT3Connection,
  type CallableToolLike,
  type ToolInfoLike,
} from "../src/discovery.ts";
import { type ToolOutcomeLike } from "../src/mcp-payload.ts";
import { DEFAULT_WAIT_TIMEOUT_MS, waitForNextT3Event } from "../src/wait-engine.ts";

function mcpStructuredOutcome(payload: unknown, isError = false): ToolOutcomeLike {
  return {
    isError,
    result: {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        ...(isError ? { isError: true } : {}),
      },
      ...(isError ? { isError: true } : {}),
    },
  };
}

function mcpTextOnlyOutcome(text: string, isError = false): ToolOutcomeLike {
  return {
    isError,
    result: {
      content: [{ type: "text", text }],
      structuredContent: {
        content: [{ type: "text", text }],
        ...(isError ? { isError: true } : {}),
      },
      ...(isError ? { isError: true } : {}),
    },
  };
}

function makeFakeT3Connection(options?: {
  serverName?: string;
  label?: string;
  includeNamespaceDescription?: boolean;
}) {
  const serverName = options?.serverName ?? "openbot_studio01";
  const namespace = `mcp__${serverName.replace(/-/gu, "_")}`;
  const readName = `${namespace}__t3_thread_read`;
  const waitName = `${namespace}__t3_thread_wait`;
  const pendingName = `${namespace}__t3_pending_request`;

  const callableTools: CallableToolLike[] = [
    { name: readName, label: `${serverName}/t3_thread_read` },
    { name: waitName, label: `${serverName}/t3_thread_wait` },
    { name: pendingName, label: `${serverName}/t3_pending_request` },
  ];

  const includeDescription = options?.includeNamespaceDescription !== false;
  const allTools: ToolInfoLike[] = callableTools.map((tool) => ({
    name: tool.name,
    exposure: "deferred",
    namespace: {
      name: namespace,
      aliases: [serverName],
      ...(includeDescription && options?.label ? { description: options.label } : {}),
    },
  }));

  const [connection] = discoverT3Connections(callableTools, allTools);
  assert.ok(connection);
  return { connection, callableTools, allTools, readName, waitName, pendingName };
}

describe("discovery and server resolution", () => {
  it("detects OpenBot Pi host markers and rejects T3 Code or standalone CLI hosts", () => {
    const symbol = Symbol.for("openbot.pi.mcpServers");
    assert.equal(isOpenBotPiHost({}, {}), false);
    assert.equal(isOpenBotPiHost({ OPENBOT_PI_MCP_SERVERS: "   " }, {}), false);
    assert.equal(isOpenBotPiHost({ OPENBOT_PI_MCP_SERVERS: "[]" }, {}), true);
    assert.equal(isOpenBotPiHost({}, { [symbol]: [] }), true);
    assert.equal(isOpenBotPiHost({}, { [symbol]: "not-an-array" }), false);

    for (const key of [
      "T3_PI_MCP_EXTENSION_PATH",
      "T3_MCP_URL",
      "T3_MCP_BEARER_TOKEN",
      "T3_PI_RUNTIME_MODE",
    ]) {
      assert.equal(
        isOpenBotPiHost({ [key]: "active", OPENBOT_PI_MCP_SERVERS: "[]" }, { [symbol]: [] }),
        false,
        key,
      );
    }
  });

  it("excludes T3 Code built-in bridge tools while preserving OpenBot T3 servers", () => {
    assert.equal(
      identifyT3ToolKind({ name: "mcp__t3-code__t3_thread_read", label: "t3_thread_read" }),
      undefined,
    );
    assert.equal(
      identifyT3ToolKind({
        name: "mcp__t3-code__t3_pending_request",
        label: "t3-code/t3_pending_request",
      }),
      undefined,
    );
    assert.equal(identifyT3ToolKind({ name: "mcp__t3_code__t3_thread_read" }), undefined);
    assert.equal(
      identifyT3ToolKind({
        name: "mcp__t3_code__t3_pending_request",
        label: "t3_code/t3_pending_request",
      }),
      undefined,
    );

    const studio = makeFakeT3Connection({ serverName: "openbot_studio01", label: "Mac Studio" });
    const bridgeCallable: CallableToolLike[] = [
      { name: "mcp__t3-code__t3_thread_read", label: "t3_thread_read" },
      { name: "mcp__t3-code__t3_pending_request", label: "t3_pending_request" },
      { name: "mcp__t3_code__t3_thread_read", label: "t3_thread_read" },
      { name: "mcp__t3_code__t3_pending_request", label: "t3_pending_request" },
    ];
    const bridgeAllTools: ToolInfoLike[] = bridgeCallable.map((tool) => ({
      name: tool.name,
      exposure: "deferred",
      namespace: { name: "mcp__t3_code", aliases: ["t3-code"] },
    }));

    const connections = discoverT3Connections(
      [...bridgeCallable, ...studio.callableTools],
      [...bridgeAllTools, ...studio.allTools],
    );
    assert.equal(connections.length, 1);
    assert.equal(connections[0]?.serverName, "openbot_studio01");
    assert.equal(connections[0]?.label, "Mac Studio");
  });

  it("recovers T3 tool kinds from hash-truncated tool names via label", () => {
    const longServer = "very_long_openbot_t3_server_identifier_exceeding_max_name_len";
    const callable: CallableToolLike[] = [
      {
        name: "mcp__very_long_openbot_t3_server_identifier_exceeding_m_1234abcd",
        label: `${longServer}/t3_thread_read`,
      },
      {
        name: "mcp__very_long_openbot_t3_server_identifier_exceeding_m_5678ef01",
        label: `${longServer}/t3_pending_request`,
      },
    ];
    const allTools: ToolInfoLike[] = callable.map((tool) => ({
      name: tool.name,
      exposure: "deferred",
      namespace: {
        name: `mcp__${longServer}`,
        aliases: [longServer],
        description: "Mac Studio",
      },
    }));

    const connections = discoverT3Connections(callable, allTools);
    assert.equal(connections.length, 1);
    assert.equal(connections[0]?.readToolName, callable[0]?.name);
    assert.equal(connections[0]?.pendingRequestToolName, callable[1]?.name);
    assert.equal(connections[0]?.label, "Mac Studio");
  });

  it("excludes hidden tools and falls back to registeredMcpServers labels", () => {
    const studio = makeFakeT3Connection({
      serverName: "openbot_studio01",
      label: "Mac Studio",
      includeNamespaceDescription: false,
    });
    const connections = discoverT3Connections(studio.callableTools, studio.allTools, [
      { name: "openbot_studio01", config: { description: "Studio From Registry" } },
    ]);
    assert.equal(connections.length, 1);
    assert.equal(connections[0]?.label, "Studio From Registry");
    assert.equal(connections[0]?.readToolName, studio.readName);
    assert.equal(connections[0]?.pendingRequestToolName, studio.pendingName);

    const hiddenPending = discoverT3Connections(
      studio.callableTools,
      studio.allTools.map((info) =>
        info.name === studio.pendingName ? { ...info, exposure: "hidden" } : info,
      ),
    );
    assert.equal(hiddenPending.length, 1);
    assert.equal(hiddenPending[0]?.readToolName, studio.readName);
    assert.equal(hiddenPending[0]?.pendingRequestToolName, undefined);

    const allHidden = discoverT3Connections(
      studio.callableTools,
      studio.allTools.map((info) => ({ ...info, exposure: "hidden" })),
    );
    assert.deepEqual(allHidden, []);
  });

  it("refuses to guess when both Studio and Mini connections exist", () => {
    const studio = makeFakeT3Connection({ serverName: "openbot_studio01", label: "Mac Studio" });
    const mini = makeFakeT3Connection({ serverName: "openbot_mini0002", label: "Mac Mini" });
    const connections = discoverT3Connections(
      [...studio.callableTools, ...mini.callableTools],
      [...studio.allTools, ...mini.allTools],
    );

    const omitted = resolveT3Connection(connections);
    assert.equal(omitted.ok, false);
    if (!omitted.ok) {
      assert.equal(omitted.availableServers.length, 2);
      assert.match(omitted.message, /Multiple T3 MCP connections/u);
    }

    const pickedStudio = resolveT3Connection(connections, "Mac Studio");
    assert.equal(pickedStudio.ok, true);
    if (pickedStudio.ok) {
      assert.equal(pickedStudio.connection.label, "Mac Studio");
    }

    const pickedMini = resolveT3Connection(connections, "mini");
    assert.equal(pickedMini.ok, true);
    if (pickedMini.ok) {
      assert.equal(pickedMini.connection.label, "Mac Mini");
    }

    const ambiguous = resolveT3Connection(connections, "Mac");
    assert.equal(ambiguous.ok, false);

    const unknown = resolveT3Connection(connections, "Linux");
    assert.equal(unknown.ok, false);
  });
});

describe("waitForNextT3Event", () => {
  it("polls t3_thread_read with minimal item chars, gates list calls, and preserves raw option.value", async () => {
    const { connection, readName, waitName, pendingName } = makeFakeT3Connection();
    const calls: Array<{ name: string; args: unknown }> = [];
    let clock = 1_000;
    let pollStep = 0;

    const result = await waitForNextT3Event(
      {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        pollIntervalMs: 100,
        executeTool: async (name, args) => {
          calls.push({ name, args });
          assert.notEqual(name, waitName);
          if (name === readName) {
            pollStep += 1;
            if (pollStep === 1) {
              return mcpStructuredOutcome({
                thread: {
                  threadId: "thread-1",
                  status: "running",
                  activeRunId: "run-1",
                  pendingRequestCount: 0,
                },
              });
            }
            return mcpStructuredOutcome({
              thread: {
                threadId: "thread-1",
                status: "waiting",
                activeRunId: "run-1",
                pendingRequestCount: 1,
              },
            });
          }
          if (name === pendingName) {
            const payload = args as { action: string; requestId?: string };
            if (payload.action === "list") {
              return mcpStructuredOutcome({ requestIds: ["req-1"] });
            }
            if (payload.action === "read" && payload.requestId === "req-1") {
              return mcpStructuredOutcome({
                requestId: "req-1",
                questions: [
                  {
                    id: "q-1",
                    header: "Math",
                    question: "What is 46 + 37?",
                    options: [
                      { label: "Option A: 83", description: "Correct sum", value: "opt_a_83" },
                      { label: "Empty value", description: "Blank raw value", value: "" },
                      { label: "Label only", description: "No explicit value" },
                    ],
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
        threadId: "thread-1",
        timeoutMs: 5_000,
      },
    );

    assert.equal(result.outcome, "question");
    if (result.outcome === "question") {
      assert.equal(result.threadId, "thread-1");
      assert.equal(result.requestId, "req-1");
      assert.equal(result.runId, "run-1");
      assert.equal(result.respondTool, pendingName);
      assert.equal(result.questions.length, 1);
      assert.equal(result.questions[0]?.id, "q-1");
      assert.equal(result.questions[0]?.question, "What is 46 + 37?");
      assert.deepEqual(result.questions[0]?.options, [
        { label: "Option A: 83", description: "Correct sum", value: "opt_a_83" },
        { label: "Empty value", description: "Blank raw value", value: "" },
        { label: "Label only", description: "No explicit value" },
      ]);
    }

    assert.deepEqual(calls[0], {
      name: readName,
      args: {
        threadId: "thread-1",
        limit: 1,
        runLimit: 1,
        maxCharsPerItem: 1,
      },
    });
    assert.deepEqual(
      calls.map((call) => ({
        name: call.name,
        action: (call.args as { action?: string }).action,
      })),
      [
        { name: readName, action: undefined },
        { name: readName, action: undefined },
        { name: pendingName, action: "list" },
        { name: pendingName, action: "read" },
      ],
    );
  });

  it("calls t3_pending_request(list) when status is running but pendingRequestCount > 0", async () => {
    const { connection, readName, pendingName } = makeFakeT3Connection();
    const listCalls: number[] = [];

    const result = await waitForNextT3Event(
      {
        executeTool: async (name, args) => {
          if (name === readName) {
            return mcpStructuredOutcome({
              thread: {
                threadId: "thread-2",
                status: "running",
                activeRunId: "run-2",
                pendingRequestCount: 1,
              },
            });
          }
          if (name === pendingName) {
            const payload = args as { action: string; requestId?: string };
            if (payload.action === "list") {
              listCalls.push(1);
              return mcpStructuredOutcome({ requestIds: ["req-async"] });
            }
            if (payload.action === "read") {
              return mcpTextOnlyOutcome(
                JSON.stringify({
                  requestId: "req-async",
                  questions: [
                    {
                      id: "q-async",
                      header: "Choice",
                      question: "Pick one",
                      options: [{ label: "Alpha", description: "First", value: "alpha" }],
                    },
                  ],
                }),
              );
            }
          }
          throw new Error(`Unexpected call: ${name}`);
        },
      },
      { connection, threadId: "thread-2", timeoutMs: 2_000 },
    );

    assert.equal(listCalls.length, 1);
    assert.equal(result.outcome, "question");
    if (result.outcome === "question") {
      assert.equal(result.requestId, "req-async");
      assert.equal(result.questions[0]?.options[0]?.value, "alpha");
    }
  });

  it("returns finished across all terminal statuses without calling list", async () => {
    const { connection, readName, pendingName } = makeFakeT3Connection();
    for (const status of [
      "completed",
      "failed",
      "interrupted",
      "cancelled",
      "rolled_back",
      "idle",
    ]) {
      let listCalled = false;
      const result = await waitForNextT3Event(
        {
          executeTool: async (name) => {
            if (name === pendingName) listCalled = true;
            if (name === readName) {
              return mcpStructuredOutcome({
                thread: {
                  threadId: "thread-term",
                  status,
                  latestRunId: status === "idle" ? null : "run-term",
                  activeRunId: null,
                  pendingRequestCount: 0,
                  link: "https://app.t3.codes/threads/thread-term",
                },
              });
            }
            throw new Error(`Unexpected call: ${name}`);
          },
        },
        { connection, threadId: "thread-term", timeoutMs: 2_000 },
      );

      assert.equal(listCalled, false);
      assert.equal(result.outcome, "finished");
      if (result.outcome === "finished") {
        assert.equal(result.status, status);
        assert.equal(result.link, "https://app.t3.codes/threads/thread-term");
      }
    }
  });

  it("deduplicates statelessly using only lastRequestId so unanswered questions remain recoverable", async () => {
    const { connection, readName, pendingName } = makeFakeT3Connection();
    const readIds: string[] = [];

    const executeTool = async (name: string, args: unknown): Promise<ToolOutcomeLike> => {
      if (name === readName) {
        return mcpStructuredOutcome({
          thread: {
            threadId: "thread-dedup",
            status: "waiting",
            activeRunId: "run-d",
            latestRunId: "run-d",
            pendingRequestCount: 2,
          },
        });
      }
      if (name === pendingName) {
        const payload = args as { action: string; requestId?: string };
        if (payload.action === "list") {
          return mcpStructuredOutcome({
            requestIds: ["req-1", "req-2"],
          });
        }
        if (payload.action === "read" && payload.requestId) {
          readIds.push(payload.requestId);
          return mcpStructuredOutcome({
            requestId: payload.requestId,
            questions: [
              {
                id: `q-${payload.requestId}`,
                header: "Question",
                question: `Question for ${payload.requestId}`,
                options: [{ label: "Yes", description: "Yes", value: "yes" }],
              },
            ],
          });
        }
      }
      throw new Error(`Unexpected call: ${name}`);
    };

    const first = await waitForNextT3Event(
      { executeTool },
      { connection, threadId: "thread-dedup", timeoutMs: 2_000 },
    );
    assert.equal(first.outcome, "question");
    if (first.outcome === "question") assert.equal(first.requestId, "req-1");

    const recovered = await waitForNextT3Event(
      { executeTool },
      { connection, threadId: "thread-dedup", timeoutMs: 2_000 },
    );
    assert.equal(recovered.outcome, "question");
    if (recovered.outcome === "question") assert.equal(recovered.requestId, "req-1");

    const next = await waitForNextT3Event(
      { executeTool },
      { connection, threadId: "thread-dedup", timeoutMs: 2_000, lastRequestId: "req-1" },
    );
    assert.equal(next.outcome, "question");
    if (next.outcome === "question") assert.equal(next.requestId, "req-2");

    assert.deepEqual(readIds, ["req-1", "req-1", "req-2"]);
  });

  it("applies bounded poll backoff that resets on state change", async () => {
    const { connection, readName, pendingName } = makeFakeT3Connection();
    let clock = 0;
    let poll = 0;
    const sleepDurations: number[] = [];

    const result = await waitForNextT3Event(
      {
        now: () => clock,
        sleep: async (ms) => {
          sleepDurations.push(ms);
          clock += ms;
        },
        executeTool: async (name, args) => {
          if (name === readName) {
            poll += 1;
            if (poll <= 4) {
              return mcpStructuredOutcome({
                thread: {
                  threadId: "thread-backoff",
                  status: "running",
                  activeRunId: "run-b",
                  pendingRequestCount: 0,
                },
              });
            }
            if (poll === 5) {
              return mcpStructuredOutcome({
                thread: {
                  threadId: "thread-backoff",
                  status: "waiting",
                  activeRunId: "run-b",
                  pendingRequestCount: 1,
                },
              });
            }
            return mcpStructuredOutcome({
              thread: {
                threadId: "thread-backoff",
                status: "completed",
                activeRunId: null,
                latestRunId: "run-b",
                pendingRequestCount: 0,
              },
            });
          }
          if (name === pendingName && (args as { action: string }).action === "list") {
            return mcpStructuredOutcome({ requestIds: [] });
          }
          throw new Error(`Unexpected call: ${name}`);
        },
      },
      { connection, threadId: "thread-backoff", timeoutMs: 30_000 },
    );

    assert.equal(result.outcome, "finished");
    assert.deepEqual(sleepDurations, [1_500, 3_000, 5_000, 5_000, 1_500]);
  });

  it("throttles repeated list calls during unchanged approval wait and resumes immediately on state change", async () => {
    const { connection, readName, pendingName } = makeFakeT3Connection();
    let clock = 0;
    let readPoll = 0;
    const listOnPoll: number[] = [];

    const steadyResult = await waitForNextT3Event(
      {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        pollIntervalMs: 100,
        executeTool: async (name, args) => {
          if (name === readName) {
            readPoll += 1;
            return mcpStructuredOutcome({
              thread: {
                threadId: "thread-approval",
                status: readPoll === 6 ? "completed" : "waiting",
                activeRunId: readPoll === 6 ? null : "run-a",
                latestRunId: "run-a",
                pendingRequestCount: readPoll === 6 ? 0 : 1,
              },
            });
          }
          if (name === pendingName && (args as { action: string }).action === "list") {
            listOnPoll.push(readPoll);
            return mcpStructuredOutcome({ requestIds: [] });
          }
          throw new Error(`Unexpected call: ${name}`);
        },
      },
      { connection, threadId: "thread-approval", timeoutMs: 2_000 },
    );

    assert.equal(steadyResult.outcome, "finished");
    assert.deepEqual(listOnPoll, [1, 5]);

    clock = 0;
    readPoll = 0;
    const changeListOnPoll: number[] = [];
    const changeResult = await waitForNextT3Event(
      {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        pollIntervalMs: 100,
        executeTool: async (name, args) => {
          if (name === readName) {
            readPoll += 1;
            return mcpStructuredOutcome({
              thread: {
                threadId: "thread-approval-change",
                status: "waiting",
                activeRunId: "run-ac",
                pendingRequestCount: readPoll >= 3 ? 2 : 1,
              },
            });
          }
          if (name === pendingName) {
            const payload = args as { action: string; requestId?: string };
            if (payload.action === "list") {
              changeListOnPoll.push(readPoll);
              return mcpStructuredOutcome({
                requestIds: readPoll >= 3 ? ["req-new"] : [],
              });
            }
            if (payload.action === "read" && payload.requestId === "req-new") {
              return mcpStructuredOutcome({
                requestId: "req-new",
                questions: [
                  {
                    id: "q-new",
                    header: "New",
                    question: "Proceed?",
                    options: [{ label: "Yes", value: "yes" }],
                  },
                ],
              });
            }
          }
          throw new Error(`Unexpected call: ${name}`);
        },
      },
      { connection, threadId: "thread-approval-change", timeoutMs: 2_000 },
    );

    assert.equal(changeResult.outcome, "question");
    assert.deepEqual(changeListOnPoll, [1, 3]);
  });

  it("times out cleanly without busy-spinning when waiting has no unseen user-input requests", async () => {
    const { connection, readName, pendingName } = makeFakeT3Connection();
    let clock = 0;
    let sleepCount = 0;

    const result = await waitForNextT3Event(
      {
        now: () => clock,
        sleep: async (ms) => {
          sleepCount += 1;
          clock += ms;
        },
        pollIntervalMs: 100,
        executeTool: async (name, args) => {
          if (name === readName) {
            return mcpStructuredOutcome({
              thread: {
                threadId: "thread-timeout",
                status: "waiting",
                activeRunId: "run-t",
                pendingRequestCount: 1,
              },
            });
          }
          if (name === pendingName && (args as { action: string }).action === "list") {
            return mcpStructuredOutcome({ requestIds: [] });
          }
          throw new Error(`Unexpected call: ${name}`);
        },
      },
      { connection, threadId: "thread-timeout", timeoutMs: 250 },
    );

    assert.equal(result.outcome, "timeout");
    assert.equal(sleepCount, 3);
    if (result.outcome === "timeout") {
      assert.equal(result.status, "waiting");
      assert.equal(result.runId, "run-t");
      assert.equal(result.pendingRequestCount, 1);
    }
  });

  it("checks abort and deadline before calling list or reading additional requests", async () => {
    const { connection, readName, pendingName } = makeFakeT3Connection();

    const abortController = new AbortController();
    const abortedCalls: string[] = [];
    const abortedBeforeList = await waitForNextT3Event(
      {
        executeTool: async (name) => {
          abortedCalls.push(name);
          assert.equal(name, readName);
          abortController.abort();
          return mcpStructuredOutcome({
            thread: {
              threadId: "thread-guard-abort",
              status: "waiting",
              activeRunId: "run-ga",
              pendingRequestCount: 1,
            },
          });
        },
      },
      { connection, threadId: "thread-guard-abort", signal: abortController.signal },
    );
    assert.equal(abortedBeforeList.outcome, "cancelled");
    assert.deepEqual(abortedCalls, [readName]);

    let clock = 0;
    const deadlineCalls: string[] = [];
    const deadlineBeforeList = await waitForNextT3Event(
      {
        now: () => clock,
        executeTool: async (name) => {
          deadlineCalls.push(name);
          assert.equal(name, readName);
          clock = 500;
          return mcpStructuredOutcome({
            thread: {
              threadId: "thread-guard-deadline",
              status: "waiting",
              activeRunId: "run-gd",
              pendingRequestCount: 1,
            },
          });
        },
      },
      { connection, threadId: "thread-guard-deadline", timeoutMs: 500 },
    );
    assert.equal(deadlineBeforeList.outcome, "timeout");
    assert.deepEqual(deadlineCalls, [readName]);

    let multiClock = 0;
    const readAttemptIds: string[] = [];
    const deadlineBetweenReads = await waitForNextT3Event(
      {
        now: () => multiClock,
        executeTool: async (name, args) => {
          if (name === readName) {
            return mcpStructuredOutcome({
              thread: {
                threadId: "thread-guard-reads",
                status: "waiting",
                activeRunId: "run-gr",
                pendingRequestCount: 2,
              },
            });
          }
          if (name === pendingName) {
            const payload = args as { action: string; requestId?: string };
            if (payload.action === "list") {
              return mcpStructuredOutcome({ requestIds: ["req-stale", "req-second"] });
            }
            if (payload.action === "read" && payload.requestId) {
              readAttemptIds.push(payload.requestId);
              multiClock = 500;
              return mcpTextOnlyOutcome("The user-input request was already answered.", true);
            }
          }
          throw new Error(`Unexpected call: ${name}`);
        },
      },
      { connection, threadId: "thread-guard-reads", timeoutMs: 500 },
    );
    assert.equal(deadlineBetweenReads.outcome, "timeout");
    assert.deepEqual(readAttemptIds, ["req-stale"]);
  });

  it("returns cancelled immediately on pre-aborted signal or mid-wait abort", async () => {
    const { connection, readName } = makeFakeT3Connection();
    const preAborted = new AbortController();
    preAborted.abort();
    let called = false;

    const immediate = await waitForNextT3Event(
      {
        executeTool: async () => {
          called = true;
          throw new Error("Should not execute");
        },
      },
      { connection, threadId: "thread-cancel", signal: preAborted.signal },
    );
    assert.equal(called, false);
    assert.equal(immediate.outcome, "cancelled");

    const midWaitController = new AbortController();
    const duringSleep = await waitForNextT3Event(
      {
        pollIntervalMs: 5_000,
        executeTool: async (name) => {
          assert.equal(name, readName);
          return mcpStructuredOutcome({
            thread: {
              threadId: "thread-cancel",
              status: "running",
              activeRunId: "run-c",
              pendingRequestCount: 0,
            },
          });
        },
        sleep: async () => {
          midWaitController.abort();
        },
      },
      {
        connection,
        threadId: "thread-cancel",
        timeoutMs: 10_000,
        signal: midWaitController.signal,
      },
    );
    assert.equal(duringSleep.outcome, "cancelled");
    if (duringSleep.outcome === "cancelled") {
      assert.equal(duringSleep.status, "running");
      assert.equal(duringSleep.runId, "run-c");
    }

    const inFlightController = new AbortController();
    const duringCall = await waitForNextT3Event(
      {
        executeTool: async (_name, _args, signal) => {
          inFlightController.abort();
          if (signal.aborted) {
            return mcpTextOnlyOutcome("Operation aborted", true);
          }
          throw new Error("Expected abort");
        },
      },
      {
        connection,
        threadId: "thread-cancel",
        timeoutMs: 10_000,
        signal: inFlightController.signal,
      },
    );
    assert.equal(duringCall.outcome, "cancelled");
  });

  it("wakes defaultSleep on real abort signal and aborts in-flight calls via real deadlineTimer", async () => {
    const { connection, readName } = makeFakeT3Connection();
    const abortController = new AbortController();
    const abortTimer = setTimeout(() => abortController.abort(), 25);

    let abortedResult;
    try {
      abortedResult = await waitForNextT3Event(
        {
          pollIntervalMs: 5_000,
          executeTool: async (name) => {
            assert.equal(name, readName);
            return mcpStructuredOutcome({
              thread: {
                threadId: "thread-real-sleep",
                status: "running",
                activeRunId: "run-rs",
                pendingRequestCount: 0,
              },
            });
          },
        },
        {
          connection,
          threadId: "thread-real-sleep",
          timeoutMs: 30_000,
          signal: abortController.signal,
        },
      );
    } finally {
      clearTimeout(abortTimer);
    }

    assert.equal(abortedResult.outcome, "cancelled");
    assert.ok(abortedResult.waitedMs < 1_500);

    const timedOutResult = await waitForNextT3Event(
      {
        executeTool: async (_name, _args, signal) =>
          await new Promise<ToolOutcomeLike>((resolve) => {
            if (signal.aborted) {
              resolve(mcpTextOnlyOutcome("Operation aborted", true));
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                resolve(mcpTextOnlyOutcome("Operation aborted", true));
              },
              { once: true },
            );
          }),
      },
      { connection, threadId: "thread-real-deadline", timeoutMs: 30 },
    );

    assert.equal(timedOutResult.outcome, "timeout");
  });

  it("continues polling when a listed request becomes stale before read, and reports real errors", async () => {
    const { connection, readName, pendingName } = makeFakeT3Connection();
    let step = 0;

    const recovered = await waitForNextT3Event(
      {
        pollIntervalMs: 10,
        sleep: async () => {},
        executeTool: async (name, args) => {
          if (name === readName) {
            step += 1;
            return mcpStructuredOutcome({
              thread: {
                threadId: "thread-stale",
                status: step === 1 ? "waiting" : "completed",
                activeRunId: step === 1 ? "run-s" : null,
                latestRunId: "run-s",
                pendingRequestCount: step === 1 ? 1 : 0,
              },
            });
          }
          if (name === pendingName) {
            const payload = args as { action: string };
            if (payload.action === "list") {
              return mcpStructuredOutcome({ requestIds: ["req-stale"] });
            }
            return mcpTextOnlyOutcome("The user-input request was already answered.", true);
          }
          throw new Error(`Unexpected call: ${name}`);
        },
      },
      { connection, threadId: "thread-stale", timeoutMs: 5_000 },
    );

    assert.equal(recovered.outcome, "finished");

    const errored = await waitForNextT3Event(
      {
        executeTool: async () => mcpTextOnlyOutcome("Thread not found", true),
      },
      { connection, threadId: "thread-missing", timeoutMs: 5_000 },
    );
    assert.equal(errored.outcome, "error");
    if (errored.outcome === "error") {
      assert.equal(errored.stage, "tool_call");
      assert.equal(errored.message, "Thread not found");
    }

    const badJson = await waitForNextT3Event(
      {
        executeTool: async () => mcpTextOnlyOutcome("not-json"),
      },
      { connection, threadId: "thread-bad-json", timeoutMs: 5_000 },
    );
    assert.equal(badJson.outcome, "error");
    if (badJson.outcome === "error") {
      assert.equal(badJson.stage, "parse_response");
    }
  });

  it("maps OrchestratorMcpFailure across wrapped, direct, and text payloads without isError", async () => {
    const { connection } = makeFakeT3Connection();

    const wrapped = await waitForNextT3Event(
      {
        executeTool: async () =>
          mcpStructuredOutcome({ _tag: "OrchestratorMcpFailure", message: "Wrapped failure" }),
      },
      { connection, threadId: "thread-fail-wrapped", timeoutMs: 2_000 },
    );
    assert.equal(wrapped.outcome, "error");
    if (wrapped.outcome === "error") {
      assert.equal(wrapped.stage, "tool_call");
      assert.equal(wrapped.message, "Wrapped failure");
    }

    const direct = await waitForNextT3Event(
      {
        executeTool: async () => ({
          isError: false,
          result: {
            structuredContent: {
              _tag: "OrchestratorMcpFailure",
              error: { message: "Direct failure" },
            },
          },
        }),
      },
      { connection, threadId: "thread-fail-direct", timeoutMs: 2_000 },
    );
    assert.equal(direct.outcome, "error");
    if (direct.outcome === "error") {
      assert.equal(direct.stage, "tool_call");
      assert.equal(direct.message, "Direct failure");
    }

    const textFailure = await waitForNextT3Event(
      {
        executeTool: async () => ({
          isError: false,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ _tag: "OrchestratorMcpFailure", error: "Text failure" }),
              },
            ],
          },
        }),
      },
      { connection, threadId: "thread-fail-text", timeoutMs: 2_000 },
    );
    assert.equal(textFailure.outcome, "error");
    if (textFailure.outcome === "error") {
      assert.equal(textFailure.stage, "tool_call");
      assert.equal(textFailure.message, "Text failure");
    }

    const directSuccess = await waitForNextT3Event(
      {
        executeTool: async () => ({
          isError: false,
          result: {
            structuredContent: {
              thread: {
                threadId: "thread-direct-ok",
                status: "completed",
                pendingRequestCount: 0,
              },
            },
          },
        }),
      },
      { connection, threadId: "thread-direct-ok", timeoutMs: 2_000 },
    );
    assert.equal(directSuccess.outcome, "finished");
  });

  it("validates threadId, missing T3 tools, and non-finite timeoutMs cleanly", async () => {
    const { connection, readName } = makeFakeT3Connection();

    const blankThread = await waitForNextT3Event(
      {
        executeTool: async () => {
          throw new Error("Should not execute");
        },
      },
      { connection, threadId: "   " },
    );
    assert.equal(blankThread.outcome, "error");
    if (blankThread.outcome === "error") {
      assert.equal(blankThread.stage, "invalid_input");
    }

    const missingRead = await waitForNextT3Event(
      {
        executeTool: async () => {
          throw new Error("Should not execute");
        },
      },
      {
        connection: { ...connection, readToolName: undefined },
        threadId: "thread-1",
      },
    );
    assert.equal(missingRead.outcome, "error");
    if (missingRead.outcome === "error") {
      assert.equal(missingRead.stage, "resolve_server");
      assert.match(missingRead.message, /t3_thread_read/u);
    }

    const missingPending = await waitForNextT3Event(
      {
        executeTool: async () => {
          throw new Error("Should not execute");
        },
      },
      {
        connection: { ...connection, pendingRequestToolName: undefined },
        threadId: "thread-1",
      },
    );
    assert.equal(missingPending.outcome, "error");
    if (missingPending.outcome === "error") {
      assert.equal(missingPending.stage, "resolve_server");
      assert.match(missingPending.message, /t3_pending_request/u);
    }

    let clock = 0;
    const nanTimeoutResult = await waitForNextT3Event(
      {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        pollIntervalMs: 10_000,
        executeTool: async (name) => {
          assert.equal(name, readName);
          return mcpStructuredOutcome({
            thread: {
              threadId: "thread-nan",
              status: "running",
              activeRunId: "run-nan",
              pendingRequestCount: 0,
            },
          });
        },
      },
      { connection, threadId: "thread-nan", timeoutMs: Number.NaN },
    );
    assert.equal(nanTimeoutResult.outcome, "timeout");
    assert.equal(nanTimeoutResult.waitedMs, DEFAULT_WAIT_TIMEOUT_MS);
  });
});

describe("registered tool integration via ExtensionAPI and ExtensionToolContext", () => {
  it("validates runtime, whitespace threadId, server ambiguity, and registry labels", async (t) => {
    const openbotSymbol = Symbol.for("openbot.pi.mcpServers");
    const globalRecord = globalThis as Record<PropertyKey, unknown>;
    const hadSymbol = Object.hasOwn(globalRecord, openbotSymbol);
    const originalSymbolValue = globalRecord[openbotSymbol];
    const managedKeys = [
      "T3_PI_MCP_EXTENSION_PATH",
      "T3_MCP_URL",
      "T3_MCP_BEARER_TOKEN",
      "T3_PI_RUNTIME_MODE",
      "OPENBOT_PI_MCP_SERVERS",
    ] as const;
    const originalEnv = new Map<string, string | undefined>();
    for (const key of managedKeys) {
      originalEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    delete globalRecord[openbotSymbol];
    t.after(() => {
      for (const key of managedKeys) {
        const value = originalEnv.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (hadSymbol) globalRecord[openbotSymbol] = originalSymbolValue;
      else delete globalRecord[openbotSymbol];
    });

    const registeredTools: ToolDefinition[] = [];
    const studio = makeFakeT3Connection({
      serverName: "openbot_studio01",
      label: "Mac Studio",
      includeNamespaceDescription: false,
    });
    const mini = makeFakeT3Connection({
      serverName: "openbot_mini0002",
      label: "Mac Mini",
      includeNamespaceDescription: false,
    });

    const fakePi = {
      registerTool(def: ToolDefinition) {
        registeredTools.push(def);
      },
      getAllTools() {
        return [...studio.allTools, ...mini.allTools];
      },
      getMcpServers() {
        return [
          { name: "openbot_studio01", config: { description: "Mac Studio" } },
          { name: "openbot_mini0002", config: { description: "Mac Mini" } },
        ];
      },
    } as unknown as ExtensionAPI;

    openbotT3WaitExtension(fakePi);
    assert.equal(registeredTools.length, 0);

    globalRecord[openbotSymbol] = [];
    openbotT3WaitExtension(fakePi);
    assert.equal(registeredTools.length, 1);
    const registeredTool = registeredTools[0];
    assert.ok(registeredTool);

    const noExecuteTool = await registeredTool.execute(
      "call-1",
      { threadId: "thread-1" },
      undefined,
      undefined,
      {} as unknown as ExtensionToolContext,
    );
    assert.equal(noExecuteTool.isError, true);
    assert.match(
      (noExecuteTool.content[0] as { text: string }).text,
      /ExtensionToolContext\.executeTool/u,
    );

    const blankThreadCtx = {
      tools: [...studio.callableTools, ...mini.callableTools],
      executeTool: async () => {
        throw new Error("Should not call when threadId is blank");
      },
    } as unknown as ExtensionToolContext;

    const blankThreadResult = await registeredTool.execute(
      "call-2",
      { threadId: "   " },
      undefined,
      undefined,
      blankThreadCtx,
    );
    assert.equal(blankThreadResult.isError, true);
    const parsedBlank = JSON.parse((blankThreadResult.content[0] as { text: string }).text) as {
      outcome: string;
      stage: string;
    };
    assert.equal(parsedBlank.outcome, "error");
    assert.equal(parsedBlank.stage, "invalid_input");

    const ambiguousResult = await registeredTool.execute(
      "call-3",
      { threadId: "thread-1" },
      undefined,
      undefined,
      blankThreadCtx,
    );
    assert.equal(ambiguousResult.isError, true);
    const parsedAmbiguous = JSON.parse((ambiguousResult.content[0] as { text: string }).text) as {
      outcome: string;
      stage: string;
      availableServers: Array<{ label?: string }>;
    };
    assert.equal(parsedAmbiguous.outcome, "error");
    assert.equal(parsedAmbiguous.stage, "resolve_server");
    assert.equal(parsedAmbiguous.availableServers.length, 2);

    const studioCtx = {
      tools: [...studio.callableTools, ...mini.callableTools],
      executeTool: async (name: string) => {
        assert.equal(name, "mcp__openbot_studio01__t3_thread_read");
        return mcpStructuredOutcome({
          thread: {
            threadId: "thread-studio",
            status: "completed",
            latestRunId: "run-s",
            activeRunId: null,
            pendingRequestCount: 0,
          },
        });
      },
    } as unknown as ExtensionToolContext;

    const studioResult = await registeredTool.execute(
      "call-4",
      { threadId: " thread-studio ", server: "Mac Studio" },
      undefined,
      undefined,
      studioCtx,
    );
    assert.notEqual(studioResult.isError, true);
    const parsedStudio = JSON.parse((studioResult.content[0] as { text: string }).text) as {
      outcome: string;
      status: string;
      threadId: string;
      server: { label?: string };
    };
    assert.equal(parsedStudio.outcome, "finished");
    assert.equal(parsedStudio.status, "completed");
    assert.equal(parsedStudio.threadId, "thread-studio");
    assert.equal(parsedStudio.server.label, "Mac Studio");
  });
});
