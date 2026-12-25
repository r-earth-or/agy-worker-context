import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { AcpClient } from "./acp-client.js";
import { childEnv, clip, killChild, normalizeWorkspaceKey, sameWorkspacePath, sanitizeSecrets, sliceBytes, spawnExecutable, UUID_PATTERN } from "./util.js";

export const SESSION_READ_MAX_BYTES = 64 * 1024;
export const OUTLINE_PROMPT_CHARS = 300;
export const OUTLINE_RECENT_PROMPTS = 5;
export const OUTLINE_COMPACT_CHARS = 3000;

const TITLE_SCAN_BYTES = 64 * 1024;
const TITLE_MAX_CHARS = 80;
const LIST_MAX = 1024;
// Keep Codex's grouped non-project sessions out of ACP workspace discovery.
const CODEX_SCRATCH = /[/\\]Documents[/\\]Codex(?:[/\\]|$)/i;
const TRUNCATION_MARKER = "…[truncated]";
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER);
const CENTER_PREAMBLE = /^\s*(?:\{\s*"source"\s*:\s*"center"|# 中心派工任务)/;

export interface SessionListEntry {
  sessionId: string;
  updatedAt: string;
  sizeBytes: number;
  title: string | null;
  resumable: boolean;
}

export interface SessionReadResult {
  sessionId: string;
  workspace: string;
  excerpt: string;
  truncated: boolean;
  totalBytes: number;
  servedBytes: number;
  offsetBytes: number;
  nextOffsetBytes: number;
  sourceFormat: "agy-jsonl" | "agy-acp-items";
  offsetUnit: "bytes" | "items";
  fetchedAt: string;
}

export interface AgyQuotaWindow {
  usedPercent: number;
  remainingPercent: number;
  windowMinutes: number | null;
  resetsAt: string | null;
}

export interface AgyQuota {
  limitId: string | null;
  label: string | null;
  primary: AgyQuotaWindow | null;
  secondary: AgyQuotaWindow | null;
  usageAllowed: boolean | null;
  limitReached: string | null;
  fetchedAt: string;
}

export interface SessionOutline {
  sessionId: string;
  updatedAt: string;
  sizeBytes: number;
  aiTitle: string | null;
  firstPrompt: string | null;
  recentPrompts: string[];
  compactSummary: string | null;
  userTurns: number;
  fromCenter: boolean;
}

interface AcpListedSession {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
}

interface AcpListResponse {
  sessions?: AcpListedSession[];
  nextCursor?: string | null;
}

interface TranscriptEvent {
  type?: string;
  source?: string;
  content?: unknown;
  tool_calls?: { name?: unknown }[];
}

export function defaultAppDataDir(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
}

function assertWorkspace(workspace: string): string {
  if (typeof workspace !== "string" || !workspace.trim() || workspace.length > 4096 || workspace.includes("\0")) {
    throw new Error("workspace path is missing or invalid");
  }
  return path.resolve(workspace);
}

function assertSessionId(sessionId: string): void {
  if (typeof sessionId !== "string" || !UUID_PATTERN.test(sessionId)) {
    throw new Error("sessionId must be a UUID");
  }
}

function transcriptCandidates(sessionId: string, appDataDir: string): { full: string; compact: string; db: string } {
  const brainDir = path.resolve(appDataDir, "brain");
  const sessionDir = path.resolve(brainDir, sessionId);
  if (!sessionDir.startsWith(brainDir + path.sep)) {
    throw new Error("resolved session path escapes the brain directory");
  }
  const logsDir = path.join(sessionDir, ".system_generated", "logs");
  return {
    full: path.join(logsDir, "transcript_full.jsonl"),
    compact: path.join(logsDir, "transcript.jsonl"),
    db: path.resolve(appDataDir, "conversations", `${sessionId}.db`),
  };
}

function pickTranscriptFile(sessionId: string, appDataDir: string): string | null {
  const { full, compact } = transcriptCandidates(sessionId, appDataDir);
  if (existsSync(full)) return full;
  if (existsSync(compact)) return compact;
  return null;
}

async function sessionSizeBytes(sessionId: string, appDataDir: string): Promise<number> {
  const { full, compact, db } = transcriptCandidates(sessionId, appDataDir);
  for (const candidate of [full, compact, db]) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) return info.size;
    } catch {
      // try next
    }
  }
  return 0;
}

