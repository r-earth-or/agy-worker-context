import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// Sanitization kept in sync with superagent-core src/shared/diagnostics.ts
// (sanitizeSecrets). The repositories are independent, so the helper lives here
// instead of importing across repo boundaries.
export function sanitizeSecrets(text: string): string {
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= 12 && /(?:TOKEN|PASSWORD|SECRET|ACCESS_KEY|API_?KEY)$/i.test(name)) {
      text = text.replaceAll(value, () => "[redacted]");
    }
  }
  return text
    .replace(/(\bBearer\s+)[^\s"',;]+/gi, "$1[redacted]")
    .replace(/(\b(?:api[_-]?key|password|passwd|credential|(?:access|refresh|auth|api|bearer|session|secret|client|id|oauth|csrf|worker|cli|web|bot|private|public)[_-]?token|token(?![s\w])|secret)["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s&,;}]+)/gi, "$1[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@");
}

/** Case-insensitive PATH lookup (Windows environments often preserve `Path`). */
export function pathEnvValue(env: NodeJS.ProcessEnv): string {
  const entry = Object.entries(env).find(([key]) => key.toLowerCase() === "path");
  return entry?.[1] ?? "";
}

function unwrapWindowsCmdShim(shimPath: string): string | null {
  let content: string;
  try {
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }
  const match = /["']?%~?dp0%?\\?([^"'\r\n]+?\.(?:c|m)?js)["']?/i.exec(content);
  if (!match?.[1]) return null;
  const candidate = path.resolve(path.dirname(shimPath), match[1].replace(/\\/g, path.sep));
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a bare command name on PATH (checking .exe/.cmd/.bat on Windows).
 * Absolute or relative paths are returned unchanged (except unwrapping Windows
 * .cmd/.bat shims to their JS entrypoint when possible).
 */
export function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const isExecutableFile = (candidate: string): boolean => {
    try {
      if (!statSync(candidate).isFile()) return false;
      accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const finalize = (candidate: string): string =>
    platform === "win32" && /\.(cmd|bat)$/i.test(candidate)
      ? unwrapWindowsCmdShim(candidate) ?? candidate
      : candidate;

  if (path.isAbsolute(command) || command.includes(path.sep) || command.includes("/") || command.includes("\\")) {
    return finalize(command);
  }
  const delim = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnvValue(env).split(delim)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (isExecutableFile(candidate)) return finalize(candidate);
    }
  }
  return command;
}

/**
 * Spawn an executable, resolving Windows .exe/.cmd/.bat shims, unwrapping JS
 * shims directly via node, and falling back to shell: true only for unwrapped
 * .cmd/.bat scripts (Node refuses to spawn them directly).
 */
export function spawnExecutable(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const exe = resolveExecutable(command, options.env ?? process.env);
  if (process.platform === "win32") {
    const hide = options.stdio !== "inherit";
    if (/\.(js|mjs|cjs)$/i.test(exe)) {
      return spawn(process.execPath, [exe, ...args], { ...options, ...(hide && { windowsHide: true }) });
    }
    if (/\.(cmd|bat)$/i.test(exe)) {
      const quoted = exe.includes(" ") ? `"${exe}"` : exe;
      return spawn(quoted, args, { ...options, shell: true, ...(hide && { windowsHide: true }) });
    }
    return spawn(exe, args, { ...options, ...(hide && { windowsHide: true }) });
  }
  return spawn(exe, args, options);
}

/** The worker's own credentials never reach agy or anything it runs. */
export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SUPERAGENT_")) delete env[key];
  }
  return env;
}

// On POSIX the child is spawned detached as its own process group leader, so
// a negative-pid kill reaches everything agy spawned. On Windows, taskkill
// terminates the process tree before falling back to child.kill.
export function killChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid) {
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        killer.on("error", () => {});
        killer.unref();
      } catch {
        // Fall through to plain kill below.
      }
    } else {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // The group is already gone; fall through to the plain kill.
      }
    }
  }
  child.kill(signal);
}

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

/** Cut text at a byte budget without splitting a UTF-8 sequence. */
export function sliceBytes(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= budget) return text;
  const buffer = Buffer.from(text, "utf8");
  let end = budget;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  return sliceBytes(text, maxBytes);
}

function stripExtendedPrefix(p: string): string {
  return process.platform === "win32" && p.startsWith("\\\\?\\") ? p.slice(4) : p;
}

export function normalizeWorkspaceKey(p: string): string {
  const resolved = stripExtendedPrefix(path.resolve(p));
  let canonical = resolved;
  try {
    canonical = stripExtendedPrefix(realpathSync(resolved));
  } catch {
    // Path may no longer exist locally; compare resolved form.
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function sameWorkspacePath(a: string, b: string): boolean {
  const ra = stripExtendedPrefix(path.resolve(a));
  const rb = stripExtendedPrefix(path.resolve(b));
  const direct = process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  if (direct) return true;
  return normalizeWorkspaceKey(ra) === normalizeWorkspaceKey(rb);
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
