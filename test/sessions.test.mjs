import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgyPlugin, summarizeTranscriptLine, unwrapUserInput } from "../dist/index.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agy.mjs");
const root = mkdtempSync(path.join(os.tmpdir(), "agy-sessions-test-"));
const appDataDir = path.join(root, "app-data");
const wsA = path.join(realpathSync(root), "ws-a");
const wsB = path.join(realpathSync(root), "ws-b");
mkdirSync(wsA, { recursive: true });
mkdirSync(wsB, { recursive: true });

// Create a non-tmp fake workspace path by pointing to current package parent.
const realNonTmpWs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SID_1 = "11111111-1111-4111-8111-111111111111";
const SID_2 = "22222222-2222-4222-8222-222222222222";
const SID_3 = "33333333-3333-4333-8333-333333333333";

function writeTranscript(sessionId, lines, filename = "transcript_full.jsonl") {
  const dir = path.join(appDataDir, "brain", sessionId, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, filename), lines.map(l => JSON.stringify(l)).join("\n") + "\n", "utf8");
}

after(() => {
  rmSync(root, { recursive: true, force: true });
  delete process.env.FAKE_AGY_SESSIONS;
  delete process.env.FAKE_AGY_REPLAY;
});

function setup(sessions, replay = []) {
  process.env.FAKE_AGY_SESSIONS = JSON.stringify(sessions);
  process.env.FAKE_AGY_REPLAY = JSON.stringify(replay);
  return createAgyPlugin({ command: process.execPath, prefixArgs: [fake], appDataDir });
}

test("unwrapUserInput and summarizeTranscriptLine parse Antigravity transcript entries", () => {
  assert.equal(
    unwrapUserInput("<USER_REQUEST>\nFix login\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>"),
    "Fix login",
  );
  assert.deepEqual(
    summarizeTranscriptLine({ type: "USER_INPUT", content: "<USER_REQUEST>hello</USER_REQUEST>" }),
    ["[user] hello"],
  );
  assert.deepEqual(
    summarizeTranscriptLine({ type: "PLANNER_RESPONSE", content: "Checking", tool_calls: [{ name: "run_command" }] }),
    ["[assistant:commentary] Checking", "[tool: run_command]"],
  );
  assert.deepEqual(
    summarizeTranscriptLine({ type: "PLANNER_RESPONSE", content: "Done." }),
    ["[assistant:final_answer] Done."],
  );
  assert.deepEqual(summarizeTranscriptLine({ type: "GENERIC", content: "ok" }), ["[tool_result]"]);
  assert.deepEqual(summarizeTranscriptLine({ type: "CHECKPOINT", content: "summary" }), ["[context compacted]"]);
  assert.deepEqual(summarizeTranscriptLine({ type: "SYSTEM_MESSAGE", content: "sys" }), []);
});

