import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpClient, type AcpClient, type AcpClientOptions } from "./acp-client.js";
import { readProjectDocs, type ProjectDocs } from "./project-docs.js";
import {
  defaultAppDataDir, discoverAgyWorkspaces, listAgySessions, outlineAgySession, readAgyQuota, readAgySession,
  type AgyQuota, type SessionListEntry, type SessionOutline, type SessionReadResult,
} from "./sessions.js";
import { childEnv, clip, escapeRegExp, sameWorkspacePath, sanitizeSecrets, spawnExecutable, truncateUtf8Bytes, UUID_PATTERN } from "./util.js";

export { createAcpClient, AcpError } from "./acp-client.js";
export type { AcpClient, AcpClientOptions, AcpInitializeResult } from "./acp-client.js";
export {
  defaultAppDataDir, discoverAgyWorkspaces, listAgySessions, outlineAgySession, parseAgyUsageJson, readAgyQuota, readAgySession,
  summarizeTranscriptLine, unwrapUserInput, SESSION_READ_MAX_BYTES,
  OUTLINE_PROMPT_CHARS, OUTLINE_RECENT_PROMPTS, OUTLINE_COMPACT_CHARS,
} from "./sessions.js";
export type { AgyQuota, AgyQuotaWindow, SessionListEntry, SessionOutline, SessionReadResult } from "./sessions.js";
export { readProjectDocs } from "./project-docs.js";
export type { ProjectDoc, ProjectDocs } from "./project-docs.js";
export { sanitizeSecrets } from "./util.js";

export type AgyOperation = "execute" | "review" | "test" | "reply";
export type AgyPermissionMode = "auto" | "accept-edits" | "default" | "bypass";

const PERMISSION_MODES: readonly AgyPermissionMode[] = ["auto", "accept-edits", "default", "bypass"];
const READ_ONLY_KINDS = new Set(["read", "search", "think", "fetch"]);
const READ_ONLY_TOOLS = new Set([
  "read_file", "list_dir", "find_by_name", "grep_search", "search_web", "read_url_content",
  "ask_question", "view_file", "view_file_outline", "view_code_item",
]);
const FILE_WRITE_TOOLS = new Set([
  "write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content",
]);

export interface AgyTaskBrief {
  operation: AgyOperation;
  scope: string;
  completion: string;
  evidence: string;
  workspace?: string;
  /** Plan first; execution waits for center approval before switching out of plan mode. */
  planFirst?: true;
}

/** A question the running native turn asks the center (mirrors Worker NativeQuestion). */
export interface AgyNativeQuestion {
  kind: "question" | "plan_approval";
  text: string;
  options?: string[];
}

/** The center's reply to a mid-turn question (mirrors Worker NativeAnswer). */
export interface AgyNativeAnswer {
  text: string;
  approved?: boolean;
}

export interface AgyRunInput {
  workspace: string;
  taskId: string;
  bindingId: string;
  reportCommand: string;
  goal: string;
  title?: string;
  brief?: AgyTaskBrief;
  /** Required for resume, fork, and attach. Ignored/omitted for start (agy assigns UUID). */
  sessionId?: string;
  onNativeStarted?: (sessionId: string) => void;
  onActivity?: (kind: "tool" | "message" | "event" | "result") => void;
  onProgress?: (entry: { kind: "commentary" | "tools" | "status"; text: string; count?: number }) => void;
  onActiveTool?: (toolName: string | null) => void;
  onRuntimeMeta?: (meta: Record<string, unknown>) => void;
  registerSteer?: (handler: (message: string) => Promise<void>) => void;
  askCenter?: (question: AgyNativeQuestion) => Promise<AgyNativeAnswer | null>;
  signal?: AbortSignal;
  detachSignal?: AbortSignal;
}

export interface AgyRunOutcome {
  sessionId: string;
  summary: string;
  report?: { kind: "question" | "blocked"; text: string };
}

export interface AgySessionContext {
  list(workspace: string): Promise<SessionListEntry[]>;
  read(workspace: string, sessionId: string, options?: { offsetBytes?: number; limitBytes?: number; tail?: boolean }): Promise<SessionReadResult>;
  discoverWorkspaces(): Promise<string[]>;
  outline(workspace: string, sessionId: string, options?: { onAnswer?(text: string): void }): Promise<SessionOutline>;
  projectDocs(workspace: string): Promise<ProjectDocs>;
}

export interface PluginAppearance {
  color: string;
  icon: string;
}