function parseJsonLine(line: string): TranscriptEvent | null {
  try {
    const parsed = JSON.parse(line) as TranscriptEvent | null;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract user text from Antigravity's `<USER_REQUEST>...</USER_REQUEST>`
 * wrapper, stripping `<ADDITIONAL_METADATA>` and `<USER_SETTINGS_CHANGE>`.
 */
export function unwrapUserInput(content: unknown): string {
  if (typeof content !== "string") return "";
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  if (match) return match[1].trim();
  const stripped = content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
  return stripped;
}

function centerGoalFromText(text: string): string | null {
  if (!CENTER_PREAMBLE.test(text)) return null;
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { goal?: unknown };
      if (typeof parsed.goal === "string" && parsed.goal.trim()) return parsed.goal.trim();
    } catch {
      const match = /"goal"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(trimmed);
      if (match) {
        try {
          return JSON.parse(`"${match[1]}"`) as string;
        } catch {
          return match[1];
        }
      }
    }
  }
  const tag = /<task-goal>\s*([\s\S]*?)\s*<\/task-goal>/.exec(trimmed);
  return tag?.[1]?.trim() || null;
}

export function summarizeTranscriptLine(event: TranscriptEvent): string[] {
  switch (event.type) {
    case "USER_INPUT": {
      const text = unwrapUserInput(event.content);
      return text ? [`[user] ${text}`] : [];
    }
    case "PLANNER_RESPONSE": {
      const out: string[] = [];
      const calls = Array.isArray(event.tool_calls) ? event.tool_calls : [];
      const text = typeof event.content === "string" ? event.content.trim() : "";
      if (text) {
        const marker = calls.length > 0 ? "[assistant:commentary]" : "[assistant:final_answer]";
        out.push(`${marker} ${text}`);
      }
      for (const call of calls) {
        const name = typeof call?.name === "string" && call.name.trim() ? call.name.trim().slice(0, 64) : "unknown";
        out.push(`[tool: ${name}]`);
      }
      return out;
    }
    case "GENERIC":
      return ["[tool_result]"];
    case "CHECKPOINT":
      return ["[context compacted]"];
    default:
      return [];
  }
}

async function extractFirstPromptFromTranscript(file: string): Promise<string | null> {
  const stream = createReadStream(file, { encoding: "utf8", start: 0, end: TITLE_SCAN_BYTES - 1 });
  try {
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of reader) {
      if (!line.trim()) continue;
      const event = parseJsonLine(line);
      if (event?.type !== "USER_INPUT") continue;
      const text = unwrapUserInput(event.content);
      if (text) return text;
    }
    return null;
  } catch {
    return null;
  } finally {
    stream.destroy();
  }
}

