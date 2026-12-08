import { toServerSummary, type T3McpConnection, type T3ServerSummary } from "./discovery.ts";
import {
  extractMcpOutcome,
  isStalePendingRequestError,
  parsePendingRequestListPayload,
  parsePendingRequestReadPayload,
  parseThreadReadPayload,
  type PendingQuestion,
  type ToolOutcomeLike,
} from "./mcp-payload.ts";

export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 300_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_500;
export const MAX_POLL_INTERVAL_MS = 5_000;

const UNCHANGED_LIST_RECHECK_POLLS = 3;

const TERMINAL_THREAD_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
  "idle",
]);

export type T3WaitNextResult =
  | {
      readonly outcome: "question";
      readonly server: T3ServerSummary;
      readonly threadId: string;
      readonly runId?: string;
      readonly status: string;
      readonly requestId: string;
      readonly questions: PendingQuestion[];
      readonly respondTool: string;
      readonly waitedMs: number;
    }
  | {
      readonly outcome: "finished";
      readonly server: T3ServerSummary;
      readonly threadId: string;
      readonly runId?: string;
      readonly status: string;
      readonly link?: string;
      readonly waitedMs: number;
    }
  | {
      readonly outcome: "timeout";
      readonly server: T3ServerSummary;
      readonly threadId: string;
      readonly runId?: string;
      readonly status?: string;
      readonly pendingRequestCount?: number;
      readonly skippedRequestIds?: string[];
      readonly waitedMs: number;
    }
  | {
      readonly outcome: "cancelled";
      readonly server: T3ServerSummary;
      readonly threadId: string;
      readonly runId?: string;
      readonly status?: string;
      readonly waitedMs: number;
    }
  | {
      readonly outcome: "error";
      readonly stage:
        | "runtime_unavailable"
        | "invalid_input"
        | "resolve_server"
        | "tool_call"
        | "parse_response";
      readonly message: string;
      readonly server?: T3ServerSummary;
      readonly threadId: string;
      readonly toolName?: string;
      readonly availableServers?: T3ServerSummary[];
      readonly waitedMs: number;
    };

export interface WaitEngineDeps {
  readonly executeTool: (
    name: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<ToolOutcomeLike>;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly maxPollIntervalMs?: number;
}

export interface WaitEngineInput {
  readonly connection: T3McpConnection;
  readonly threadId: string;
  readonly timeoutMs?: number;
  readonly lastRequestId?: string;
  readonly signal?: AbortSignal;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeTimeoutMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_WAIT_TIMEOUT_MS;
  return Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, Math.trunc(raw)));
}