// Official Google Antigravity rainbow arch mark (from antigravity.google/favicon.svg, transparent background, minified).
const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="12 16 88 84" fill="none"><path d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z" fill="#3186FF"/><mask id="m" style="mask-type:alpha" maskUnits="userSpaceOnUse" x="13" y="18" width="85" height="78"><path d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z" fill="#000"/></mask><g mask="url(#m)"><g filter="url(#f0)"><ellipse cx="22.8" cy="26.8" rx="22.8" ry="26.8" transform="matrix(-0.113 0.994 -0.994 -0.113 66.2 -15.5)" fill="#FFE432"/></g><g filter="url(#f1)"><ellipse cx="96.5" cy="35.1" rx="29.5" ry="30.1" transform="rotate(76.9 96.5 35.1)" fill="#FC413D"/></g><g filter="url(#f2)"><ellipse cx="9" cy="41.7" rx="30.8" ry="39.9" transform="rotate(74.1 9 41.7)" fill="#00B95C"/></g><g filter="url(#f3)"><ellipse cx="11.2" cy="42.9" rx="30.2" ry="33.3" transform="rotate(45.6 11.2 42.9)" fill="#00B95C"/></g><g filter="url(#f4)"><ellipse cx="75.8" cy="104.8" rx="29" ry="27.9" transform="rotate(76.9 75.8 104.8)" fill="#3186FF"/></g><g filter="url(#f5)"><ellipse cx="33.6" cy="35.4" rx="33.6" ry="35.4" transform="matrix(-0.41 0.912 -0.912 -0.41 101.3 -15.2)" fill="#FBBC04"/></g><g filter="url(#f6)"><path d="M2.6 149.7C-15.8 142.5 15.6 83.1 23.4 63.2C31.2 43.3 52.5 33 70.8 40.3C89.2 47.5 111 87.2 103.2 107.1C95.4 127 20.9 156.9 2.6 149.7Z" fill="#3186FF"/></g><g filter="url(#f7)"><path d="M113.9 75.8C109 81.6 96.2 78.6 85.3 69.3C74.3 59.9 69.5 47.7 74.4 41.9C79.3 36.2 92.2 39.1 103.1 48.5C114 57.8 118.9 70.1 113.9 75.8Z" fill="#749BFF"/></g><g filter="url(#f8)"><ellipse cx="92.6" cy="23.8" rx="44.2" ry="27.5" transform="rotate(34.1 92.6 23.8)" fill="#FC413D"/></g><g filter="url(#f9)"><ellipse cx="23.5" cy="29.6" rx="23.7" ry="13.8" transform="rotate(112.5 23.5 29.6)" fill="#FFEE48"/></g></g><defs><filter id="f0" x="2.5" y="-26.5" width="69.1" height="61.3" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="3.9"/></filter><filter id="f1" x="28.8" y="-32" width="135.5" height="134.3" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="18.8"/></filter><filter id="f2" x="-62.3" y="-21.9" width="142.6" height="127.2" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="16"/></filter><filter id="f3" x="-52.6" y="-20.8" width="127.6" height="127.5" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="16"/></filter><filter id="f4" x="17.4" y="45.5" width="116.8" height="118.7" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="15.2"/></filter><filter id="f5" x="-7.4" y="-60.5" width="125.3" height="122.9" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="13.8"/></filter><filter id="f6" x="-27.7" y="13.4" width="157.1" height="162" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="12.3"/></filter><filter id="f7" x="50.5" y="17" width="87.4" height="83.8" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="11"/></filter><filter id="f8" x="34.3" y="-28.5" width="116.7" height="104.5" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="9.3"/></filter><filter id="f9" x="-15.2" y="-15.9" width="77.3" height="91.1" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="11.5"/></filter></defs></svg>';
export const APPEARANCE: PluginAppearance = {
  color: "#3186FF",
  icon: `data:image/svg+xml;base64,${Buffer.from(ICON_SVG).toString("base64")}`,
};

export interface AgyPlugin {
  id: "agy";
  label: string;
  capabilities: string[];
  appearance: PluginAppearance;
  sessions: AgySessionContext;
  quota(): Promise<AgyQuota[]>;
  start(input: AgyRunInput): Promise<AgyRunOutcome>;
  resume(input: AgyRunInput): Promise<AgyRunOutcome>;
  fork(input: AgyRunInput): Promise<AgyRunOutcome>;
  attach(input: AgyRunInput): Promise<number>;
  close(): Promise<void>;
}

export interface AgyPluginOptions {
  command?: string;
  model?: string;
  permissionMode?: AgyPermissionMode;
  sandbox?: boolean;
  sessionBriefs?: boolean;
  /** Extra arguments placed before `acp` / CLI flags (tests use this for fake-agy). */
  prefixArgs?: string[];
  appDataDir?: string;
  acp?: Omit<AcpClientOptions, "command" | "prefixArgs">;
  /** Optional idle timeout per turn. Disabled by default (Worker lease supervises long runs). */
  idleTimeoutMs?: number;
  cancelGraceMs?: number;
}