async function listAcpSessionsRaw(
  client: AcpClient,
  cwdFilter?: string,
  maxItems = LIST_MAX,
): Promise<AcpListedSession[]> {
  const collected: AcpListedSession[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  while (collected.length < maxItems) {
    const params: Record<string, unknown> = {};
    if (cwdFilter) params.cwd = cwdFilter;
    if (cursor) params.cursor = cursor;
    const response = await client.request<AcpListResponse>("session/list", params);
    const page = Array.isArray(response?.sessions) ? response.sessions : [];
    for (const entry of page) {
      if (!entry || typeof entry.sessionId !== "string" || !UUID_PATTERN.test(entry.sessionId)) continue;
      if (typeof entry.cwd !== "string" || !entry.cwd.trim()) continue;
      collected.push(entry);
      if (collected.length >= maxItems) break;
    }
    const next = typeof response?.nextCursor === "string" && response.nextCursor.length > 0 ? response.nextCursor : null;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }
  return collected;
}

const VERIFY_CACHE_TTL_MS = 5_000;
const VERIFY_CACHE_MAX = 256;
const verifyCache = new WeakMap<AcpClient, Map<string, { entry: AcpListedSession; expiresAt: number }>>();
const replayInFlight = new WeakMap<AcpClient, Map<string, Promise<ReplayedItem[]>>>();

function getVerifyCache(client: AcpClient): Map<string, { entry: AcpListedSession; expiresAt: number }> {
  let cache = verifyCache.get(client);
  if (!cache) {
    cache = new Map();
    verifyCache.set(client, cache);
  }
  return cache;
}

function cacheVerifiedSession(client: AcpClient, workspace: string, entry: AcpListedSession): void {
  const cache = getVerifyCache(client);
  const key = JSON.stringify([workspace, entry.sessionId]);
  cache.delete(key);
  cache.set(key, { entry, expiresAt: Date.now() + VERIFY_CACHE_TTL_MS });
  while (cache.size > VERIFY_CACHE_MAX) {
    cache.delete(cache.keys().next().value!);
  }
}

async function verifySessionInWorkspace(
  client: AcpClient,
  workspace: string,
  sessionId: string,
): Promise<AcpListedSession> {
  assertSessionId(sessionId);
  const resolved = assertWorkspace(workspace);
  const cache = getVerifyCache(client);
  const key = JSON.stringify([resolved, sessionId]);
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.entry;
  }
  cache.delete(key);

  const sessions = await listAcpSessionsRaw(client, resolved, LIST_MAX);
  const match = sessions.find(entry => entry.sessionId === sessionId && sameWorkspacePath(entry.cwd, resolved));
  if (match) {
    cacheVerifiedSession(client, resolved, match);
    return match;
  }
  // Symlinked workspace paths may not match ACP's exact cwd filter string.
  const all = await listAcpSessionsRaw(client, undefined, LIST_MAX);
  const fallback = all.find(entry => entry.sessionId === sessionId && sameWorkspacePath(entry.cwd, resolved));
  if (!fallback) throw new Error("session does not belong to this workspace");
  cacheVerifiedSession(client, resolved, fallback);
  return fallback;
}

export async function listAgySessions(
  client: AcpClient,
  workspace: string,
  options: { appDataDir?: string } = {},
): Promise<SessionListEntry[]> {
  const resolved = assertWorkspace(workspace);
  const appDataDir = options.appDataDir ?? defaultAppDataDir();
  const raw = await listAcpSessionsRaw(client, resolved, LIST_MAX);
  let filtered = raw.filter(entry => sameWorkspacePath(entry.cwd, resolved));
  if (filtered.length === 0) {
    // Symlinked workspace paths may not match ACP's exact cwd filter string.
    const all = await listAcpSessionsRaw(client, undefined, LIST_MAX);
    filtered = all.filter(entry => sameWorkspacePath(entry.cwd, resolved));
  }
  for (const entry of filtered) cacheVerifiedSession(client, resolved, entry);

  const entries: SessionListEntry[] = await Promise.all(filtered.map(async entry => {
    const sizeBytes = await sessionSizeBytes(entry.sessionId, appDataDir);
    let title = typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : null;
    if (!title) {
      const file = pickTranscriptFile(entry.sessionId, appDataDir);
      if (file) {
        const firstPrompt = await extractFirstPromptFromTranscript(file);
        if (firstPrompt) {
          const goal = centerGoalFromText(firstPrompt);
          title = goal ? `[center] ${goal}` : firstPrompt;
        }
      }
    }
    const updatedAt = typeof entry.updatedAt === "string" && !Number.isNaN(Date.parse(entry.updatedAt))
      ? new Date(entry.updatedAt).toISOString()
      : new Date(0).toISOString();
    return {
      sessionId: entry.sessionId,
      updatedAt,
      sizeBytes,
      title: title ? sanitizeSecrets(clip(title, TITLE_MAX_CHARS)) : null,
      resumable: true,
    };
  }));

  entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return entries.slice(0, LIST_MAX);
}

