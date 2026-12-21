import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createWorkerPlugin, PLUGIN_API_VERSION } from "../dist/worker-plugin.js";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const coreDist = path.resolve(pluginRoot, "..", "superagent-core", "dist");

test("createWorkerPlugin validates apiVersion and returns expected Worker contract", async () => {
  assert.throws(() => createWorkerPlugin({ apiVersion: 99, sessionBriefs: false, log() {} }), /unsupported plugin API/);

  const plugin = createWorkerPlugin({
    apiVersion: PLUGIN_API_VERSION,
    model: "gemini-4-hydrogen",
    sessionBriefs: true,
    log() {},
  });
  try {
    assert.equal(plugin.id, "agy");
    assert.equal(plugin.harness, "agy");
    assert.equal(plugin.label, "Antigravity CLI");
    assert.equal(plugin.model, "gemini-4-hydrogen");
    assert.ok(plugin.capabilities.includes("plan_first"));
    assert.ok(plugin.capabilities.includes("quota"));
    assert.ok(plugin.capabilities.includes("execute"));
    assert.ok(plugin.capabilities.includes("resume"));
    assert.ok(!plugin.capabilities.includes("fork"));
    assert.equal(typeof plugin.quota, "function");
    assert.equal(typeof plugin.discoverWorkspaces, "function");
    assert.equal(typeof plugin.run, "function");
    assert.equal(typeof plugin.attach, "function");
    assert.equal(typeof plugin.sessions.list, "function");
    assert.equal(typeof plugin.sessions.read, "function");
    assert.equal(typeof plugin.sessions.outline, "function");
    assert.equal(typeof plugin.sessions.projectDocs, "function");
    assert.match(plugin.appearance.color, /^#[0-9a-fA-F]{6}$/);
    assert.match(plugin.appearance.icon, /^data:image\/svg\+xml;base64,/);
  } finally {
    await plugin.close();
  }
});

test("superagent-core loadWorkerPlugins loads agy-worker-context and validates registerSchema", {
  skip: !existsSync(path.join(coreDist, "worker", "plugins.js")),
}, async () => {
  const { loadWorkerPlugins } = await import(pathToFileURL(path.join(coreDist, "worker", "plugins.js")).href);
  const { handleContextQuery } = await import(pathToFileURL(path.join(coreDist, "worker", "context-sessions.js")).href);
  const { registerSchema } = await import(pathToFileURL(path.join(coreDist, "protocol", "index.js")).href);
  const { contextResultBodySchema } = await import(pathToFileURL(path.join(coreDist, "protocol", "worker-ws.js")).href);

  const loaded = await loadWorkerPlugins({
    pluginPaths: [pluginRoot],
    stateDir: path.join(pluginRoot, ".nonexistent-state"),
    allowBrief: false,
    plugins: [],
  });
  assert.equal(loaded.length, 1);
  const plugin = loaded[0];
  try {
    assert.equal(plugin.id, "agy");
    assert.equal(plugin.label, "Antigravity CLI");
    assert.equal(typeof plugin.quota, "function");
    const parsed = registerSchema.safeParse({
      protocolVersion: 1,
      workerId: "test-worker",
      hostname: "localhost",
      runtime: {
        version: "0.1.0",
        build: null,
        node: "24",
        platform: process.platform,
        arch: process.arch,
        updatable: false,
      },
      plugins: [{
        id: plugin.id,
        capabilities: plugin.capabilities,
        harness: { name: plugin.harness, label: plugin.label, ...(plugin.model && { model: plugin.model }) },
        appearance: plugin.appearance,
        source: plugin.source,
        contexts: [{ kind: "workspace", path: pluginRoot, readable: true, resumable: true, writable: true }],
      }],
    });
    assert.equal(parsed.success, true, parsed.success ? "" : JSON.stringify(parsed.error.issues));

    const quotaRes = await handleContextQuery(
      { kind: "read_quota", pluginId: "agy" },
      {
        plugins: [{
          id: "agy",
          sessions: plugin.sessions,
          quota: async () => [{
            limitId: "gemini",
            label: "Gemini Models",
            primary: { usedPercent: 96, remainingPercent: 4, windowMinutes: 300, resetsAt: "2026-12-20T17:21:07Z" },
            secondary: { usedPercent: 24.5, remainingPercent: 75.5, windowMinutes: 10080, resetsAt: "2026-12-27T04:45:54Z" },
            usageAllowed: true,
            limitReached: null,
            fetchedAt: new Date().toISOString(),
          }],
        }],
        authorizedWorkspaces: [],
      },
    );
    assert.equal(contextResultBodySchema.safeParse(quotaRes).success, true);
    assert.equal(quotaRes.quotas[0].label, "Gemini Models");
  } finally {
    await plugin.close?.();
  }
});