export const CANCELLED_MESSAGE = "cancelled by user";
const CANCEL_GRACE_MS = 3_000;
const DECLINE_RE = /拒绝|不同意|取消|deny|decline|reject|cancel|\bno\b/i;
const ACCEPT_RE = /允许|同意|批准|allow|approve|\byes\b/i;
const SHELL_META_RE = /[;&|`\n\r<>]|\$\(/;

function cancelledError(): Error {
  return new Error(CANCELLED_MESSAGE);
}

function isDeclineReply(text: string): boolean {
  return DECLINE_RE.test(text) && !ACCEPT_RE.test(text);
}

export function resolvePermissionMode(explicit?: string, automated = true): AgyPermissionMode {
  const candidate = (explicit ?? process.env.SUPERAGENT_AGY_PERMISSION_MODE ?? "").trim().toLowerCase();
  if ((PERMISSION_MODES as readonly string[]).includes(candidate)) {
    return candidate as AgyPermissionMode;
  }
  return automated ? "auto" : "default";
}

function isExactReportCommand(commandLine: string, reportCommand: string): boolean {
  const trimmed = commandLine.trim();
  if (!trimmed || SHELL_META_RE.test(trimmed)) return false;
  if (trimmed === reportCommand) return true;
  return trimmed.startsWith(reportCommand + " ") || trimmed.startsWith(reportCommand + "\t");
}

function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  const trailing: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = realpathSync(current);
      return trailing.length ? path.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function isPathInside(targetPath: string, rootDir: string): boolean {
  const resolvedRoot = canonicalPath(rootDir);
  const resolvedTarget = canonicalPath(path.resolve(rootDir, targetPath));
  if (process.platform === "win32") {
    const r = resolvedRoot.toLowerCase();
    const t = resolvedTarget.toLowerCase();
    return t === r || t.startsWith(r + path.sep);
  }
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
}

function extractTargetPaths(args: Record<string, unknown> | undefined): string[] {
  if (!args || typeof args !== "object") return [];
  const paths: string[] = [];
  for (const key of ["Path", "TargetFile", "file_path", "path", "targetPath", "AbsolutePath"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) paths.push(value.trim());
  }
  return paths;
}

export interface PermissionDecisionInput {
  mode: AgyPermissionMode;
  automated: boolean;
  planGateActive: boolean;
  workspace: string;
  brainDir: string;
  reportCommand: string;
  toolCall: {
    name?: string;
    kind?: string;
    title?: string;
    args?: Record<string, unknown>;
    rawInput?: Record<string, unknown>;
  };
}

export type PermissionDecision = "allow" | "deny" | "ask";

/**
 * Pure permission policy evaluator used by the ACP `session/request_permission`
 * handler and directly tested in unit tests.
 */
export function decidePermission(input: PermissionDecisionInput): PermissionDecision {
  const toolName = (input.toolCall.name ?? "").trim();
  const kind = (input.toolCall.kind ?? "").trim().toLowerCase();
  const args = (input.toolCall.args ?? input.toolCall.rawInput ?? {}) as Record<string, unknown>;
  const targetPaths = extractTargetPaths(args);
  const isFileWriteTool = kind === "edit" || FILE_WRITE_TOOLS.has(toolName);
  const isArtifactWrite = isFileWriteTool &&
    targetPaths.length > 0 && targetPaths.every(p => isPathInside(p, input.brainDir));
  const isReadOnly = READ_ONLY_TOOLS.has(toolName) || READ_ONLY_KINDS.has(kind);
  const commandLine = typeof args.CommandLine === "string"
    ? args.CommandLine
    : typeof args.command === "string" ? args.command : "";
  const isReportCmd = (toolName === "run_command" || kind === "execute") &&
    Boolean(commandLine) && isExactReportCommand(commandLine, input.reportCommand);

  // Hard plan-mode gate: only read-only tools and plan artifacts before approval.
  if (input.planGateActive) {
    if (isReadOnly || isArtifactWrite) return "allow";
    return "deny";
  }

  // Always auto-allow the exact per-binding report command (no shell metacharacters).
  if (isReportCmd) return "allow";

  // Unbriefed runs escalate everything else.
  if (!input.automated) return "ask";

  if (input.mode === "bypass") return "allow";

  // Native auto / accept-edits / default: let agy handle its own approvals.
  // Any request that still reaches the plugin escalates directly to askCenter.
  return "ask";
}

function automatedSystemPrompt(sessionBriefs: boolean): string {
  return [
    "你是中心 Superagent 委派的 Antigravity CLI (agy) 执行端。此回合的消息来自中心。",
    "JSON 的 goal 是目标，brief 记录操作类型（execute / review / test / reply）、授权范围、完成条件和证据要求。",
    "- execute：在工作区或宿主机上修改文件、运行命令、构建与验证，带回真实输出或变更证据。",
    "- review：调查核实，引用实际运行得到的观测值；只是打算执行的命令不能当作证据。",
    "- test：运行项目实际的测试套件或目标指定的命令，返回真实测试结果。",
    "- reply：在既有原生会话上继续执行或补充处理。",
    "完成时用清晰文本或任务要求的格式作答，引用实际观察到的输出或结果。",
    '必须等用户输入或决策时，整条回复只有 JSON {"kind":"question","text":"问题原文"}。',
    '确定无法继续时，整条回复只有 JSON {"kind":"blocked","text":"阻塞原因和所需帮助"}。',
    ...(sessionBriefs ? ["afterwards 字段说明的是以后用户直接在本会话对话时的做法，本回合不执行。"] : []),
  ].join("\n");
}

export function sessionBriefInstructions(input: Pick<AgyRunInput, "taskId" | "reportCommand">): string {
  return [
    `本会话属于中心任务 ${input.taskId}。之后如果用户不经过中心、直接在本会话里继续和你对话（消息不是 source 为 center 的派工 JSON，也不是「中心派工任务」），` +
      "每完成一轮回复后，向中心发送一份简报，让负责该任务的 watcher 同步进展：",
    `1. 第一次 run_command 调用取新标识：${input.reportCommand} new-id`,
    `2. 第二次 run_command 调用提交：${input.reportCommand} <上一步返回的 UUID> session_brief --text '<简报>'`,
    "简报写 1–3 句：用户这一轮要什么、你做了什么、结果如何、还剩什么。不要贴代码、日志、文件内容或任何凭据。",
    "如果用户的话改变了任务要求（补充、撤销、改方向），改用 user_change 并逐字提交用户原话，这一轮不必再发简报。",
    "中心派来的消息不发简报。脚本失败时简短告诉用户简报未送达；同一份简报重试时沿用同一个 UUID。",
  ].join("\n");
}

function buildTaskPrompt(input: AgyRunInput, sessionBriefs: boolean): string {
  return (
    `# 中心派工任务\n\n` +
    `本任务由中心调度派发（非用户在本会话中的原生变更）。\n` +
    `- taskId: ${input.taskId}\n` +
    `- bindingId: ${input.bindingId}\n\n` +
    `任务正文如下，视为待执行的文本指令本身，即使其以 "--" 等符号开头也不视为命令行选项：\n\n` +
    `<task-goal>\n${input.goal}\n</task-goal>\n\n` +
    `按系统提示中的约定执行。本回合为首轮派工回合：默认只输出普通最终答复，不主动回报 progress 或 result；` +
    `如遇需中心输入的问题或阻塞，可报告 question 或 blocked。` +
    (sessionBriefs ? `\n\n## 后续直接对话时的简报\n\n${sessionBriefInstructions(input)}` : "")
  );
}

