import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  OPENBOT_CUSTOM_ENDPOINTS_ENV,
  OPENBOT_CUSTOM_ENDPOINTS_SYMBOL,
  OPENBOT_MCP_SERVERS_ENV,
  OPENBOT_MCP_SERVERS_SYMBOL,
  T3_HOST_ENV_KEYS,
} from "../src/host.ts";

const extensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const codingAgentEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const loaderUrl = pathToFileURL(join(dirname(codingAgentEntry), "core/extensions/loader.js")).href;

const MANAGED_ENV_KEYS = [
  ...T3_HOST_ENV_KEYS,
  OPENBOT_MCP_SERVERS_ENV,
  OPENBOT_CUSTOM_ENDPOINTS_ENV,
  "PI_CODING_AGENT_DIR",
] as const;

async function setupIsolatedExtensionEnv(t: TestContext): Promise<string> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-openbot-session-affinity-load-"));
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

function assertRegisteredOnlyHeaderHook(ext: {
  readonly handlers: ReadonlyMap<string, readonly unknown[]>;
  readonly tools: ReadonlyMap<string, unknown>;
  readonly commands: ReadonlyMap<string, unknown>;
  readonly flags: ReadonlyMap<string, unknown>;
}) {
  assert.equal(ext.handlers.size, 1);
  assert.equal(ext.handlers.get("before_provider_headers")?.length, 1);
  assert.equal(ext.tools.size, 0);
  assert.equal(ext.commands.size, 0);
  assert.equal(ext.flags.size, 0);
}

test("activates via openbot.pi.mcpServers symbol", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  (globalThis as Record<PropertyKey, unknown>)[OPENBOT_MCP_SERVERS_SYMBOL] = [];
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  assert.ok(ext);
  assertRegisteredOnlyHeaderHook(ext);
});

test("activates via OPENBOT_PI_MCP_SERVERS env var", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  process.env[OPENBOT_MCP_SERVERS_ENV] = "[]";
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  assert.ok(ext);
  assertRegisteredOnlyHeaderHook(ext);
});

test("activates via openbot.pi.customEndpoints symbol", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  const payload = JSON.stringify([{ id: "local" }]);
  (globalThis as Record<PropertyKey, unknown>)[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL] = payload;
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  assert.ok(ext);
  assertRegisteredOnlyHeaderHook(ext);
  assert.equal(
    (globalThis as Record<PropertyKey, unknown>)[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL],
    payload,
  );
});

test("activates via OPENBOT_PI_CUSTOM_ENDPOINTS env var without mutating or deleting it", async (t) => {
  const agentDir = await setupIsolatedExtensionEnv(t);
  const payload = JSON.stringify([{ id: "local" }]);
  process.env[OPENBOT_CUSTOM_ENDPOINTS_ENV] = payload;
  const { loadExtensions } = await import(loaderUrl);
  const result = await loadExtensions([extensionPath], agentDir);
  assert.deepEqual(result.errors, []);
  const ext = result.extensions[0];
  assert.ok(ext);
  assertRegisteredOnlyHeaderHook(ext);
  assert.equal(process.env[OPENBOT_CUSTOM_ENDPOINTS_ENV], payload);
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
  assert.equal(ext.commands.size, 0);
  assert.equal(ext.flags.size, 0);
});

for (const t3Key of T3_HOST_ENV_KEYS) {
  test(`skips registering handlers in T3 Code Pi when ${t3Key} is set`, async (t) => {
    const agentDir = await setupIsolatedExtensionEnv(t);
    (globalThis as Record<PropertyKey, unknown>)[OPENBOT_MCP_SERVERS_SYMBOL] = [];
    (globalThis as Record<PropertyKey, unknown>)[OPENBOT_CUSTOM_ENDPOINTS_SYMBOL] = JSON.stringify([
      { id: "local" },
    ]);
    process.env[OPENBOT_MCP_SERVERS_ENV] = "[]";
    process.env[OPENBOT_CUSTOM_ENDPOINTS_ENV] = JSON.stringify([{ id: "local" }]);
    process.env[t3Key] = "configured";
    const { loadExtensions } = await import(loaderUrl);
    const result = await loadExtensions([extensionPath], agentDir);
    assert.deepEqual(result.errors, []);
    const ext = result.extensions[0];
    assert.ok(ext);
    assert.equal(ext.handlers.size, 0);
    assert.equal(ext.tools.size, 0);
    assert.equal(ext.commands.size, 0);
    assert.equal(ext.flags.size, 0);
  });
}