export async function waitForNextT3Event(
  deps: WaitEngineDeps,
  input: WaitEngineInput,
): Promise<T3WaitNextResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const basePollIntervalMs = Math.max(1, deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const maxPollIntervalMs = Math.max(
    basePollIntervalMs,
    deps.maxPollIntervalMs ??
      (deps.pollIntervalMs === undefined ? MAX_POLL_INTERVAL_MS : basePollIntervalMs),
  );
  const startedAt = now();
  const server = toServerSummary(input.connection);
  const threadId = input.threadId.trim();

  if (input.signal?.aborted) {
    return {
      outcome: "cancelled",
      server,
      threadId,
      waitedMs: 0,
    };
  }

  if (threadId.length === 0) {
    return {
      outcome: "error",
      stage: "invalid_input",
      message: "`threadId` must be a non-empty string.",
      server,
      threadId,
      waitedMs: 0,
    };
  }

  const pendingRequestToolName = input.connection.pendingRequestToolName;
  if (!pendingRequestToolName) {
    return {
      outcome: "error",
      stage: "resolve_server",
      message: `T3 MCP server "${server.label ?? server.name}" does not expose t3_pending_request.`,
      server,
      threadId,
      waitedMs: 0,
    };
  }

  const readToolName = input.connection.readToolName;
  if (!readToolName) {
    return {
      outcome: "error",
      stage: "resolve_server",
      message: `T3 MCP server "${server.label ?? server.name}" does not expose t3_thread_read.`,
      server,
      threadId,
      waitedMs: 0,
    };
  }

  const timeoutMs = normalizeTimeoutMs(input.timeoutMs);
  const deadline = startedAt + timeoutMs;
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => deadlineController.abort(), timeoutMs);
  deadlineTimer.unref?.();
  const combinedSignal = input.signal
    ? AbortSignal.any([input.signal, deadlineController.signal])
    : deadlineController.signal;

  const seenRequestIds = new Set<string>();
  if (input.lastRequestId !== undefined && input.lastRequestId.trim().length > 0) {
    seenRequestIds.add(input.lastRequestId.trim());
  }

  let lastStatus: string | undefined;
  let lastRunId: string | null = null;
  let lastPendingRequestCount: number | undefined;
  const skippedRequestIds = new Set<string>();

  const elapsed = () => Math.max(0, now() - startedAt);
  const buildTimeoutResult = (): T3WaitNextResult => ({
    outcome: "timeout",
    server,
    threadId,
    ...(lastRunId !== null ? { runId: lastRunId } : {}),
    ...(lastStatus !== undefined ? { status: lastStatus } : {}),
    ...(lastPendingRequestCount !== undefined
      ? { pendingRequestCount: lastPendingRequestCount }
      : {}),
    ...(skippedRequestIds.size > 0 ? { skippedRequestIds: [...skippedRequestIds] } : {}),
    waitedMs: elapsed(),
  });
  const buildCancelledResult = (): T3WaitNextResult => ({
    outcome: "cancelled",
    server,
    threadId,
    ...(lastRunId !== null ? { runId: lastRunId } : {}),
    ...(lastStatus !== undefined ? { status: lastStatus } : {}),
    waitedMs: elapsed(),
  });
  const stopReason = (): T3WaitNextResult | undefined => {
    if (input.signal?.aborted) return buildCancelledResult();
    if (deadline - now() <= 0 || deadlineController.signal.aborted) return buildTimeoutResult();
    return undefined;
  };

  const invoke = async (
    toolName: string,
    args: unknown,
    options?: { readonly ignoreStalePendingRequest?: boolean },
  ): Promise<
    | { readonly kind: "ok"; readonly data: Record<string, unknown> }
    | { readonly kind: "stale" }
    | { readonly kind: "stop"; readonly result: T3WaitNextResult }
  > => {
    const stoppedBefore = stopReason();
    if (stoppedBefore) return { kind: "stop", result: stoppedBefore };

    let outcome: ToolOutcomeLike;
    try {
      outcome = await deps.executeTool(toolName, args, combinedSignal);
    } catch (error) {
      const stoppedAfterThrow = stopReason();
      if (stoppedAfterThrow) return { kind: "stop", result: stoppedAfterThrow };
      return {
        kind: "stop",
        result: {
          outcome: "error",
          stage: "tool_call",
          message: error instanceof Error ? error.message : String(error),
          server,
          threadId,
          toolName,
          waitedMs: elapsed(),
        },
      };
    }

    const extracted = extractMcpOutcome(outcome);
    if (!extracted.ok) {
      const stoppedAfterExtract = stopReason();
      if (stoppedAfterExtract) return { kind: "stop", result: stoppedAfterExtract };
      if (
        options?.ignoreStalePendingRequest &&
        extracted.kind === "tool_error" &&
        isStalePendingRequestError(extracted.message)
      ) {
        return { kind: "stale" };
      }
      return {
        kind: "stop",
        result: {
          outcome: "error",
          stage: extracted.kind === "tool_error" ? "tool_call" : "parse_response",
          message: extracted.message,
          server,
          threadId,
          toolName,
          waitedMs: elapsed(),
        },
      };
    }
    return { kind: "ok", data: extracted.data };
  };

  let currentPollIntervalMs = basePollIntervalMs;
  let previousStateKey: string | undefined;
  let unchangedListStateKey: string | undefined;
  let pollsSinceList = 0;

  try {
    for (;;) {
      const statusResponse = await invoke(readToolName, {
        threadId,
        limit: 1,
        runLimit: 1,
        maxCharsPerItem: 1,
      });
      if (statusResponse.kind === "stop") return statusResponse.result;
      if (statusResponse.kind === "stale") continue;

      const parsed = parseThreadReadPayload(statusResponse.data);
      if (!parsed.ok) {
        return {
          outcome: "error",
          stage: "parse_response",
          message: parsed.message,
          server,
          threadId,
          toolName: readToolName,
          waitedMs: elapsed(),
        };
      }
      const observation = parsed.value;

      lastStatus = observation.status;
      lastRunId = observation.runId;
      lastPendingRequestCount = observation.pendingRequestCount;

      const stateKey = `${observation.status}\0${observation.pendingRequestCount}`;
      if (previousStateKey !== undefined && stateKey !== previousStateKey) {
        currentPollIntervalMs = basePollIntervalMs;
      }

      const hasWaitSignal = observation.status === "waiting" || observation.pendingRequestCount > 0;

      if (hasWaitSignal) {
        const shouldList =
          unchangedListStateKey !== stateKey || pollsSinceList >= UNCHANGED_LIST_RECHECK_POLLS;
        if (shouldList) {
          pollsSinceList = 0;
          const listResponse = await invoke(pendingRequestToolName, {
            action: "list",
            threadId,
          });
          if (listResponse.kind === "stop") return listResponse.result;
          if (listResponse.kind === "stale") continue;

          const parsedList = parsePendingRequestListPayload(listResponse.data);
          if (!parsedList.ok) {
            return {
              outcome: "error",
              stage: "parse_response",
              message: parsedList.message,
              server,
              threadId,
              toolName: pendingRequestToolName,
              waitedMs: elapsed(),
            };
          }

          const unseenIds: string[] = [];
          for (const id of parsedList.value) {
            if (seenRequestIds.has(id)) {
              skippedRequestIds.add(id);
            } else {
              unseenIds.push(id);
            }
          }

          for (const requestId of unseenIds) {
            const readResponse = await invoke(
              pendingRequestToolName,
              { action: "read", threadId, requestId },
              { ignoreStalePendingRequest: true },
            );
            if (readResponse.kind === "stop") return readResponse.result;
            if (readResponse.kind === "stale") {
              seenRequestIds.add(requestId);
              continue;
            }

            const parsedQuestion = parsePendingRequestReadPayload(readResponse.data);
            if (!parsedQuestion.ok) {
              return {
                outcome: "error",
                stage: "parse_response",
                message: parsedQuestion.message,
                server,
                threadId,
                toolName: pendingRequestToolName,
                waitedMs: elapsed(),
              };
            }

            return {
              outcome: "question",
              server,
              threadId,
              ...(observation.runId !== null ? { runId: observation.runId } : {}),
              status: observation.status,
              requestId: parsedQuestion.value.requestId,
              questions: parsedQuestion.value.questions,
              respondTool: pendingRequestToolName,
              waitedMs: elapsed(),
            };
          }

          unchangedListStateKey = stateKey;
        } else {
          pollsSinceList += 1;
        }
      } else {
        unchangedListStateKey = undefined;
        pollsSinceList = 0;
      }

      if (TERMINAL_THREAD_STATUSES.has(observation.status)) {
        return {
          outcome: "finished",
          server,
          threadId,
          ...(observation.runId !== null ? { runId: observation.runId } : {}),
          status: observation.status,
          ...(observation.link !== undefined ? { link: observation.link } : {}),
          waitedMs: elapsed(),
        };
      }

      previousStateKey = stateKey;

      const remainingAfterCheck = deadline - now();
      if (remainingAfterCheck <= 0 || deadlineController.signal.aborted) {
        return buildTimeoutResult();
      }

      try {
        await sleep(Math.min(currentPollIntervalMs, remainingAfterCheck), combinedSignal);
      } catch (error) {
        const stoppedAfterSleep = stopReason();
        if (stoppedAfterSleep) return stoppedAfterSleep;
        return {
          outcome: "error",
          stage: "tool_call",
          message: error instanceof Error ? error.message : String(error),
          server,
          threadId,
          waitedMs: elapsed(),
        };
      }

      currentPollIntervalMs = Math.min(maxPollIntervalMs, currentPollIntervalMs * 2);
    }
  } finally {
    clearTimeout(deadlineTimer);
  }
}