test("discovery excludes a temporary directory through both its real path and aliases", async t => {
  const base = mkdtempSync(path.join(realNonTmpWs, ".agy-temp-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const temp = path.join(base, "temp");
  const project = path.join(temp, "project");
  const sibling = path.join(base, "temp-project");
  const alias = path.join(base, "alias");
  mkdirSync(project, { recursive: true });
  mkdirSync(sibling);
  symlinkSync(temp, alias, "junction");
  symlinkSync(project, path.join(base, "linked"), "junction");
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = alias;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  const plugin = setup([
    { sessionId: SID_1, cwd: project },
    { sessionId: SID_2, cwd: path.join(base, "linked") },
    { sessionId: SID_3, cwd: sibling },
  ]);
  t.after(() => plugin.close());
  assert.deepEqual(await plugin.sessions.discoverWorkspaces(), [sibling]);
});

test("ACP discovery leaves Documents/Codex to Codex without hiding similarly named projects", async t => {
  const base = mkdtempSync(path.join(realNonTmpWs, ".agy-projects-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const scratch = path.join(base, "Documents", "Codex");
  const chat = path.join(scratch, "2026-09-10", "new-chat", "work");
  const repo = path.join(base, "Documents", "Codex-tools");
  const alias = path.join(base, "linked");
  mkdirSync(chat, { recursive: true });
  mkdirSync(repo, { recursive: true });
  symlinkSync(chat, alias, "junction");
  const plugin = setup([
    { sessionId: SID_1, cwd: scratch },
    { sessionId: SID_2, cwd: chat },
    { sessionId: SID_3, cwd: repo },
    { sessionId: "44444444-4444-4444-8444-444444444444", cwd: alias },
  ]);
  t.after(() => plugin.close());
  assert.deepEqual(await plugin.sessions.discoverWorkspaces(), [repo]);
});

test("list, discoverWorkspaces, read pagination, tail, secret redaction, and ownership gate", async () => {
  writeTranscript(SID_1, [
    { type: "USER_INPUT", content: "<USER_REQUEST>first prompt with Bearer sk-secret-12345678901234</USER_REQUEST>" },
    { type: "PLANNER_RESPONSE", content: "looking", tool_calls: [{ name: "read_file" }] },
    { type: "GENERIC", content: "file content" },
    { type: "CHECKPOINT", content: "# Resuming from a compaction\nSummary body here" },
    { type: "USER_INPUT", content: "<USER_REQUEST>second prompt</USER_REQUEST>" },
    { type: "PLANNER_RESPONSE", content: "final reply for search" },
  ]);

  const plugin = setup([
    { sessionId: SID_1, cwd: wsA, title: "Token sk-secret-12345678901234", updatedAt: "2026-12-20T10:00:00Z" },
    { sessionId: SID_2, cwd: wsB, title: "Other ws", updatedAt: "2026-12-20T11:00:00Z" },
    { sessionId: SID_3, cwd: realNonTmpWs, title: "Real ws", updatedAt: "2026-12-20T12:00:00Z" },
  ]);

  try {
    const listed = await plugin.sessions.list(wsA);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].sessionId, SID_1);
    assert.ok(!listed[0].title.includes("sk-secret-"));
    assert.ok(listed[0].sizeBytes > 0);
    assert.equal(listed[0].resumable, true);

    const discovered = await plugin.sessions.discoverWorkspaces();
    assert.deepEqual(discovered, [realNonTmpWs]);

    // Ownership check rejects cross-workspace read/outline.
    await assert.rejects(plugin.sessions.read(wsA, SID_2), /does not belong to this workspace/);
    await assert.rejects(plugin.sessions.outline(wsA, SID_2), /does not belong to this workspace/);

    // Forward byte pagination.
    const page1 = await plugin.sessions.read(wsA, SID_1, { offsetBytes: 0, limitBytes: 90 });
    assert.equal(page1.sourceFormat, "agy-jsonl");
    assert.equal(page1.offsetUnit, "bytes");
    assert.equal(page1.truncated, true);
    assert.ok(!page1.excerpt.includes("sk-secret-"));
    assert.ok(page1.servedBytes <= 90);
    assert.ok(page1.nextOffsetBytes > 0);

    const page2 = await plugin.sessions.read(wsA, SID_1, { offsetBytes: page1.nextOffsetBytes, limitBytes: 65536 });
    assert.equal(page2.truncated, false);
    assert.ok(page2.excerpt.includes("final reply for search"));

    // Tail mode.
    const tail = await plugin.sessions.read(wsA, SID_1, { tail: true, limitBytes: 120 });
    assert.equal(tail.sourceFormat, "agy-jsonl");
    assert.equal(tail.offsetUnit, "bytes");
    assert.ok(tail.excerpt.includes("final reply for search"));

    // Outline with onAnswer callback.
    const answers = [];
    const outline = await plugin.sessions.outline(wsA, SID_1, { onAnswer: text => answers.push(text) });
    assert.equal(outline.sessionId, SID_1);
    assert.equal(outline.userTurns, 2);
    assert.equal(outline.fromCenter, false);
    assert.ok(!outline.firstPrompt.includes("sk-secret-"));
    assert.deepEqual(outline.recentPrompts, ["second prompt"]);
    assert.equal(outline.compactSummary, "Summary body here");
    assert.deepEqual(answers, ["[assistant:final_answer] final reply for search"]);
  } finally {
    await plugin.close();
  }
});

test("read and outline fall back to ACP session/load when transcript file is absent", async () => {
  const plugin = setup(
    [{ sessionId: SID_2, cwd: wsB, title: "Loaded via ACP", updatedAt: "2026-12-20T11:00:00Z" }],
    [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: '{"source":"center","goal":"hi"}' } },
      { sessionUpdate: "tool_call", name: "read_file" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all done from load" } },
    ],
  );
  try {
    const res = await plugin.sessions.read(wsB, SID_2, { offsetBytes: 0, limitBytes: 65536 });
    assert.equal(res.sourceFormat, "agy-acp-items");
    assert.equal(res.offsetUnit, "items");
    assert.equal(res.totalBytes, 3);
    assert.ok(res.excerpt.includes("[user]"));
    assert.ok(res.excerpt.includes("[tool: read_file]"));
    assert.ok(res.excerpt.includes("[assistant] all done from load"));

    const outline = await plugin.sessions.outline(wsB, SID_2);
    assert.equal(outline.fromCenter, true);
    assert.equal(outline.userTurns, 1);
    assert.equal(outline.aiTitle, "Loaded via ACP");
  } finally {
    await plugin.close();
  }
});

test("projectDocs reads README, GEMINI.md, AGENTS.md, manifest, and .agents doc", async () => {
  const ws = path.join(root, "docs-ws");
  mkdirSync(path.join(ws, ".agents"), { recursive: true });
  writeFileSync(path.join(ws, "README.md"), "# Demo");
  writeFileSync(path.join(ws, "GEMINI.md"), "rules");
  writeFileSync(path.join(ws, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node" } }));
  writeFileSync(path.join(ws, ".agents", "instructions.md"), "nested");

  const plugin = setup([]);
  try {
    const docs = await plugin.sessions.projectDocs(ws);
    const paths = docs.files.map(f => f.path);
    assert.ok(paths.includes("README.md"));
    assert.ok(paths.includes("GEMINI.md"));
    assert.ok(paths.includes("package.json"));
    assert.ok(paths.includes(".agents/instructions.md"));
  } finally {
    await plugin.close();
  }
});

test("quota parses agy usage --json groups, windows, reset times, and exhausted buckets", async () => {
  const plugin = setup([]);
  try {
    const quotas = await plugin.quota();
    assert.equal(quotas.length, 2);
    assert.equal(quotas[0].limitId, "gemini");
    assert.equal(quotas[0].label, "Gemini Models");
    assert.equal(quotas[0].primary.remainingPercent, 4);
    assert.equal(quotas[0].primary.usedPercent, 96);
    assert.equal(quotas[0].primary.windowMinutes, 300);
    assert.equal(quotas[0].primary.resetsAt, "2026-12-20T17:21:07Z");
    assert.equal(quotas[0].secondary.remainingPercent, 75.5);
    assert.equal(quotas[0].secondary.windowMinutes, 10080);
    assert.equal(quotas[0].usageAllowed, true);
    assert.equal(quotas[0].limitReached, null);

    assert.equal(quotas[1].limitId, "3p");
    assert.equal(quotas[1].primary.remainingPercent, 0);
    assert.equal(quotas[1].primary.resetsAt, null);
    assert.equal(quotas[1].usageAllowed, false);
    assert.equal(quotas[1].limitReached, "3p-5h");
  } finally {
    await plugin.close();
  }
});

test("read pagination handles CRLF and multi-summary lines without drift or duplication", async () => {
  const SID_CRLF = "44444444-4444-4444-8444-444444444444";
  const dir = path.join(appDataDir, "brain", SID_CRLF, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "USER_INPUT", content: "<USER_REQUEST>start crlf</USER_REQUEST>" },
    { type: "PLANNER_RESPONSE", content: "working now", tool_calls: [{ name: "read_file" }, { name: "grep_search" }] },
    { type: "PLANNER_RESPONSE", content: "end crlf" },
  ];
  writeFileSync(path.join(dir, "transcript_full.jsonl"), lines.map(l => JSON.stringify(l)).join("\r\n") + "\r\n", "utf8");

  const plugin = setup([{ sessionId: SID_CRLF, cwd: wsA, title: "CRLF test", updatedAt: "2026-12-20T10:00:00Z" }]);
  try {
    const pages = [];
    let offset = 0;
    let truncated = true;
    while (truncated) {
      // Line 2 expands to ~72 bytes: fits on a fresh 80-byte page, overflows behind line 1.
      const page = await plugin.sessions.read(wsA, SID_CRLF, { offsetBytes: offset, limitBytes: 80 });
      pages.push(page.excerpt);
      truncated = page.truncated;
      assert.ok(!truncated || page.nextOffsetBytes > offset, "pagination must advance");
      offset = page.nextOffsetBytes;
    }
    assert.equal(pages.length, 3);
    const combined = pages.join("\n").split("\n").filter(Boolean);
    assert.deepEqual(combined, [
      "[user] start crlf",
      "[assistant:commentary] working now",
      "[tool: read_file]",
      "[tool: grep_search]",
      "[assistant:final_answer] end crlf",
    ]);
  } finally {
    await plugin.close();
  }
});

test("listAgySessions falls back when workspace is accessed via symlink", async () => {
  const linkWs = path.join(root, "ws-a-link");
  symlinkSync(wsA, linkWs);
  const plugin = setup([{ sessionId: SID_1, cwd: wsA, title: "Symlinked", updatedAt: "2026-12-20T10:00:00Z" }]);
  try {
    const listed = await plugin.sessions.list(linkWs);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].sessionId, SID_1);
  } finally {
    await plugin.close();
  }
});

test("concurrent ACP session/load fallback shares single-flight replay without duplicating items", async () => {
  const SID_CONC = "55555555-5555-4555-8555-555555555555";
  process.env.FAKE_AGY_REPLAY_DELAY_MS = "40";
  const plugin = setup(
    [{ sessionId: SID_CONC, cwd: wsB, title: "Concurrent", updatedAt: "2026-12-20T11:00:00Z" }],
    [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "<USER_REQUEST>hello</USER_REQUEST>" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } },
    ],
  );
  try {
    const [r1, r2] = await Promise.all([
      plugin.sessions.read(wsB, SID_CONC, { offsetBytes: 0, limitBytes: 65536 }),
      plugin.sessions.read(wsB, SID_CONC, { offsetBytes: 0, limitBytes: 65536 }),
    ]);
    assert.equal(r1.excerpt, "[user] hello\n[assistant] world");
    assert.equal(r2.excerpt, "[user] hello\n[assistant] world");
  } finally {
    delete process.env.FAKE_AGY_REPLAY_DELAY_MS;
    await plugin.close();
  }
});
