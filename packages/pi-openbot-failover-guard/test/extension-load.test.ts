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
const OPENBOT_CUSTOM_ENDPOINTS_SYMBOL = Symbol.for("openbot.pi.customEndpoints");
const MANAGED_ENV_KEYS = [
  "T3_PI_MCP_EXTENSION_PATH",
  "T3_MCP_URL",
  "T3_MCP_BEARER_TOKEN",
  "T3_PI_RUNTIME_MODE",
  "OPENBOT_PI_MCP_SERVERS",
  "PI_CODING_AGENT_DIR",
] as const;

async function setupIsolatedExtensionEnv(t: TestContext): Promise<string> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-openbot-failover-guard-load-"));
  const globalRecord = globalThis as Record<PropertyKey, unknown>;
  const hadMcp = Object.hasOwn(globalRecord, OPENBOT_MCP_SERVERS_SYMBOL);
  const originalMcp = globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
  const hadEndpoints = Object.hasOwn(globalRecord, OPENBOT_CUSTOM_ENDPOINTS_SYMBOL);
  const originalEndpoints = globalRecord[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL];
  const originalEnv = new Map<string, string | undefined>();
  for (const key of MANAGED_ENV_KEYS) {
    originalEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  delete globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
  delete globalRecord[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL];
  process.env.PI_CODING_AGENT_DIR = agentDir;

  t.after(async () => {
    for (const key of MANAGED_ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (hadMcp) globalRecord[OPENBOT_MCP_SERVERS_SYMBOL] = originalMcp;
    else delete globalRecord[OPENBOT_MCP_SERVERS_SYMBOL];
    if (hadEndpoints) globalRecord[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL] = originalEndpoints;
    else delete globalRecord[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL];
    await rm(agentDir, { recursive: true, force: true });
  });

  return agentDir;
}

const EXPECTED_EVENTS = [
  "session_start",
  "session_shutdown",
  "agent_start",
  "turn_start",
  "before_provider_request",
  "after_provider_response",
  "message_end",
] as const;

test("activates via openbot.pi.mcpServers symbol", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  (globalThis as Record<PropertyKey, unknown>)[OPENBOT_MCP_SERVERS_SYMBOL] = [];
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  assert.ok(ext);
  assert.equal(ext.tools.size, 0);
  for (const event of EXPECTED_EVENTS) {
    assert.equal(ext.handlers.get(event)?.length, 1, event);
  }
});

test("activates via OPENBOT_PI_MCP_SERVERS env var", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  process.env.OPENBOT_PI_MCP_SERVERS = "[]";
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  assert.ok(ext);
  assert.equal(ext.handlers.size, EXPECTED_EVENTS.length);
});

test("activates via openbot.pi.customEndpoints symbol", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  (globalThis as Record<PropertyKey, unknown>)[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL] = JSON.stringify([
    { id: "local" },
  ]);
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  assert.ok(ext);
  assert.equal(ext.handlers.size, EXPECTED_EVENTS.length);
});

test("skips registering handlers in standalone CLI Pi", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  assert.ok(ext);
  assert.equal(ext.handlers.size, 0);
  assert.equal(ext.tools.size, 0);
});

test("skips registering handlers in T3 Code Pi even with OpenBot markers", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  (globalThis as Record<PropertyKey, unknown>)[OPENBOT_MCP_SERVERS_SYMBOL] = [];
  (globalThis as Record<PropertyKey, unknown>)[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL] = "[]";
  process.env.T3_PI_MCP_EXTENSION_PATH = "/tmp/pi-t3-mcp-extension.ts";
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  assert.ok(ext);
  assert.equal(ext.handlers.size, 0);
  assert.equal(ext.tools.size, 0);
});