export async function discoverAgyWorkspaces(
  client: AcpClient,
  options: { maxSessions?: number } = {},
): Promise<string[]> {
  const maxSessions = options.maxSessions ?? 500;
  const raw = await listAcpSessionsRaw(client, undefined, maxSessions);
  const tmpRoots = new Set([path.resolve("/tmp"), path.resolve(os.tmpdir())]);
  if (process.env.TMPDIR) tmpRoots.add(path.resolve(process.env.TMPDIR));
  // macOS exposes /var and /tmp as aliases of /private/var and /private/tmp.
  for (const root of [...tmpRoots]) tmpRoots.add(normalizeWorkspaceKey(root));
  const norm = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const isTmpPath = (cwd: string) => {
    const candidate = norm(cwd);
    for (const root of tmpRoots) {
      const target = norm(root);
      if (candidate === target || candidate.startsWith(target + path.sep) || candidate.startsWith(target + "/")) {
        return true;
      }
    }
    return false;
  };

  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    const resolved = path.resolve(entry.cwd);
    const key = norm(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isTmpPath(resolved) || CODEX_SCRATCH.test(resolved)) continue;
    try {
      const target = realpathSync(resolved);
      if (!isTmpPath(target) && !CODEX_SCRATCH.test(target) && statSync(target).isDirectory()) result.push(resolved);
    } catch {
      // Directory no longer exists.
    }
  }
  return result;
}

interface ReplayedItem {
  kind: "user" | "assistant" | "tool";
  text: string;
}

async function replayViaAcpLoad(client: AcpClient, workspace: string, sessionId: string): Promise<ReplayedItem[]> {
  let inflight = replayInFlight.get(client);
  if (!inflight) {
    inflight = new Map();
    replayInFlight.set(client, inflight);
  }
  const existing = inflight.get(sessionId);
  if (existing) return existing;

  const task = (async () => {
    const items: ReplayedItem[] = [];
    let pendingRole: "user" | "assistant" | null = null;
    let pendingText = "";
    const flush = () => {
      if (pendingRole) {
        const text = pendingRole === "user" ? unwrapUserInput(pendingText) : pendingText.trim();
        if (text) items.push({ kind: pendingRole, text });
      }
      pendingRole = null;
      pendingText = "";
    };
    const unsubscribe = client.onNotification((method, rawParams) => {
      if (method !== "session/update") return;
      const params = rawParams as { sessionId?: string; update?: Record<string, unknown> } | undefined;
      if (params?.sessionId !== sessionId || !params.update) return;
      const update = params.update;
      const kind = update.sessionUpdate;
      if (kind === "user_message_chunk") {
        const text = (update.content as { text?: unknown } | undefined)?.text;
        if (typeof text !== "string") return;
        if (pendingRole !== "user") {
          flush();
          pendingRole = "user";
        }
        pendingText += text;
      } else if (kind === "agent_message_chunk") {
        const text = (update.content as { text?: unknown } | undefined)?.text;
        if (typeof text !== "string") return;
        if (pendingRole !== "assistant") {
          flush();
          pendingRole = "assistant";
        }
        pendingText += text;
      } else if (kind === "tool_call") {
        flush();
        const name = typeof update.name === "string" && update.name.trim() ? update.name.trim().slice(0, 64) : "unknown";
        items.push({ kind: "tool", text: name });
      }
    });
    try {
      await client.request("session/load", { sessionId, cwd: workspace, mcpServers: [] });
      flush();
    } finally {
      unsubscribe();
      await client.request("session/close", { sessionId }).catch(() => {});
    }
    return items;
  })();

  inflight.set(sessionId, task);
  try {
    return await task;
  } finally {
    if (inflight.get(sessionId) === task) inflight.delete(sessionId);
  }
}

function summarizeReplayedItem(item: ReplayedItem): string {
  if (item.kind === "user") return `[user] ${item.text}`;
  if (item.kind === "assistant") return `[assistant] ${item.text}`;
  return `[tool: ${item.text}]`;
}

async function readTailLines(file: string, startByte: number): Promise<string[]> {
  const stream = createReadStream(file, { encoding: "utf8", start: startByte });
  const collected: string[] = [];
  let skippingFirst = startByte > 0;
  try {
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of reader) {
      if (skippingFirst) {
        skippingFirst = false;
        continue;
      }
      if (!line.trim()) continue;
      const event = parseJsonLine(line);
      if (!event) continue;
      for (const summary of summarizeTranscriptLine(event)) {
        collected.push(sanitizeSecrets(summary));
      }
    }
  } finally {
    stream.destroy();
  }
  return collected;
}

