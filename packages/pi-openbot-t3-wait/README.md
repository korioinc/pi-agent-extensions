# @korioinc/pi-openbot-t3-wait

Pi extension that registers a single `t3_wait_next` tool to wait for the next unseen pending question or run completion on a T3 Code thread using the session's already-registered MCP tools.

It activates only inside OpenBot Pi sessions (skipping registration in T3 Code Desktop Pi and standalone CLI Pi sessions) and excludes T3 Code's built-in `t3-code` bridge namespace.

## Tool: `t3_wait_next`

### Parameters

- `threadId` (`string`, required): Target T3 Code thread ID.
- `server` (`string`, optional): MCP server selector (`mcp__...` namespace, registered server name, or description label such as `"Mac Studio"` or `"Mac Mini"`). Required when multiple T3 MCP connections are registered; the tool refuses to guess when ambiguous.
- `timeoutMs` (`integer`, optional): Maximum wait duration in milliseconds (`1`–`300000`, default `30000`).
- `lastRequestId` (`string`, optional): Most recently returned or answered pending `requestId` so duplicate reads are skipped.

### Behavior

1. Discovers callable T3 MCP tools (`t3_thread_read`, `t3_pending_request`) from Pi's session tool pipeline (`ExtensionToolContext.tools` and `ExtensionToolContext.executeTool()`).
2. Polls `t3_thread_read` within `timeoutMs` using bounded backoff (`1500ms` up to `5000ms`).
3. Calls `t3_pending_request({ action: "list", threadId })` only when `status === "waiting"` or `pendingRequestCount > 0`.
4. Reads only unseen `requestId`s via `t3_pending_request({ action: "read", threadId, requestId })` and returns the question payload (`threadId`, `requestId`, `questions` with `id`, `question`, option `label`, and raw `option.value`, plus `respondTool`), suppressing intermediate poll results.
5. Returns one of: `question`, `finished`, `timeout`, `cancelled`, or `error`.

### Answering a Returned Question

Submit answers directly with the `respondTool` named in the `question` result (`t3_pending_request` on the same MCP server):

```json
{
  "action": "respond",
  "threadId": "<threadId>",
  "requestId": "<requestId>",
  "answers": {
    "<questionId>": "<raw option.value ?? option.label>"
  }
}
```

Then call `t3_wait_next` again with `{ "threadId": "<threadId>", "lastRequestId": "<requestId>" }`.
