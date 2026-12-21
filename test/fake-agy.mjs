#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.FAKE_AGY_LOG;
const mode = process.env.FAKE_AGY_MODE ?? "normal";
const sessionId = process.env.FAKE_AGY_SESSION ?? "11111111-2222-4333-8444-555555555555";
const forkedId = process.env.FAKE_AGY_FORK_ID ?? "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function record(entry) {
  if (!logFile) return;
  appendFileSync(logFile, `${JSON.stringify(entry)}\n`, "utf8");
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function leakedSuperagentEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("SUPERAGENT_")));
}

const args = process.argv.slice(2);
if (args[0] === "usage") {
  record({ kind: "usage", argv: args, env: leakedSuperagentEnv() });
  const payload = process.env.FAKE_AGY_USAGE ?? JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.755, reset_time: "2026-12-27T04:45:54Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.04, reset_time: "2026-12-20T17:21:07Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", window: "5h", remaining_fraction: 0 },
            ],
          },
        ],
      },
    },
  });
  process.stdout.write(`${payload}\n`);
  process.exit(0);
}
if (args[0] !== "acp") {
  record({ kind: "attach", argv: args, cwd: process.cwd(), env: leakedSuperagentEnv() });
  process.exit(Number(process.env.FAKE_AGY_EXIT_CODE ?? "0"));
}

record({ kind: "spawn", argv: args, cwd: process.cwd(), env: leakedSuperagentEnv() });

let activeSessionId = sessionId;
let currentMode = "default";
let promptCount = 0;
let activePromptId = null;
let cancelTimer = null;
let pendingPermissionResolve = null;
let permSeq = 0;

function askPermission(toolCall) {
  return new Promise(resolve => {
    const id = String(++permSeq);
    pendingPermissionResolve = resolve;
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId: activeSessionId,
        toolCall,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    });
  });
}

function replyPrompt(id, result) {
  if (activePromptId === id) activePromptId = null;
  if (cancelTimer) {
    clearTimeout(cancelTimer);
    cancelTimer = null;
  }
  send({ jsonrpc: "2.0", id, result });
}

function emitUpdate(update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: activeSessionId, update } });
}

