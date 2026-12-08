import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const extensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const codingAgentEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const loaderUrl = pathToFileURL(join(dirname(codingAgentEntry), "core/extensions/loader.js")).href;

const OPENBOT_MCP_SERVERS_SYMBOL = Symbol.for("openbot.pi.mcpServers");
const MANAGED_ENV_KEYS = [
  "T3_PI_MCP_EXTENSION_PATH",
  "T3_MCP_URL",
  "T3_MCP_BEARER_TOKEN",
  "T3_PI_RUNTIME_MODE",
  "OPENBOT_PI_MCP_SERVERS",
  "PI_CODING_AGENT_DIR",
] as const;

async function setupIsolatedExtensionEnv(t: TestContext): Promise<string> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-openbot-t3-wait-load-"));
  const globalRecord = globalThis as Record<PropertyKey, unknown>;
  const hadSymbol = Object.hasOwn(globalRecord, OPENBOT_MCP_SERVERS_SYMBOL);
  const originalSymbolValue = globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
  const originalEnv = new Map<string, string | undefined>();
  for (const key of MANAGED_ENV_KEYS) {
    originalEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  delete globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
  process.env.PI_CODING_AGENT_DIR = agentDir;

  t.after(async () => {
    for (const key of MANAGED_ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (hadSymbol) globalRecord[OPENBOT_MCP_SERVERS_SYMBOL] = originalSymbolValue;
    else delete globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
    await rm(agentDir, { recursive: true, force: true });
  });

  return agentDir;
}

test("loads through Pi's real extension loader in OpenBot Pi and registers only t3_wait_next without hooks", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  (globalThis as Record<PropertyKey, unknown>)[OPENBOT_MCP_SERVERS_SYMBOL] = [];

  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);

  const ext = result.extensions[0];
  assert.ok(ext);
  assert.equal(ext.handlers.size, 0);
  assert.equal(ext.commands.size, 0);
  assert.equal(ext.flags.size, 0);
  assert.equal(ext.tools.size, 1);

  const registered = ext.tools.get("t3_wait_next");
  assert.ok(registered);
  assert.equal(registered.definition.name, "t3_wait_next");
  assert.equal(registered.definition.exposure, "model-only");
  assert.equal(registered.definition.reachesTools?.({ threadId: "thread-1" }), "all");
  assert.deepEqual(
    registered.definition.reachesTools?.({
      threadId: "thread-1",
      server: "mcp__openbot_1234abcd",
    }),
    ["mcp__openbot_1234abcd"],
  );
  assert.equal(
    registered.definition.reachesTools?.({
      threadId: "thread-1",
      server: "Mac Studio",
    }),
    "all",
  );
});

test("skips registering t3_wait_next in standalone CLI Pi without OpenBot host markers", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);

  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);

  const ext = result.extensions[0];
  assert.ok(ext);
  assert.equal(ext.tools.size, 0);
  assert.equal(ext.handlers.size, 0);
});

test("skips registering t3_wait_next in T3 Code Pi even if OpenBot symbol is present", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  (globalThis as Record<PropertyKey, unknown>)[OPENBOT_MCP_SERVERS_SYMBOL] = [];
  process.env.T3_PI_MCP_EXTENSION_PATH = "/tmp/pi-t3-mcp-extension.ts";

  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);

  const ext = result.extensions[0];
  assert.ok(ext);
  assert.equal(ext.tools.size, 0);
  assert.equal(ext.handlers.size, 0);
});