export async function readAgySession(
  client: AcpClient,
  workspace: string,
  sessionId: string,
  options: { offsetBytes?: number; limitBytes?: number; tail?: boolean; appDataDir?: string } = {},
): Promise<SessionReadResult> {
  const resolved = assertWorkspace(workspace);
  assertSessionId(sessionId);
  const limitBytes = options.limitBytes ?? SESSION_READ_MAX_BYTES;
  if (!Number.isInteger(limitBytes) || limitBytes < 1 || limitBytes > SESSION_READ_MAX_BYTES) {
    throw new Error(`limitBytes must be an integer between 1 and ${SESSION_READ_MAX_BYTES}`);
  }
  if (options.offsetBytes !== undefined && (!Number.isSafeInteger(options.offsetBytes) || options.offsetBytes < 0)) {
    throw new Error("offsetBytes must be a non-negative integer");
  }
  await verifySessionInWorkspace(client, resolved, sessionId);

  const appDataDir = options.appDataDir ?? defaultAppDataDir();
  const file = pickTranscriptFile(sessionId, appDataDir);

  if (file) {
    const handle = await open(file, "r");
    let totalBytes: number;
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error("session transcript is not a regular file");
      totalBytes = info.size;
    } finally {
      await handle.close();
    }

    if (options.tail === true && options.offsetBytes === undefined) {
      let startByte = Math.max(0, totalBytes - Math.max(limitBytes * 16, 512 * 1024));
      let collected = await readTailLines(file, startByte);
      if (collected.length === 0 && startByte > 0) {
        // Huge single tool output line swallowed the tail window; fall back to full scan.
        startByte = 0;
        collected = await readTailLines(file, 0);
      }
      const kept: string[] = [];
      let excerptBytes = 0;
      for (let index = collected.length - 1; index >= 0; index -= 1) {
        const clean = collected[index];
        const addition = (kept.length ? 1 : 0) + Buffer.byteLength(clean, "utf8");
        if (excerptBytes + addition <= limitBytes) {
          kept.push(clean);
          excerptBytes += addition;
          continue;
        }
        if (!kept.length) {
          const budget = limitBytes - TRUNCATION_MARKER_BYTES;
          if (budget > 0) kept.push(sliceBytes(clean, budget) + TRUNCATION_MARKER);
        }
        break;
      }
      kept.reverse();
      const excerpt = kept.join("\n");
      return {
        sessionId,
        workspace,
        excerpt,
        truncated: startByte > 0 || kept.length < collected.length,
        totalBytes,
        servedBytes: Buffer.byteLength(excerpt, "utf8"),
        offsetBytes: startByte,
        nextOffsetBytes: totalBytes,
        sourceFormat: "agy-jsonl",
        offsetUnit: "bytes",
        fetchedAt: new Date().toISOString(),
      };
    }

    const offsetBytes = Math.max(0, Math.min(options.offsetBytes ?? 0, totalBytes));
    const stream = createReadStream(file, { start: offsetBytes });
    const redacted: string[] = [];
    let excerptBytes = 0;
    let consumedBytes = 0;
    let truncated = false;

    const processLine = (rawLine: Buffer, lineStartBytes: number, lineByteLen: number): boolean => {
      // Trim trailing CR if CRLF.
      const trimmedBuf = rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
        ? rawLine.subarray(0, rawLine.length - 1)
        : rawLine;
      const line = trimmedBuf.toString("utf8");
      if (!line.trim()) {
        consumedBytes = lineStartBytes + lineByteLen;
        return true;
      }
      const event = parseJsonLine(line);
      if (!event) {
        consumedBytes = lineStartBytes + lineByteLen;
        return true;
      }
      const lineSummaries = summarizeTranscriptLine(event).map(sanitizeSecrets);
      if (lineSummaries.length === 0) {
        consumedBytes = lineStartBytes + lineByteLen;
        return true;
      }
      let lineTotalBytes = 0;
      for (let i = 0; i < lineSummaries.length; i += 1) {
        lineTotalBytes += (i > 0 ? 1 : 0) + Buffer.byteLength(lineSummaries[i], "utf8");
      }
      const sepBeforeLine = redacted.length > 0 ? 1 : 0;
      if (excerptBytes + sepBeforeLine + lineTotalBytes <= limitBytes) {
        for (const clean of lineSummaries) {
          excerptBytes += (redacted.length > 0 ? 1 : 0) + Buffer.byteLength(clean, "utf8");
          redacted.push(clean);
        }
        consumedBytes = lineStartBytes + lineByteLen;
        return true;
      }
      truncated = true;
      if (redacted.length > 0 && lineTotalBytes <= limitBytes && lineStartBytes > 0) {
        // Leave consumedBytes at the start of this line so the next page starts cleanly with no duplication.
        consumedBytes = lineStartBytes;
        return false;
      }
      for (const clean of lineSummaries) {
        const sep = redacted.length > 0 ? 1 : 0;
        const size = Buffer.byteLength(clean, "utf8");
        if (excerptBytes + sep + size <= limitBytes) {
          redacted.push(clean);
          excerptBytes += sep + size;
          continue;
        }
        const budget = limitBytes - excerptBytes - sep - TRUNCATION_MARKER_BYTES;
        if (budget > 0) redacted.push(sliceBytes(clean, budget) + TRUNCATION_MARKER);
        break;
      }
      consumedBytes = lineStartBytes + lineByteLen;
      return false;
    };

    try {
      let remainder = Buffer.alloc(0);
      let cursor = 0;
      outer: for await (const rawChunk of stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        const buf = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
        let start = 0;
        while (start < buf.length) {
          const nl = buf.indexOf(0x0a, start);
          if (nl === -1) break;
          const lineBuf = buf.subarray(start, nl);
          const lineByteLen = nl - start + 1;
          const lineStartBytes = cursor;
          cursor += lineByteLen;
          start = nl + 1;
          if (!processLine(lineBuf, lineStartBytes, lineByteLen)) {
            truncated = true;
            break outer;
          }
        }
        remainder = buf.subarray(start);
      }
      if (!truncated && remainder.length > 0) {
        processLine(remainder, cursor, remainder.length);
      }
    } finally {
      stream.destroy();
    }
    const scannedBytes = Math.min(consumedBytes, totalBytes - offsetBytes);
    if (offsetBytes + scannedBytes < totalBytes) truncated = true;
    const excerpt = redacted.join("\n");
    return {
      sessionId,
      workspace,
      excerpt,
      truncated,
      totalBytes,
      servedBytes: Buffer.byteLength(excerpt, "utf8"),
      offsetBytes,
      nextOffsetBytes: Math.min(offsetBytes + scannedBytes, totalBytes),
      sourceFormat: "agy-jsonl",
      offsetUnit: "bytes",
      fetchedAt: new Date().toISOString(),
    };
  }

  // Fallback when no on-disk transcript exists: replay through ACP session/load.
  const replayed = await replayViaAcpLoad(client, resolved, sessionId);
  const tail = options.tail === true && options.offsetBytes === undefined;
  const offset = tail ? 0 : Math.min(options.offsetBytes ?? 0, replayed.length);
  const kept: string[] = [];
  let used = 0;
  let truncated = false;
  let next = tail ? replayed.length : offset;

  if (tail) {
    for (let i = replayed.length - 1; i >= 0; i -= 1) {
      const clean = sanitizeSecrets(summarizeReplayedItem(replayed[i]));
      const addition = (kept.length ? 1 : 0) + Buffer.byteLength(clean, "utf8");
      if (used + addition <= limitBytes) {
        kept.push(clean);
        used += addition;
        continue;
      }
      if (!kept.length) {
        const budget = limitBytes - TRUNCATION_MARKER_BYTES;
        if (budget > 0) kept.push(sliceBytes(clean, budget) + TRUNCATION_MARKER);
      }
      truncated = true;
      break;
    }
    kept.reverse();
  } else {
    for (let i = offset; i < replayed.length; i += 1) {
      const clean = sanitizeSecrets(summarizeReplayedItem(replayed[i]));
      const addition = (kept.length ? 1 : 0) + Buffer.byteLength(clean, "utf8");
      if (used + addition <= limitBytes) {
        kept.push(clean);
        used += addition;
        next = i + 1;
        continue;
      }
      if (!kept.length) {
        const budget = limitBytes - TRUNCATION_MARKER_BYTES;
        if (budget > 0) kept.push(sliceBytes(clean, budget) + TRUNCATION_MARKER);
        next = i + 1;
      } else {
        next = i;
      }
      truncated = true;
      break;
    }
  }
  const excerpt = kept.join("\n");
  return {
    sessionId,
    workspace,
    excerpt,
    truncated,
    totalBytes: replayed.length,
    servedBytes: Buffer.byteLength(excerpt, "utf8"),
    offsetBytes: offset,
    nextOffsetBytes: next,
    sourceFormat: "agy-acp-items",
    offsetUnit: "items",
    fetchedAt: new Date().toISOString(),
  };
}

