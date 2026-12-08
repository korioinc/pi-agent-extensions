export interface ToolOutcomeLike {
  readonly isError: boolean;
  readonly result: {
    readonly content?: readonly unknown[];
    readonly structuredContent?: unknown;
    readonly isError?: boolean;
  };
}

export type ExtractedMcpPayload =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly kind: "tool_error" | "parse_error";
      readonly message: string;
    };

export interface ThreadReadStatus {
  readonly status: string;
  readonly runId: string | null;
  readonly pendingRequestCount: number;
  readonly link?: string;
}

export interface PendingQuestionOption {
  readonly label: string;
  readonly value?: string;
  readonly description?: string;
  readonly preview?: string;
}

export interface PendingQuestion {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly options: PendingQuestionOption[];
  readonly multiSelect?: boolean;
  readonly allowCustomAnswer?: boolean;
  readonly initialAnswer?: string;
  readonly required?: boolean;
}

export interface PendingRequestPayload {
  readonly requestId: string;
  readonly questions: PendingQuestion[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  const parts: string[] = [];
  for (const block of blocks) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function errorMessageFromStructured(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.message === "string" && value.message.trim().length > 0) {
    return value.message.trim();
  }
  if (typeof value.error === "string" && value.error.trim().length > 0) {
    return value.error.trim();
  }
  if (
    isRecord(value.error) &&
    typeof value.error.message === "string" &&
    value.error.message.trim().length > 0
  ) {
    return value.error.message.trim();
  }
  return undefined;
}

function finalizeObjectPayload(data: Record<string, unknown>): ExtractedMcpPayload {
  if (data._tag === "OrchestratorMcpFailure") {
    return {
      ok: false,
      kind: "tool_error",
      message: errorMessageFromStructured(data) ?? "T3 MCP tool returned a failure.",
    };
  }
  return { ok: true, data };
}

export function extractMcpOutcome(outcome: ToolOutcomeLike): ExtractedMcpPayload {
  const sc = outcome.result?.structuredContent;
  const isCallToolWrapper = isRecord(sc) && Array.isArray(sc.content);
  const isError =
    outcome.isError === true ||
    outcome.result?.isError === true ||
    (isCallToolWrapper && sc.isError === true);

  if (isError) {
    const structuredMessage = isCallToolWrapper
      ? errorMessageFromStructured(sc.structuredContent)
      : errorMessageFromStructured(sc);
    const contentText =
      (isCallToolWrapper ? textFromBlocks(sc.content) : "") ||
      textFromBlocks(outcome.result?.content);
    const message = structuredMessage || contentText || "MCP tool call failed.";
    return { ok: false, kind: "tool_error", message };
  }

  if (isCallToolWrapper) {
    if (isRecord(sc.structuredContent)) {
      return finalizeObjectPayload(sc.structuredContent);
    }
    const text = textFromBlocks(sc.content) || textFromBlocks(outcome.result?.content);
    return parseJsonObjectText(text);
  }

  if (isRecord(sc)) {
    return finalizeObjectPayload(sc);
  }

  const text = textFromBlocks(outcome.result?.content);
  return parseJsonObjectText(text);
}

function parseJsonObjectText(text: string): ExtractedMcpPayload {
  if (text.length === 0) {
    return {
      ok: false,
      kind: "parse_error",
      message: "MCP tool returned empty output instead of a JSON object.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      kind: "parse_error",
      message: `MCP tool returned non-JSON output: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      kind: "parse_error",
      message: "MCP tool returned JSON that is not an object.",
    };
  }
  return finalizeObjectPayload(parsed);
}

export function parseThreadReadPayload(
  data: Record<string, unknown>,
):
  | { readonly ok: true; readonly value: ThreadReadStatus }
  | { readonly ok: false; readonly message: string } {
  const thread = data.thread;
  if (!isRecord(thread)) {
    return { ok: false, message: "t3_thread_read response is missing `thread`." };
  }
  if (typeof thread.status !== "string" || thread.status.length === 0) {
    return { ok: false, message: "t3_thread_read response is missing `thread.status`." };
  }
  let pendingRequestCount = 0;
  if (thread.pendingRequestCount !== undefined) {
    if (
      typeof thread.pendingRequestCount !== "number" ||
      !Number.isInteger(thread.pendingRequestCount) ||
      thread.pendingRequestCount < 0
    ) {
      return {
        ok: false,
        message: "t3_thread_read response has invalid `thread.pendingRequestCount`.",
      };
    }
    pendingRequestCount = thread.pendingRequestCount;
  }
  const activeRunId =
    typeof thread.activeRunId === "string" && thread.activeRunId.length > 0
      ? thread.activeRunId
      : null;
  const latestRunId =
    typeof thread.latestRunId === "string" && thread.latestRunId.length > 0
      ? thread.latestRunId
      : null;
  const link = typeof thread.link === "string" && thread.link.length > 0 ? thread.link : undefined;
  return {
    ok: true,
    value: {
      status: thread.status,
      runId: activeRunId ?? latestRunId,
      pendingRequestCount,
      ...(link !== undefined ? { link } : {}),
    },
  };
}

export function parsePendingRequestListPayload(
  data: Record<string, unknown>,
):
  | { readonly ok: true; readonly value: string[] }
  | { readonly ok: false; readonly message: string } {
  if (!Array.isArray(data.requestIds)) {
    return {
      ok: false,
      message: "t3_pending_request(list) response is missing `requestIds`.",
    };
  }
  const ids: string[] = [];
  for (const id of data.requestIds) {
    if (typeof id !== "string" || id.length === 0) {
      return {
        ok: false,
        message: "t3_pending_request(list) response contains an invalid `requestIds` entry.",
      };
    }
    ids.push(id);
  }
  return { ok: true, value: ids };
}

export function parsePendingRequestReadPayload(
  data: Record<string, unknown>,
):
  | { readonly ok: true; readonly value: PendingRequestPayload }
  | { readonly ok: false; readonly message: string } {
  if (typeof data.requestId !== "string" || data.requestId.length === 0) {
    return {
      ok: false,
      message: "t3_pending_request(read) response is missing `requestId`.",
    };
  }
  if (!Array.isArray(data.questions)) {
    return {
      ok: false,
      message: "t3_pending_request(read) response is missing `questions`.",
    };
  }
  const questions: PendingQuestion[] = [];
  for (const item of data.questions) {
    if (!isRecord(item)) {
      return {
        ok: false,
        message: "t3_pending_request(read) response contains a non-object question.",
      };
    }
    if (typeof item.id !== "string" || item.id.length === 0) {
      return {
        ok: false,
        message: "t3_pending_request(read) response contains a question without `id`.",
      };
    }
    if (typeof item.question !== "string") {
      return {
        ok: false,
        message: "t3_pending_request(read) response contains a question without `question`.",
      };
    }
    if (!Array.isArray(item.options)) {
      return {
        ok: false,
        message: "t3_pending_request(read) response contains a question without `options`.",
      };
    }
    const options: PendingQuestionOption[] = [];
    for (const option of item.options) {
      if (!isRecord(option) || typeof option.label !== "string") {
        return {
          ok: false,
          message: "t3_pending_request(read) response contains an option without `label`.",
        };
      }
      options.push({
        label: option.label,
        ...(typeof option.value === "string" ? { value: option.value } : {}),
        ...(typeof option.description === "string" ? { description: option.description } : {}),
        ...(typeof option.preview === "string" ? { preview: option.preview } : {}),
      });
    }
    questions.push({
      id: item.id,
      question: item.question,
      ...(typeof item.header === "string" ? { header: item.header } : {}),
      options,
      ...(typeof item.multiSelect === "boolean" ? { multiSelect: item.multiSelect } : {}),
      ...(typeof item.allowCustomAnswer === "boolean"
        ? { allowCustomAnswer: item.allowCustomAnswer }
        : {}),
      ...(typeof item.initialAnswer === "string" ? { initialAnswer: item.initialAnswer } : {}),
      ...(typeof item.required === "boolean" ? { required: item.required } : {}),
    });
  }
  return {
    ok: true,
    value: {
      requestId: data.requestId,
      questions,
    },
  };
}

export function isStalePendingRequestError(message: string): boolean {
  return /already answered|no longer pending|pending user-input request was not found/iu.test(
    message,
  );
}
