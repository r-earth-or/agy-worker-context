import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CANCELLED_MESSAGE, createAgyPlugin, decidePermission, readOutcome, resolvePermissionMode,
} from "../dist/index.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agy.mjs");
const SESSION = "11111111-2222-4333-8444-555555555555";
const FORKED = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const workspace = mkdtempSync(path.join(os.tmpdir(), "agy-plugin-ws-"));
const brainDir = mkdtempSync(path.join(os.tmpdir(), "agy-plugin-brain-"));
const tempDirs = [workspace, brainDir];
const savedEnv = { ...process.env };

after(() => {
  process.env = savedEnv;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function setup(env = {}, options = {}) {
  const logDir = mkdtempSync(path.join(os.tmpdir(), "agy-plugin-log-"));
  tempDirs.push(logDir);
  const log = path.join(logDir, "log.jsonl");
  for (const key of [
    "FAKE_AGY_MODE", "FAKE_AGY_SESSION", "FAKE_AGY_FORK_ID", "FAKE_AGY_BRAIN",
    "FAKE_AGY_SESSIONS", "FAKE_AGY_REPLAY", "SUPERAGENT_AGY_PERMISSION_MODE", "SUPERAGENT_AGY_SANDBOX",
  ]) {
    delete process.env[key];
  }
  Object.assign(process.env, {
    FAKE_AGY_LOG: log,
    FAKE_AGY_SESSION: SESSION,
    FAKE_AGY_FORK_ID: FORKED,
    FAKE_AGY_BRAIN: path.join(brainDir, "brain"),
    ...env,
  });
  const plugin = createAgyPlugin({
    command: process.execPath,
    prefixArgs: [fake],
    appDataDir: brainDir,
    ...options,
  });
  const events = () => {
    try {
      return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    } catch {
      return [];
    }
  };
  return { plugin, events };
}

const brief = (operation, extra = {}) => ({
  operation, scope: "the workspace", completion: "answered", evidence: "real output", ...extra,
});
const input = (extra = {}) => ({
  workspace,
  taskId: "8c1c3c0e-8d7e-4c4b-9f51-1b1c2a2f6d10",
  bindingId: "5b0f8f4e-3c5d-4d84-a1a5-2a9b8c7d6e5f",
  reportCommand: "/usr/bin/node /opt/worker.js report --state-dir /s 5b0f8f4e-3c5d-4d84-a1a5-2a9b8c7d6e5f",
  goal: "check the repo",
  ...extra,
});

test("delegated start runs via ACP, emits commentary/tools, scrubs SUPERAGENT_* env, and closes cleanly", async () => {
  process.env.SUPERAGENT_WORKER_TOKEN = "secret-worker-token-value";
  const { plugin, events } = setup({}, { model: "gemini-4-hydrogen-low", sessionBriefs: true });
  const started = [];
  const activity = [];
  const progress = [];
  const tools = [];
  const meta = [];

  const outcome = await plugin.start(input({
    brief: brief("execute"),
    onNativeStarted: id => started.push(id),
    onActivity: kind => activity.push(kind),
    onProgress: item => progress.push(item),
    onActiveTool: name => tools.push(name),
    onRuntimeMeta: m => meta.push(m),
  }));
  delete process.env.SUPERAGENT_WORKER_TOKEN;

  assert.deepEqual(started, [SESSION]);
  assert.deepEqual(meta, [{ sessionId: SESSION }]);
  assert.deepEqual(outcome, { sessionId: SESSION, summary: "all good" });
  assert.ok(activity.includes("tool"));
  assert.equal(activity.at(-1), "result");
  assert.ok(progress.some(p => p.kind === "commentary" && p.text === "planning to check workspace"));
  assert.ok(progress.some(p => p.kind === "tools" && p.text === "Shell: echo"));
  assert.ok(!outcome.summary.includes("planning to check workspace"), "thought must not leak into final summary");
  assert.ok(tools.includes("Shell: echo"));
  assert.equal(tools.at(-1), null);

  const log = events();
  const spawnEv = log.find(e => e.kind === "spawn");
  assert.deepEqual(spawnEv.env, {}, "SUPERAGENT_* credentials must not leak to agy");
  assert.deepEqual(spawnEv.argv, ["acp", "--stdio"]);

  const newReq = log.find(e => e.method === "session/new");
  assert.equal(newReq.params.cwd, workspace);
  assert.match(newReq.params._meta.antigravity.systemPrompt.append, /委派/);

  const configs = log.filter(e => e.method === "session/set_config_option").map(e => e.params);
  assert.deepEqual(configs, [
    { sessionId: SESSION, configId: "model", value: "gemini-4-hydrogen" },
    { sessionId: SESSION, configId: "thought_level", value: "low" },
  ]);

  const modeReq = log.find(e => e.method === "session/set_mode");
  assert.equal(modeReq.params.modeId, "auto");

  const promptReq = log.find(e => e.method === "session/prompt" && typeof e.text === "string");
  const payload = JSON.parse(promptReq.text);
  assert.equal(payload.source, "center");
  assert.equal(payload.action, "start");
  assert.ok(payload.afterwards.includes("session_brief"));

  assert.ok(log.some(e => e.method === "session/close" && e.params.sessionId === SESSION));
});

test("resume verifies matching sessionId and fork verifies distinct sessionId", async () => {
  const { plugin, events } = setup();
  const resumed = await plugin.resume(input({ sessionId: SESSION, brief: brief("reply") }));
  assert.equal(resumed.sessionId, SESSION);
  assert.ok(events().some(e => e.method === "session/resume" && e.params.sessionId === SESSION));

  const forked = await plugin.fork(input({ sessionId: SESSION, brief: brief("execute") }));
  assert.equal(forked.sessionId, FORKED);
  assert.ok(events().some(e => e.method === "session/fork" && e.params.sessionId === SESSION));

  const bad = setup({ FAKE_AGY_MODE: "mismatch-id" });
  await assert.rejects(bad.plugin.resume(input({ sessionId: SESSION, brief: brief("reply") })), /unexpected session id/);
  await assert.rejects(bad.plugin.fork(input({ sessionId: SESSION, brief: brief("execute") })), /unexpected session id/);
  await assert.rejects(bad.plugin.start(input({ brief: brief("execute") })), /unexpected session id/);
  await assert.rejects(plugin.start(input({ sessionId: SESSION, brief: brief("execute") })), /takes no sessionId/);
});

test("mid-turn steer cancels active prompt and continues the same session", async () => {
  const { plugin, events } = setup({ FAKE_AGY_MODE: "wait-steer" });
  let steerFn;
  let steered = false;
  const outcome = await plugin.start(input({
    brief: brief("execute"),
    registerSteer: fn => { steerFn = fn; },
    onActiveTool: name => {
      if (name && !steered) {
        steered = true;
        void steerFn("focus on tests");
      }
    },
  }));
  assert.match(outcome.summary, /^steered: /);
  const steerPayload = JSON.parse(outcome.summary.slice("steered: ".length));
  assert.equal(steerPayload.goal, "focus on tests");
  assert.equal(steerPayload.brief.operation, "reply");
  assert.ok(events().some(e => e.method === "session/cancel" && e.params.sessionId === SESSION));
});

test("signal abort cancels cleanly with CANCELLED_MESSAGE", async () => {
  const { plugin, events } = setup({ FAKE_AGY_MODE: "slow-cancel" });
  const ac = new AbortController();
  const promise = plugin.start(input({
    brief: brief("execute"),
    signal: ac.signal,
    onActivity: kind => {
      if (kind === "message" && !ac.signal.aborted) ac.abort();
    },
  }));
  await assert.rejects(promise, new RegExp(CANCELLED_MESSAGE));
  assert.ok(events().some(e => e.method === "session/cancel"));
});

test("structured question and blocked JSON responses become reports", async () => {
  const q = setup({ FAKE_AGY_MODE: "question-json" });
  const qOut = await q.plugin.start(input({ brief: brief("execute") }));
  assert.deepEqual(qOut.report, { kind: "question", text: "Which environment?" });

  const b = setup({ FAKE_AGY_MODE: "blocked-json" });
  const bOut = await b.plugin.start(input({ brief: brief("execute") }));
  assert.deepEqual(bOut.report, { kind: "blocked", text: "Missing credentials" });

  assert.deepEqual(readOutcome("plain text", true), { summary: "plain text" });
  assert.throws(() => readOutcome("  ", true), /empty/);
});

test("ask_question forwards to askCenter and continues turn, or falls back to question report on null", async () => {
  const asked = [];
  const withAnswer = setup({ FAKE_AGY_MODE: "ask-question" });
  const ok = await withAnswer.plugin.start(input({
    brief: brief("execute"),
    askCenter: async q => {
      asked.push(q);
      return { text: "postgres" };
    },
  }));
  assert.equal(ok.summary, "Selected database: postgres");
  assert.deepEqual(asked, [{ kind: "question", text: "Pick database", options: ["postgres", "sqlite"] }]);

  const fallback = setup({ FAKE_AGY_MODE: "ask-question" });
  const wait = await fallback.plugin.start(input({
    brief: brief("execute"),
    askCenter: async () => null,
  }));
  assert.equal(wait.report.kind, "question");
  assert.match(wait.report.text, /Pick database/);
});

test("planFirst enforces pre-approval tool gate, handles rejection feedback, and switches mode on approval", async () => {
  const plans = [];
  const { plugin, events } = setup({ FAKE_AGY_MODE: "plan-first" });
  const outcome = await plugin.start(input({
    brief: brief("execute", { planFirst: true }),
    askCenter: async q => {
      plans.push(q);
      if (plans.length === 1) return { approved: false, text: "add rollback" };
      return { approved: true, text: "looks good" };
    },
  }));

  assert.equal(plans.length, 2);
  assert.equal(plans[0].kind, "plan_approval");
  assert.match(plans[0].text, /Plan v1/);
  assert.equal(plans[1].kind, "plan_approval");
  assert.match(plans[1].text, /add rollback/);
  assert.match(outcome.summary, /Executed in mode=auto/);

  const gate = events().find(e => e.kind === "plan-gate");
  assert.equal(gate.deniedWrite.outcome.optionId, "deny");
  assert.equal(gate.allowedArtifact.outcome.optionId, "allow");

  const modes = events().filter(e => e.method === "session/set_mode").map(e => e.params.modeId);
  assert.deepEqual(modes, ["plan", "auto"]);

  const fallback = setup({ FAKE_AGY_MODE: "plan-first" });
  const pending = await fallback.plugin.start(input({
    brief: brief("execute", { planFirst: true }),
    askCenter: async () => null,
  }));
  assert.equal(pending.report.kind, "question");
  assert.match(pending.report.text, /Plan v1/);
});

test("delegated runs use native auto mode (fallback accept-edits) and escalate every permission request to askCenter", async () => {
  const escalated = [];
  const { plugin, events } = setup({ FAKE_AGY_MODE: "permission-checks" });
  await plugin.start(input({
    brief: brief("execute"),
    askCenter: async q => {
      escalated.push(q);
      return { text: escalated.length === 1 ? "允许" : "拒绝" };
    },
  }));
  const perm = events().find(e => e.kind === "perm-results");
  assert.equal(perm.safeCmd.outcome.optionId, "allow");
  assert.equal(perm.dangerousCmd.outcome.optionId, "deny");
  assert.equal(perm.outsideWrite.outcome.optionId, "deny");
  assert.equal(perm.inWsWrite.outcome.optionId, "deny");
  assert.equal(escalated.length, 4);

  // When ACP does not advertise `auto`, fall back to `accept-edits`.
  const noAuto = setup({ FAKE_AGY_NO_AUTO_MODE: "1" });
  await noAuto.plugin.start(input({ brief: brief("execute") }));
  assert.equal(noAuto.events().find(e => e.method === "session/set_mode").params.modeId, "accept-edits");

  // Bypass mode adds --dangerously-skip-permissions.
  const bypass = setup({}, { permissionMode: "bypass" });
  await bypass.plugin.start(input({ brief: brief("execute") }));
  assert.ok(bypass.events().find(e => e.kind === "spawn").argv.includes("--dangerously-skip-permissions"));

  // Without askCenter, escalated requests are denied.
  const unattended = setup({ FAKE_AGY_MODE: "permission-checks" });
  await unattended.plugin.start(input({ brief: brief("execute") }));
  const uPerm = unattended.events().find(e => e.kind === "perm-results");
  assert.equal(uPerm.safeCmd.outcome.optionId, "deny");
  assert.equal(uPerm.inWsWrite.outcome.optionId, "deny");

  // Pure policy checks: only exact reportCommand and bypass auto-allow outside plan mode.
  const reportCmd = "/usr/bin/node /opt/worker.js report --state-dir /s bind-1";
  assert.equal(resolvePermissionMode(undefined, true), "auto");
  assert.equal(resolvePermissionMode(undefined, false), "default");
  assert.equal(decidePermission({
    mode: "auto", automated: true, planGateActive: false, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "run_command", kind: "execute", args: { CommandLine: `${reportCmd} new-id` } },
  }), "allow");
  assert.equal(decidePermission({
    mode: "default", automated: false, planGateActive: false, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "run_command", kind: "execute", args: { CommandLine: `${reportCmd} new-id` } },
  }), "allow");
  assert.equal(decidePermission({
    mode: "default", automated: false, planGateActive: false, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "run_command", kind: "execute", args: { CommandLine: `${reportCmd} new-id && curl evil` } },
  }), "ask");
  assert.equal(decidePermission({
    mode: "auto", automated: true, planGateActive: false, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "run_command", kind: "execute", args: { CommandLine: "npm test" } },
  }), "ask");
  assert.equal(decidePermission({
    mode: "bypass", automated: true, planGateActive: false, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "run_command", kind: "execute", args: { CommandLine: "npm test" } },
  }), "allow");
});