export async function outlineAgySession(
  client: AcpClient,
  workspace: string,
  sessionId: string,
  options: { appDataDir?: string; onAnswer?(text: string): void } = {},
): Promise<SessionOutline> {
  const resolved = assertWorkspace(workspace);
  assertSessionId(sessionId);
  const meta = await verifySessionInWorkspace(client, resolved, sessionId);
  const appDataDir = options.appDataDir ?? defaultAppDataDir();
  const file = pickTranscriptFile(sessionId, appDataDir);
  const sizeBytes = await sessionSizeBytes(sessionId, appDataDir);
  const aiTitle = typeof meta.title === "string" && meta.title.trim()
    ? sanitizeSecrets(clip(meta.title, TITLE_MAX_CHARS))
    : null;
  const updatedAt = typeof meta.updatedAt === "string" && !Number.isNaN(Date.parse(meta.updatedAt))
    ? new Date(meta.updatedAt).toISOString()
    : new Date(0).toISOString();

  let firstPrompt: string | null = null;
  let compactSummary: string | null = null;
  let fromCenter = false;
  let userTurns = 0;
  const recent: string[] = [];

  if (file) {
    const stream = createReadStream(file, { encoding: "utf8" });
    try {
      const reader = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of reader) {
        if (!line.trim()) continue;
        const event = parseJsonLine(line);
        if (!event) continue;
        if (event.type === "CHECKPOINT" && typeof event.content === "string" && event.content.trim()) {
          compactSummary = event.content;
          continue;
        }
        if (options.onAnswer && event.type === "PLANNER_RESPONSE") {
          const calls = Array.isArray(event.tool_calls) ? event.tool_calls : [];
          const text = typeof event.content === "string" ? event.content.trim() : "";
          if (text && calls.length === 0) options.onAnswer(sanitizeSecrets(`[assistant:final_answer] ${text}`));
          continue;
        }
        if (event.type !== "USER_INPUT") continue;
        const text = unwrapUserInput(event.content);
        if (!text) continue;
        if (firstPrompt === null) {
          fromCenter = CENTER_PREAMBLE.test(text);
          firstPrompt = clip(text, OUTLINE_PROMPT_CHARS);
        }
        userTurns += 1;
        recent.push(clip(text, OUTLINE_PROMPT_CHARS));
        if (recent.length > OUTLINE_RECENT_PROMPTS) recent.shift();
      }
    } finally {
      stream.destroy();
    }
  } else {
    const replayed = await replayViaAcpLoad(client, resolved, sessionId);
    for (const item of replayed) {
      if (item.kind === "assistant" && options.onAnswer) {
        options.onAnswer(sanitizeSecrets(`[assistant] ${item.text}`));
        continue;
      }
      if (item.kind !== "user") continue;
      if (firstPrompt === null) {
        fromCenter = CENTER_PREAMBLE.test(item.text);
        firstPrompt = clip(item.text, OUTLINE_PROMPT_CHARS);
      }
      userTurns += 1;
      recent.push(clip(item.text, OUTLINE_PROMPT_CHARS));
      if (recent.length > OUTLINE_RECENT_PROMPTS) recent.shift();
    }
  }

  const strippedCompact = compactSummary
    ? compactSummary.replace(/^#\s*Resuming from a compaction\s*/i, "").trim()
    : null;
  const compactChars = strippedCompact ? [...strippedCompact].slice(0, OUTLINE_COMPACT_CHARS).join("") : null;

  return {
    sessionId,
    updatedAt,
    sizeBytes,
    aiTitle,
    firstPrompt: firstPrompt && sanitizeSecrets(firstPrompt),
    recentPrompts: (userTurns > OUTLINE_RECENT_PROMPTS ? recent : recent.slice(1)).map(sanitizeSecrets),
    compactSummary: compactChars ? sanitizeSecrets(compactChars) : null,
    userTurns,
    fromCenter,
  };
}