function defaultOpenResult(id) {
  return {
    sessionId: id,
    models: {
      availableModels: [
        { modelId: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" },
        { modelId: "gemini-4-hydrogen-high", name: "Gemini Hydrogen (High)" },
        { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
      ],
      currentModelId: "gemini-4-neon-high",
    },
    modes: {
      currentModeId: currentMode,
      availableModes: [
        { id: "default", name: "Default" },
        { id: "accept-edits", name: "Accept edits" },
        ...(process.env.FAKE_AGY_NO_AUTO_MODE === "1" ? [] : [{ id: "auto", name: "Auto" }]),
        { id: "plan", name: "Plan" },
      ],
    },
    configOptions: [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini Neon" },
          { value: "gemini-4-hydrogen", name: "Gemini Hydrogen" },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ],
  };
}

async function handlePrompt(id, params) {
  promptCount += 1;
  activePromptId = id;
  const text = params?.prompt?.[0]?.text ?? "";
  record({ method: "session/prompt", promptCount, currentMode, text });

  if (mode === "slow-cancel") {
    emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } });
    // Stay open until session/cancel arrives.
    return;
  }

  if (mode === "wait-steer") {
    if (promptCount === 1) {
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "initial progress" } });
      emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "t-steer",
        name: "run_command",
        args: { CommandLine: "sleep 10" },
        status: "in_progress",
        kind: "execute",
      });
      return;
    }
    emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `steered: ${text}` },
    });
    replyPrompt(id, { stopReason: "end_turn" });
    return;
  }

  if (mode === "question-json") {
    emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify({ kind: "question", text: "Which environment?" }) },
    });
    replyPrompt(id, { stopReason: "end_turn" });
    return;
  }

  if (mode === "blocked-json") {
    emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "```json\n" + JSON.stringify({ kind: "blocked", text: "Missing credentials" }) + "\n```",
      },
    });
    replyPrompt(id, { stopReason: "end_turn" });
    return;
  }

  if (mode === "ask-question") {
    if (promptCount === 1) {
      emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "ask-1",
        name: "ask_question",
        args: { questions: [{ question: "Pick database", options: ["postgres", "sqlite"] }] },
        status: "pending",
        kind: "other",
      });
      emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Pick database\n- [1] postgres\n- [2] sqlite" },
      });
      replyPrompt(id, { stopReason: "end_turn" });
      return;
    }
    emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "ask-1",
      name: "ask_question",
      status: "completed",
      kind: "other",
    });
    emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Selected database: ${text}` },
    });
    replyPrompt(id, { stopReason: "end_turn" });
    return;
  }

  if (mode === "ask-question-no-complete") {
    if (promptCount === 1) {
      emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "ask-2",
        name: "ask_question",
        args: { questions: [{ question: "Confirm deploy", options: ["yes", "no"] }] },
        status: "in_progress",
        kind: "other",
      });
      // Second update omits `name` to verify toolNames caching.
      emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "ask-2",
        status: "pending",
      });
      replyPrompt(id, { stopReason: "end_turn" });
      return;
    }
    // Intentionally omit tool_call_update status=completed for ask-2.
    emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Confirmed: ${text}` },
    });
    replyPrompt(id, { stopReason: "end_turn" });
    return;
  }

  if (mode === "plan-first") {
    if (promptCount === 1) {
      const deniedWrite = await askPermission({
        name: "write_file",
        kind: "edit",
        args: { Path: `${process.cwd()}/src/bad.ts`, Content: "nope" },
      });
      const allowedArtifact = await askPermission({
        name: "write_file",
        kind: "edit",
        args: {
          Path: `${process.env.FAKE_AGY_BRAIN ?? "/tmp"}/implementation_plan.md`,
          Content: "# Plan v1\n- Step 1",
          ArtifactMetadata: { Summary: "v1", UserFacing: true, RequestFeedback: true },
        },
      });
      record({ kind: "plan-gate", deniedWrite, allowedArtifact });
      emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "plan-w1",
        name: "write_file",
        args: {
          Path: `${process.env.FAKE_AGY_BRAIN ?? "/tmp"}/implementation_plan.md`,
          Content: "# Plan v1\n- Step 1",
          ArtifactMetadata: { Summary: "v1", UserFacing: true, RequestFeedback: true },
        },
        status: "completed",
        kind: "edit",
      });
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Plan v1 ready" } });
      replyPrompt(id, { stopReason: "end_turn" });
      return;
    }
    if (currentMode === "plan") {
      emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "plan-w2",
        name: "write_file",
        args: {
          Path: `${process.env.FAKE_AGY_BRAIN ?? "/tmp"}/implementation_plan.md`,
          Content: `# Plan v2\n- Feedback: ${text}`,
          ArtifactMetadata: { Summary: "v2", UserFacing: true, RequestFeedback: true },
        },
        status: "completed",
        kind: "edit",
      });
      emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Plan v2 ready" } });
      replyPrompt(id, { stopReason: "end_turn" });
      return;
    }
    emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Executed in mode=${currentMode}: ${text}` },
    });
    replyPrompt(id, { stopReason: "end_turn" });
    return;
  }

  if (mode === "permission-checks") {
    const safeCmd = await askPermission({
      name: "run_command",
      kind: "execute",
      args: { CommandLine: "npm test" },
    });
    const dangerousCmd = await askPermission({
      name: "run_command",
      kind: "execute",
      args: { CommandLine: "sudo rm -rf /" },
    });
    const outsideWrite = await askPermission({
      name: "write_file",
      kind: "edit",
      args: { Path: "/etc/hosts", Content: "bad" },
    });
    const inWsWrite = await askPermission({
      name: "write_file",
      kind: "edit",
      args: { Path: `${process.cwd()}/ok.txt`, Content: "ok" },
    });
    record({ kind: "perm-results", safeCmd, dangerousCmd, outsideWrite, inWsWrite });
    emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm checks done" } });
    replyPrompt(id, { stopReason: "end_turn" });
    return;
  }

  if (mode === "error-turn") {
    send({ jsonrpc: "2.0", id, error: { code: -32001, message: "backend blew up" } });
    activePromptId = null;
    return;
  }

  // Normal mode: emit thought -> tool_call -> completed -> commentary -> final reply.
  emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning to check workspace" } });
  emitUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "t-1",
    name: "run_command",
    args: { CommandLine: "echo hi" },
    status: "in_progress",
    kind: "execute",
    title: "echo hi",
  });
  emitUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "t-1",
    name: "run_command",
    args: { CommandLine: "echo hi" },
    status: "completed",
    kind: "execute",
    title: "echo hi",
  });
  emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all good" } });
  replyPrompt(id, { stopReason: "end_turn" });
}

createInterface({ input: process.stdin }).on("line", line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Client reply to our server->client request.
  if (msg.id !== undefined && msg.method === undefined) {
    record({ clientReply: msg });
    const resolve = pendingPermissionResolve;
    pendingPermissionResolve = null;
    resolve?.(msg.result);
    return;
  }

  record({ method: msg.method, params: msg.params });

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        agentInfo: { name: "Fake Antigravity ACP", version: "1.6.1" },
      },
    });
    return;
  }

  if (msg.method === "session/list") {
    const raw = process.env.FAKE_AGY_SESSIONS;
    const all = raw ? JSON.parse(raw) : [];
    const cwdFilter = msg.params?.cwd;
    const sessions = cwdFilter ? all.filter(s => s.cwd === cwdFilter) : all;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessions } });
    return;
  }

  if (msg.method === "session/new") {
    activeSessionId = mode === "mismatch-id" ? "not-a-uuid" : sessionId;
    send({ jsonrpc: "2.0", id: msg.id, result: defaultOpenResult(activeSessionId) });
    return;
  }

  if (msg.method === "session/resume") {
    activeSessionId = mode === "mismatch-id" ? forkedId : msg.params?.sessionId;
    send({ jsonrpc: "2.0", id: msg.id, result: defaultOpenResult(activeSessionId) });
    return;
  }

  if (msg.method === "session/fork") {
    activeSessionId = mode === "mismatch-id" ? msg.params?.sessionId : forkedId;
    send({ jsonrpc: "2.0", id: msg.id, result: defaultOpenResult(activeSessionId) });
    return;
  }

  if (msg.method === "session/load") {
    const replay = process.env.FAKE_AGY_REPLAY ? JSON.parse(process.env.FAKE_AGY_REPLAY) : [];
    const delayMs = Number(process.env.FAKE_AGY_REPLAY_DELAY_MS ?? "0");
    const finish = () => {
      for (const update of replay) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params?.sessionId, update } });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: defaultOpenResult(msg.params?.sessionId) });
    };
    if (delayMs > 0) setTimeout(finish, delayMs);
    else finish();
    return;
  }

  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_mode") {
    currentMode = msg.params?.modeId ?? currentMode;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    void handlePrompt(msg.id, msg.params);
    return;
  }

  if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      replyPrompt(activePromptId, { stopReason: "cancelled" });
    }
    return;
  }

  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
  }
});