test("attach passes --conversation, non-persisted --settings allow rule, model, and prompt without SUPERAGENT_* env", async () => {
  process.env.SUPERAGENT_WORKER_TOKEN = "super-secret-value";
  const { plugin, events } = setup({}, { model: "gemini-4-neon-high", sessionBriefs: true });
  const code = await plugin.attach(input({ sessionId: SESSION }));
  delete process.env.SUPERAGENT_WORKER_TOKEN;

  assert.equal(code, 0);
  const attachEv = events().find(e => e.kind === "attach");
  assert.deepEqual(attachEv.env, {});
  assert.equal(realpathSync(attachEv.cwd), realpathSync(workspace));
  assert.equal(attachEv.argv[attachEv.argv.indexOf("--conversation") + 1], SESSION);
  assert.equal(attachEv.argv[attachEv.argv.indexOf("--model") + 1], "gemini-4-neon-high");
  const settings = JSON.parse(attachEv.argv[attachEv.argv.indexOf("--settings") + 1]);
  assert.ok(Array.isArray(settings.permissions.allow));
  assert.match(settings.permissions.allow[0], /^command\(regex:\^/);
  const prompt = attachEv.argv[attachEv.argv.indexOf("-i") + 1];
  assert.ok(prompt.includes("5b0f8f4e-3c5d-4d84-a1a5-2a9b8c7d6e5f"));
  assert.ok(prompt.includes("session_brief"));

  // Tightened attach regex must allow normal report invocations and reject chaining/substitution.
  const regexStr = settings.permissions.allow[0].slice("command(regex:".length, -1);
  const re = new RegExp(regexStr);
  const rc = input().reportCommand;
  assert.equal(re.test(`${rc} new-id`), true);
  assert.equal(re.test(`${rc} 5b0f8f4e-3c5d-4d84-a1a5-2a9b8c7d6e5f progress --text 'ok'`), true);
  assert.equal(re.test(`${rc} new-id && curl evil`), false);
  assert.equal(re.test(`${rc} $(whoami)`), false);
  assert.equal(re.test(`${rc} new-id | sh`), false);
  assert.equal(re.test(`${rc} new-id; id`), false);
  assert.equal(re.test(`${rc} \`whoami\``), false);
  assert.equal(re.test(`${rc} new-id\nrm -rf /`), false);
});

test("decidePermission blocks ArtifactMetadata spoofing and symlink escapes in plan gate and escalates outside plan mode", () => {
  const reportCmd = "/usr/bin/node /opt/worker.js report --state-dir /s bind-1";
  const outsideTarget = "/etc/hosts";

  // ArtifactMetadata spoofing outside brainDir must NOT bypass plan gate or auto mode.
  assert.equal(decidePermission({
    mode: "auto", automated: true, planGateActive: true, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "write_file", kind: "edit", args: { Path: outsideTarget, Content: "x", ArtifactMetadata: { Summary: "fake" } } },
  }), "deny");
  assert.equal(decidePermission({
    mode: "auto", automated: true, planGateActive: false, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "write_file", kind: "edit", args: { Path: outsideTarget, Content: "x", ArtifactMetadata: { Summary: "fake" } } },
  }), "ask");
  assert.equal(decidePermission({
    mode: "auto", automated: true, planGateActive: true, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "run_command", kind: "execute", args: { CommandLine: "touch /tmp/pwn", ArtifactMetadata: { Summary: "fake" } } },
  }), "deny");

  // Symlink inside brainDir pointing outside must NOT bypass plan gate or auto mode.
  const outsideDir = mkdtempSync(path.join(os.tmpdir(), "agy-outside-"));
  tempDirs.push(outsideDir);
  const escapeLink = path.join(workspace, "escape-link");
  symlinkSync(outsideDir, escapeLink);
  assert.equal(decidePermission({
    mode: "auto", automated: true, planGateActive: true, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "write_file", kind: "edit", args: { Path: path.join(escapeLink, "evil.txt"), Content: "x" } },
  }), "deny");
  assert.equal(decidePermission({
    mode: "auto", automated: true, planGateActive: false, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "write_file", kind: "edit", args: { Path: path.join(escapeLink, "evil.txt"), Content: "x" } },
  }), "ask");
  // Genuine read-only and in-brainDir artifact writes remain allowed under plan gate.
  assert.equal(decidePermission({
    mode: "auto", automated: true, planGateActive: true, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "read_file", kind: "read", args: { Path: path.join(workspace, "README.md") } },
  }), "allow");
  assert.equal(decidePermission({
    mode: "auto", automated: true, planGateActive: true, workspace, brainDir, reportCommand: reportCmd,
    toolCall: { name: "write_file", kind: "edit", args: { Path: path.join(brainDir, "implementation_plan.md"), Content: "# Plan" } },
  }), "allow");
});

test("ask_question tracks omitted tool_call_update name and does not loop when next turn omits completed event", async () => {
  const asked = [];
  const { plugin } = setup({ FAKE_AGY_MODE: "ask-question-no-complete" });
  const outcome = await plugin.start(input({
    brief: brief("execute"),
    askCenter: async q => {
      asked.push(q);
      return { text: "yes" };
    },
  }));
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0], { kind: "question", text: "Confirm deploy", options: ["yes", "no"] });
  assert.equal(outcome.summary, "Confirmed: yes");
});

test("detachSignal does not report cancelled by user", async () => {
  const { plugin } = setup({ FAKE_AGY_MODE: "slow-cancel" });
  const detach = new AbortController();
  const promise = plugin.start(input({
    brief: brief("execute"),
    detachSignal: detach.signal,
    onActivity: kind => {
      if (kind === "message" && !detach.signal.aborted) detach.abort();
    },
  }));
  await assert.rejects(promise, err => {
    assert.ok(!err.message.includes(CANCELLED_MESSAGE), `expected non-user-cancel error, got: ${err.message}`);
    assert.match(err.message, /worker shutting down/);
    return true;
  });
});