/* ---------- quota ---------- */

interface RawUsageBucket {
  id?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface RawUsageGroup {
  name?: unknown;
  buckets?: unknown;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function toQuotaWindow(bucket: RawUsageBucket | undefined, fallbackMinutes: number | null): AgyQuotaWindow | null {
  if (!bucket || typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) {
    return null;
  }
  const remaining = Math.max(0, Math.min(1, bucket.remaining_fraction));
  const resetsAt = typeof bucket.reset_time === "string" && bucket.reset_time.trim()
    ? bucket.reset_time.trim()
    : null;
  const windowMinutes = bucket.window === "5h" ? 300
    : bucket.window === "weekly" ? 10080
      : fallbackMinutes;
  return {
    usedPercent: clampPercent((1 - remaining) * 100),
    remainingPercent: clampPercent(remaining * 100),
    windowMinutes,
    resetsAt,
  };
}

function slugLimitId(name: string, buckets: RawUsageBucket[]): string {
  const firstId = buckets.find(b => typeof b.id === "string" && b.id.trim())?.id as string | undefined;
  if (firstId) {
    const prefix = firstId.replace(/-(?:5h|weekly)$/i, "");
    if (prefix) return prefix.slice(0, 64);
  }
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "agy";
}

export function parseAgyUsageJson(raw: string, fetchedAt = new Date().toISOString()): AgyQuota[] {
  const parsed = JSON.parse(raw) as {
    command?: { data?: { groups?: unknown } };
    error?: unknown;
  };
  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups)) {
    throw new Error("agy usage --json returned unexpected payload (missing command.data.groups)");
  }
  return groups.map(groupRaw => {
    const group = (groupRaw ?? {}) as RawUsageGroup;
    const label = typeof group.name === "string" && group.name.trim() ? sanitizeSecrets(group.name.trim()).slice(0, 128) : null;
    const buckets = Array.isArray(group.buckets) ? group.buckets as RawUsageBucket[] : [];
    const fiveHour = buckets.find(b => b.window === "5h");
    const weekly = buckets.find(b => b.window === "weekly");
    const exhausted = buckets.find(b => typeof b.remaining_fraction === "number" && b.remaining_fraction <= 0);
    const hasFractions = buckets.some(b => typeof b.remaining_fraction === "number");
    return {
      limitId: label ? slugLimitId(label, buckets) : (slugLimitId("agy", buckets) || null),
      label,
      primary: toQuotaWindow(fiveHour, 300),
      secondary: toQuotaWindow(weekly, 10080),
      usageAllowed: hasFractions ? !exhausted : null,
      limitReached: exhausted && typeof exhausted.id === "string" ? sanitizeSecrets(exhausted.id).slice(0, 128) : null,
      fetchedAt,
    };
  });
}