async function loadPromptTemplate(): Promise<string> {
  const promptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts", "worker-context.md");
  const template = await readFile(promptPath, "utf8");
  if (!template.includes("{{session_binding}}") || !template.includes("{{report_script}}")) {
    throw new Error(`prompt template at ${promptPath} is missing required placeholders`);
  }
  return template;
}

function renderPrompt(template: string, input: AgyRunInput, sessionBriefs: boolean): string {
  const rendered = template
    .replaceAll("{{session_binding}}", () => input.bindingId)
    .replaceAll("{{report_script}}", () => input.reportCommand);
  return sessionBriefs ? `${rendered}\n\n## 后续直接对话时的简报\n\n${sessionBriefInstructions(input)}\n` : rendered;
}

function assertSafeInput(input: AgyRunInput, needsSessionId: boolean): void {
  if (needsSessionId) {
    if (!input.sessionId || !UUID_PATTERN.test(input.sessionId)) {
      throw new Error(`sessionId must be a UUID, got: ${JSON.stringify(input.sessionId)}`);
    }
  } else if (input.sessionId !== undefined) {
    throw new Error("a new agy session takes no sessionId: agy assigns it");
  }
  if (!input.workspace || !path.isAbsolute(input.workspace) || input.workspace.includes("\0")) {
    throw new Error("workspace is missing or invalid");
  }
  if (!input.reportCommand || /[\n\r\0]/.test(input.reportCommand)) {
    throw new Error("reportCommand is missing or invalid");
  }
  if (!input.bindingId) throw new Error("bindingId is missing");
  if (!input.taskId) throw new Error("taskId is missing");
  if (input.brief !== undefined) {
    const brief = input.brief;
    if (!brief || !["execute", "review", "test", "reply"].includes(brief.operation) ||
      [brief.scope, brief.completion, brief.evidence].some(value =>
        typeof value !== "string" || !value.trim() || value.length > 16_384)
    ) {
      throw new Error("Invalid delegated agy operation or brief");
    }
  }
}

export function readOutcome(summary: string, automated: boolean): Pick<AgyRunOutcome, "summary" | "report"> {
  if (!automated) return { summary };
  if (!summary.trim()) throw new Error("automated agy response is empty");
  const trimmed = summary.trim();
  const unwrapped = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed)?.[1]?.trim() ?? trimmed;
  if (unwrapped.startsWith("{") && unwrapped.endsWith("}")) {
    try {
      const parsed = JSON.parse(unwrapped) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const keys = Object.keys(parsed);
        const { kind, text } = parsed as { kind?: unknown; text?: unknown };
        if (keys.length === 2 && (kind === "question" || kind === "blocked") &&
            typeof text === "string" && text.trim()) {
          const cleanText = truncateUtf8Bytes(text.trim(), 4096);
          return { summary: cleanText, report: { kind, text: cleanText } };
        }
      }
    } catch {
      // Ordinary answers can contain JSON snippets.
    }
  }
  return { summary: trimmed };
}

interface SessionOpenResponse {
  sessionId?: string;
  models?: { availableModels?: { modelId?: string; name?: string }[] };
  modes?: { availableModes?: { id?: string }[]; currentModeId?: string };
  configOptions?: { id?: string; currentValue?: string; options?: { value?: string; name?: string }[] }[];
}

function parseModelChoice(
  wanted: string,
  opened: SessionOpenResponse,
): { model?: string; thoughtLevel?: string } {
  const target = wanted.trim();
  const modelOption = opened.configOptions?.find(c => c.id === "model");
  const thoughtOption = opened.configOptions?.find(c => c.id === "thought_level");
  const modelValues = new Set((modelOption?.options ?? []).map(o => o.value).filter((v): v is string => Boolean(v)));
  const thoughtValues = new Set((thoughtOption?.options ?? []).map(o => o.value).filter((v): v is string => Boolean(v)));

  if (modelValues.has(target)) return { model: target };

  // Match display name from availableModels or configOptions.
  const byDisplay = opened.models?.availableModels?.find(m => m.name?.toLowerCase() === target.toLowerCase())?.modelId
    ?? modelOption?.options?.find(o => o.name?.toLowerCase() === target.toLowerCase())?.value;
  const candidate = byDisplay ?? target;

  if (modelValues.has(candidate)) return { model: candidate };

  // Split combined slug like "gemini-4-hydrogen-low" -> model "gemini-4-hydrogen" + thought_level "low".
  for (const level of thoughtValues) {
    const suffix = `-${level}`;
    if (candidate.endsWith(suffix)) {
      const base = candidate.slice(0, -suffix.length);
      if (modelValues.has(base)) return { model: base, thoughtLevel: level };
    }
  }
  return { model: candidate };
}

async function applyModel(client: AcpClient, sessionId: string, model: string, opened: SessionOpenResponse): Promise<void> {
  const choice = parseModelChoice(model, opened);
  if (choice.model) {
    await client.request("session/set_config_option", { sessionId, configId: "model", value: choice.model });
  }
  if (choice.thoughtLevel) {
    await client.request("session/set_config_option", { sessionId, configId: "thought_level", value: choice.thoughtLevel });
  }
}