/**
 * Query live Antigravity quota buckets via `agy usage --json`.
 */
export async function readAgyQuota(options: {
  command?: string;
  prefixArgs?: string[];
  timeoutMs?: number;
} = {}): Promise<AgyQuota[]> {
  const command = options.command ?? "agy";
  const args = [...(options.prefixArgs ?? []), "usage", "--json"];
  const timeoutMs = options.timeoutMs ?? 9_000;
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawnExecutable(command, args, {
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      ...(process.platform !== "win32" ? { detached: true } : {}),
    });
    let out = "";
    let err = "";
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      fn();
    };
    const timer = setTimeout(() => {
      killChild(child, "SIGTERM");
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) killChild(child, "SIGKILL");
      }, 2_000);
      killTimer.unref();
      finish(() => reject(new Error(`agy usage timed out after ${timeoutMs / 1000}s`)));
    }, timeoutMs);
    timer.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (out.length < 1024 * 1024) out += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (err.length < 8192) err += chunk;
    });
    child.once("error", cause => finish(() => reject(new Error("failed to run agy usage", { cause }))));
    child.once("close", code => {
      if (code !== 0) {
        const detail = sanitizeSecrets(err.trim() || out.trim()).slice(0, 512);
        finish(() => reject(new Error(`agy usage exited (${code})${detail ? `: ${detail}` : ""}`)));
      } else {
        finish(() => resolve(out));
      }
    });
  });
  return parseAgyUsageJson(stdout);
}