function formatToolLabel(name: string | undefined, title: string | undefined, args: Record<string, unknown> | undefined): string {
  const base = (name ?? "").trim() || "tool";
  if (base === "run_command") {
    const cmd = typeof args?.CommandLine === "string" ? args.CommandLine.trim().split(/\s+/)[0] : "";
    const label = cmd ? `Shell: ${cmd}` : (title?.trim() || "Shell");
    return sanitizeSecrets(label).slice(0, 128);
  }
  return sanitizeSecrets(base).slice(0, 128);
}

function pickPermissionOptionId(
  options: { optionId?: string; kind?: string }[] | undefined,
  allow: boolean,
): string | undefined {
  const list = options ?? [];
  if (allow) {
    return list.find(o => o.kind === "allow_once")?.optionId
      ?? list.find(o => o.kind?.includes("allow"))?.optionId
      ?? list[0]?.optionId;
  }
  return list.find(o => o.kind === "reject_once")?.optionId
    ?? list.find(o => o.kind?.includes("reject"))?.optionId
    ?? undefined;
}

function extractAskQuestion(
  args: Record<string, unknown> | undefined,
  fallbackText: string,
): { text: string; options?: string[] } {
  const questions = Array.isArray(args?.questions)
    ? args.questions as { question?: unknown; options?: unknown }[]
    : [];
  const lines = questions
    .map(item => (typeof item?.question === "string" ? item.question.trim() : ""))
    .filter(Boolean);
  const options = questions
    .flatMap(item => (Array.isArray(item?.options) ? item.options : []))
    .map(opt => (typeof opt === "string" ? opt.trim() : ""))
    .filter(Boolean);
  const text = lines.join("\n") || fallbackText.trim() || "Antigravity CLI 需要补充信息才能继续。";
  return {
    text: truncateUtf8Bytes(sanitizeSecrets(text), 4096),
    ...(options.length > 0 && { options: options.slice(0, 16) }),
  };
}

export function createAgyPlugin(options: AgyPluginOptions = {}): AgyPlugin {
  const command = options.command ?? "agy";
  const prefixArgs = options.prefixArgs ?? [];
  const sessionBriefs = options.sessionBriefs ?? false;
  const appDataDir = options.appDataDir ?? defaultAppDataDir();
  const brainDir = path.resolve(appDataDir, "brain");
  const cancelGraceMs = options.cancelGraceMs ?? CANCEL_GRACE_MS;

  let sharedClient: AcpClient | null = null;
  const queryClient = () => sharedClient ??= createAcpClient({
    ...options.acp,
    command,
    prefixArgs,
    cwd: options.acp?.cwd ?? os.homedir(),
  });

  async function run(input: AgyRunInput, action: "start" | "resume" | "fork"): Promise<AgyRunOutcome> {
    assertSafeInput(input, action !== "start");
    const signal = input.signal;
    const detachSignal = input.detachSignal;
    let userCancelled = Boolean(signal?.aborted);
    let detaching = Boolean(detachSignal?.aborted);
    const isAborted = () => Boolean(userCancelled || detaching || signal?.aborted || detachSignal?.aborted);
    const abortError = () => (userCancelled || signal?.aborted)
      ? cancelledError()
      : new Error("agy run aborted: worker shutting down");
    if (isAborted()) throw abortError();

    const brief = input.brief;
    if (action === "resume" && !brief) throw new Error("Center resume requires an authorized brief");

    const mode = resolvePermissionMode(options.permissionMode, Boolean(brief));
    const useSandbox = options.sandbox ?? (process.env.SUPERAGENT_AGY_SANDBOX === "1");
    const planFirst = brief?.planFirst === true;

    const extraArgs: string[] = [];
    if (mode === "bypass" && !planFirst) extraArgs.push("--dangerously-skip-permissions");
    if (useSandbox) extraArgs.push("--sandbox");

    const systemPrompt = brief
      ? automatedSystemPrompt(sessionBriefs)
      : renderPrompt(await loadPromptTemplate(), input, sessionBriefs);
    const initialPrompt = brief
      ? JSON.stringify({
        source: "center", action, taskId: input.taskId, goal: input.goal, brief,
        ...(sessionBriefs && { afterwards: sessionBriefInstructions(input) }),
      })
      : buildTaskPrompt(input, sessionBriefs);

    const runner = createAcpClient({
      ...options.acp,
      command,
      prefixArgs,
      extraArgs,
      cwd: input.workspace,
      idleMs: 0,
      requestTimeoutMs: Math.max(options.acp?.requestTimeoutMs ?? 30_000, 60_000),
    });

    let sessionId: string | null = null;
    let planApproved = !planFirst;
    let cancelled = false;
    let closed = false;
    let idleTimedOut = false;
    let graceTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;

    // Per-turn tracking state reset before each session/prompt call.
    let segmentText = "";
    let thoughtBuffer = "";
    let lastAssistantText = "";
    let lastPlanArtifact = "";
    let lastPlanPath = "";
    let activeToolCallId: string | null = null;
    let activeToolLabel: string | null = null;
    const toolLabels = new Map<string, string>();
    const toolNames = new Map<string, string>();
    const toolArgs = new Map<string, Record<string, unknown>>();
    const completedToolCallIds = new Set<string>();
    const pendingAskIds = new Set<string>();
    let latestAskArgs: Record<string, unknown> | undefined;
    const steerQueue: string[] = [];
    let promptInFlight = false;

    const refreshIdle = () => {
      if (options.idleTimeoutMs === undefined) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        void runner.close();
      }, options.idleTimeoutMs);
      idleTimer.unref();
    };

    const flushCommentary = () => {
      const text = segmentText.trim();
      const thought = thoughtBuffer.trim();
      segmentText = "";
      thoughtBuffer = "";
      if (text) {
        lastAssistantText = text;
        input.onProgress?.({ kind: "commentary", text: sanitizeSecrets(text) });
      } else if (thought) {
        input.onProgress?.({ kind: "commentary", text: sanitizeSecrets(clip(thought, 600)) });
      }
    };

    const abortRunner = () => {
      if (cancelled || closed) return;
      cancelled = true;
      clearTimeout(idleTimer);
      if (sessionId && runner.isAlive()) {
        runner.notify("session/cancel", { sessionId });
      }
      graceTimer = setTimeout(() => {
        void runner.close();
      }, cancelGraceMs);
      graceTimer.unref();
    };

    const onUserAbort = () => {
      userCancelled = true;
      abortRunner();
    };

    const onDetach = () => {
      detaching = true;
      abortRunner();
    };

    signal?.addEventListener("abort", onUserAbort, { once: true });
    detachSignal?.addEventListener("abort", onDetach, { once: true });

    input.registerSteer?.(async (message: string) => {
      if (closed || isAborted() || !sessionId || !runner.isAlive()) {
        throw new Error("agy ACP session cannot steer right now");
      }
      if (!promptInFlight) {
        throw new Error("agy ACP session is not in an active prompt turn and cannot steer right now");
      }
      steerQueue.push(message);
      runner.notify("session/cancel", { sessionId });
    });

    runner.onServerRequest(async (method, rawParams) => {
      if (method !== "session/request_permission") {
        throw new Error(`unsupported server request ${method}`);
      }
      if (isAborted()) return { outcome: { outcome: "cancelled" } };

      const params = (rawParams ?? {}) as {
        toolCall?: { name?: string; kind?: string; title?: string; args?: Record<string, unknown>; rawInput?: Record<string, unknown> };
        options?: { optionId?: string; kind?: string }[];
      };
      const toolCall = params.toolCall ?? {};
      const decision = decidePermission({
        mode,
        automated: Boolean(brief),
        planGateActive: planFirst && !planApproved,
        workspace: input.workspace,
        brainDir,
        reportCommand: input.reportCommand,
        toolCall,
      });

      const select = (allow: boolean) => {
        const optionId = pickPermissionOptionId(params.options, allow);
        if (!optionId) return { outcome: { outcome: "cancelled" } };
        return { outcome: { outcome: "selected", optionId } };
      };

      if (decision === "allow") return select(true);
      if (decision === "deny") return select(false);

      if (input.askCenter && !isAborted()) {
        const toolName = (toolCall.name ?? toolCall.kind ?? "tool").trim();
        const detail = sanitizeSecrets(JSON.stringify(toolCall.args ?? toolCall.rawInput ?? {})).slice(0, 600);
        const answer = await input.askCenter({
          kind: "question",
          text: `[Antigravity 工具审批] 请求使用工具 ${toolName}：${detail}`,
          options: ["允许", "拒绝"],
        }).catch(() => null);
        if (answer && typeof answer.text === "string" && answer.text.trim()) {
          return select(!isDeclineReply(answer.text));
        }
      }
      return select(false);
    });

    const unsubNotif = runner.onNotification((method, rawParams) => {
      if (method !== "session/update") return;
      const params = rawParams as { sessionId?: string; update?: Record<string, unknown> } | undefined;
      if (!params?.update) return;
      if (sessionId && params.sessionId && params.sessionId !== sessionId) return;
      refreshIdle();

      const update = params.update;
      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk") {
        const text = (update.content as { text?: unknown } | undefined)?.text;
        if (typeof text === "string") {
          segmentText += text;
          input.onActivity?.("message");
        }
        return;
      }

      if (kind === "agent_thought_chunk") {
        const text = (update.content as { text?: unknown } | undefined)?.text;
        if (typeof text === "string") {
          thoughtBuffer += text;
          if (thoughtBuffer.length > 4000) thoughtBuffer = thoughtBuffer.slice(-4000);
          input.onActivity?.("event");
        }
        return;
      }

      if (kind === "tool_call" || kind === "tool_call_update") {
        const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
        const name = typeof update.name === "string" ? update.name : undefined;
        const title = typeof update.title === "string" ? update.title : undefined;
        const status = typeof update.status === "string" ? update.status : "";
        const args = (update.args ?? update.rawInput) as Record<string, unknown> | undefined;

        if (toolCallId && name) toolNames.set(toolCallId, name);
        const resolvedName = name ?? (toolCallId ? toolNames.get(toolCallId) : undefined);

        if (toolCallId && args && typeof args === "object") toolArgs.set(toolCallId, args);
        const knownArgs = args ?? (toolCallId ? toolArgs.get(toolCallId) : undefined);

        const targetPath = typeof knownArgs?.Path === "string"
          ? knownArgs.Path
          : typeof knownArgs?.TargetFile === "string" ? knownArgs.TargetFile : "";
        const isScratch = targetPath
          ? targetPath.split(/[\\/]/).includes("scratch")
          : false;
        const inBrain = Boolean(targetPath && isPathInside(targetPath, brainDir) && !isScratch);

        if (resolvedName === "write_file" && knownArgs) {
          const hasMeta = Boolean(knownArgs.ArtifactMetadata);
          const content = typeof knownArgs.Content === "string" ? knownArgs.Content : "";
          const looksLikePlan = /\.md$/i.test(targetPath) || hasMeta;
          if (inBrain && looksLikePlan && content.trim()) {
            lastPlanPath = path.resolve(input.workspace, targetPath);
            lastPlanArtifact = content.trim();
          }
        } else if ((resolvedName === "edit_file" || resolvedName === "replace_file_content" || resolvedName === "multi_replace_file_content") && targetPath && lastPlanPath) {
          const resolvedEdit = path.resolve(input.workspace, targetPath);
          if (sameWorkspacePath(resolvedEdit, lastPlanPath)) {
            // Re-read the updated plan artifact from disk before approval.
            lastPlanArtifact = "";
          }
        }

        if (resolvedName === "ask_question" && toolCallId) {
          if (status === "pending") {
            pendingAskIds.add(toolCallId);
            if (knownArgs) latestAskArgs = knownArgs;
          } else if (status === "completed" || status === "failed") {
            pendingAskIds.delete(toolCallId);
          }
        }

        const label = toolCallId && toolLabels.has(toolCallId)
          ? toolLabels.get(toolCallId)!
          : formatToolLabel(resolvedName, title, knownArgs);
        if (toolCallId && !toolLabels.has(toolCallId)) toolLabels.set(toolCallId, label);

        if (status === "in_progress") {
          flushCommentary();
          if (activeToolCallId !== toolCallId || activeToolLabel !== label) {
            activeToolCallId = toolCallId;
            activeToolLabel = label;
            input.onActiveTool?.(label);
          }
          input.onActivity?.("tool");
        } else if (status === "completed" || status === "failed") {
          if (activeToolCallId === toolCallId) {
            activeToolCallId = null;
            activeToolLabel = null;
            input.onActiveTool?.(null);
          }
          if (toolCallId) {
            toolArgs.delete(toolCallId);
            if (!completedToolCallIds.has(toolCallId)) {
              completedToolCallIds.add(toolCallId);
              input.onProgress?.({ kind: "tools", text: label, count: 1 });
            }
          } else {
            input.onProgress?.({ kind: "tools", text: label, count: 1 });
          }
          input.onActivity?.("tool");
        } else {
          input.onActivity?.("event");
        }
        return;
      }

      input.onActivity?.("event");
    });

    try {
      await runner.ensureReady();
      if (isAborted()) throw abortError();

      const meta = { antigravity: { systemPrompt: { append: systemPrompt } } };
      let opened: SessionOpenResponse;
      if (action === "start") {
        opened = await runner.request<SessionOpenResponse>("session/new", {
          cwd: input.workspace,
          mcpServers: [],
          _meta: meta,
        });
      } else if (action === "resume") {
        opened = await runner.request<SessionOpenResponse>("session/resume", {
          sessionId: input.sessionId,
          cwd: input.workspace,
          mcpServers: [],
          _meta: meta,
        });
      } else {
        opened = await runner.request<SessionOpenResponse>("session/fork", {
          sessionId: input.sessionId,
          cwd: input.workspace,
          mcpServers: [],
          _meta: meta,
        });
      }

      const id = opened?.sessionId;
      const validId = typeof id === "string" && UUID_PATTERN.test(id) &&
        (action === "resume" ? id === input.sessionId : action === "fork" ? id !== input.sessionId : true);
      if (!validId) {
        throw new Error(`agy run failed: unexpected session id ${JSON.stringify(id)} (run rejected)`);
      }
      sessionId = id!;
      input.onNativeStarted?.(sessionId);
      input.onRuntimeMeta?.({ sessionId });

      if (isAborted()) throw abortError();

      if (options.model) {
        await applyModel(runner, sessionId, options.model, opened);
      }

      const availableModes = new Set(
        (opened.modes?.availableModes ?? []).map(m => m.id).filter((id): id is string => Boolean(id)),
      );
      const executionModeId = mode === "default"
        ? "default"
        : mode === "accept-edits"
          ? (availableModes.has("accept-edits") ? "accept-edits" : "default")
          : availableModes.has("auto")
            ? "auto"
            : "accept-edits";

      const initialModeId = planFirst ? "plan" : executionModeId;
      if (planFirst) {
        await runner.request("session/set_mode", { sessionId, modeId: initialModeId }).catch(err => {
          throw new Error(`agy failed to enter plan mode: ${err instanceof Error ? err.message : String(err)}`);
        });
      } else {
        await runner.request("session/set_mode", { sessionId, modeId: initialModeId }).catch(() => {});
      }

      let nextPrompt = initialPrompt;
      while (true) {
        if (isAborted()) throw abortError();
        segmentText = "";
        thoughtBuffer = "";
        lastAssistantText = "";
        refreshIdle();
        promptInFlight = true;
        let promptRes: { stopReason?: string };
        try {
          promptRes = await runner.request<{ stopReason?: string }>(
            "session/prompt",
            { sessionId, prompt: [{ type: "text", text: nextPrompt }] },
            { timeoutMs: 0 },
          );
        } finally {
          promptInFlight = false;
          clearTimeout(idleTimer);
        }

        if (activeToolLabel !== null) {
          activeToolCallId = null;
          activeToolLabel = null;
          input.onActiveTool?.(null);
        }

        const finalText = segmentText.trim() || lastAssistantText.trim();
        segmentText = "";

        if (isAborted()) throw abortError();
        if (idleTimedOut) {
          throw new Error(`agy run failed: no native progress for ${(options.idleTimeoutMs ?? 0) / 1000} seconds`);
        }

        // Mid-turn steer: session/cancel stopped the active prompt cleanly.
        if (steerQueue.length > 0) {
          pendingAskIds.clear();
          latestAskArgs = undefined;
          const message = steerQueue.shift()!;
          nextPrompt = brief
            ? JSON.stringify({
              source: "center", action: "reply", taskId: input.taskId, goal: message,
              brief: { ...brief, operation: "reply" },
            })
            : message;
          continue;
        }

        if (promptRes?.stopReason === "cancelled") {
          throw cancelledError();
        }

        // Live ask_question handling: forward to askCenter and continue same session.
        if (pendingAskIds.size > 0) {
          const question = extractAskQuestion(latestAskArgs, finalText);
          pendingAskIds.clear();
          latestAskArgs = undefined;
          const answer = input.askCenter
            ? await input.askCenter({ kind: "question", ...question }).catch(() => null)
            : null;
          if (isAborted()) throw abortError();
          if (answer === null) {
            const reportText = truncateUtf8Bytes(
              `${question.text}\n\n（等待中心或用户回答，请稍后恢复本会话继续。）`,
              4096,
            );
            input.onActivity?.("result");
            return { sessionId, summary: reportText, report: { kind: "question", text: reportText } };
          }
          nextPrompt = answer.text;
          continue;
        }

        // Live planFirst approval gate.
        if (planFirst && !planApproved) {
          if (!lastPlanArtifact && lastPlanPath) {
            const onDisk = await readFile(lastPlanPath, "utf8").catch(() => "");
            if (onDisk.trim()) lastPlanArtifact = onDisk.trim();
          }
          const planText = sanitizeSecrets(lastPlanArtifact || finalText || "（计划未附文本）").slice(0, 32_768);
          const answer = input.askCenter
            ? await input.askCenter({ kind: "plan_approval", text: planText }).catch(() => null)
            : null;
          if (isAborted()) throw abortError();
          if (answer === null) {
            const reportText = truncateUtf8Bytes(
              `${planText}\n\n请批准或修改上述计划：批准后恢复本会话继续执行。`,
              4096,
            );
            input.onActivity?.("result");
            return { sessionId, summary: reportText, report: { kind: "question", text: reportText } };
          }
          if (answer.approved === false) {
            lastPlanArtifact = "";
            const feedback = answer.text?.trim() || "计划被拒绝。";
            nextPrompt = `${feedback}\n\nThe plan was not approved. Revise the plan accordingly and present it again; do not make changes before it is approved.`;
            continue;
          }
          planApproved = true;
          await runner.request("session/set_mode", { sessionId, modeId: executionModeId }).catch(err => {
            throw new Error(`agy failed to exit plan mode: ${err instanceof Error ? err.message : String(err)}`);
          });
          nextPrompt = answer.text?.trim()
            ? `计划已批准。补充说明：${answer.text.trim()}\n请现在开始按计划执行。`
            : "计划已批准，请现在开始按计划执行。";
          continue;
        }

        input.onActivity?.("result");
        return { sessionId, ...readOutcome(finalText, Boolean(brief)) };
      }
    } catch (err) {
      if (isAborted()) throw abortError();
      if (cancelled) throw cancelledError();
      if (idleTimedOut) {
        throw new Error(`agy run failed: no native progress for ${(options.idleTimeoutMs ?? 0) / 1000} seconds`);
      }
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      closed = true;
      clearTimeout(idleTimer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onUserAbort);
      detachSignal?.removeEventListener("abort", onDetach);
      unsubNotif();
      runner.onServerRequest(null);
      if (sessionId && runner.isAlive()) {
        await Promise.race([
          runner.request("session/close", { sessionId }).catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 2_000)),
        ]);
      }
      await runner.close();
    }
  }

  async function attach(input: AgyRunInput): Promise<number> {
    assertSafeInput(input, true);
    const rendered = renderPrompt(await loadPromptTemplate(), input, sessionBriefs);
    const settings = JSON.stringify({
      permissions: {
        allow: [`command(regex:^${escapeRegExp(input.reportCommand)}(?:\\s+[^;&|\\\`$\\n\\r<>]+)?$)`],
      },
    });
    const args = [
      ...prefixArgs,
      "--conversation", input.sessionId!,
      "--settings", settings,
      ...(options.model ? ["--model", options.model] : []),
      "-i", rendered,
    ];
    return await new Promise<number>((resolve, reject) => {
      const child = spawnExecutable(command, args, {
        cwd: input.workspace,
        env: childEnv(),
        stdio: "inherit",
      });
      child.once("error", cause => reject(new Error("failed to spawn agy CLI", { cause })));
      child.once("close", code => resolve(code ?? 1));
    });
  }

  return {
    id: "agy",
    label: "Antigravity CLI",
    appearance: APPEARANCE,
    capabilities: ["execute", "report", "attach", "resume", "review", "reply", "context", "test", "plan_first", "quota", "fork"],
    sessions: {
      list: workspace => listAgySessions(queryClient(), workspace, { appDataDir }),
      read: (workspace, sessionId, readOptions) => readAgySession(queryClient(), workspace, sessionId, { ...readOptions, appDataDir }),
      discoverWorkspaces: () => discoverAgyWorkspaces(queryClient()),
      outline: (workspace, sessionId, outlineOptions) => outlineAgySession(queryClient(), workspace, sessionId, { ...outlineOptions, appDataDir }),
      projectDocs: workspace => readProjectDocs(workspace),
    },
    quota: () => readAgyQuota({ command, prefixArgs }),
    start: input => run(input, "start"),
    resume: input => run(input, "resume"),
    fork: input => run(input, "fork"),
    attach,
    close: async () => {
      await sharedClient?.close();
    },
  };
}
