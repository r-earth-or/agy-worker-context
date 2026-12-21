import { type ChildProcess } from "node:child_process";
import os from "node:os";
import { createInterface } from "node:readline";
import { childEnv, killChild, spawnExecutable } from "./util.js";

/**
 * Minimal client for `agy acp --stdio`, Antigravity CLI's Agent Client Protocol
 * JSON-RPC 2.0 interface over stdio.
 *
 * One shared client serves context queries (session/list, session/load fallback)
 * and exits after a short idle period; each execution run spawns an isolated
 * client with `idleMs: 0` so concurrent runs and permission policies never
 * interfere with one another.
 */

export interface AcpClientOptions {
  /** Executable path or name, default `agy`. */
  command?: string;
  /** Extra arguments placed before `acp` (tests use this for a fake agy script). */
  prefixArgs?: string[];
  /** Extra arguments placed after `--stdio` (e.g. `--sandbox`, `--dangerously-skip-permissions`). */
  extraArgs?: string[];
  cwd?: string;
  requestTimeoutMs?: number;
  idleMs?: number;
}

export type AcpRequestId = number | string;
export type AcpNotificationListener = (method: string, params: unknown) => void;
export type AcpServerRequestHandler = (method: string, params: unknown) => Promise<unknown> | unknown;
export type AcpExitListener = (error: Error) => void;

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentCapabilities?: Record<string, unknown>;
  agentInfo?: { name?: string; version?: string };
  [key: string]: unknown;
}

export interface AcpClient {
  /** Ensures the process is started and initialized, returning initialize result. */
  ensureReady(): Promise<AcpInitializeResult>;
  request<T>(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<T>;
  notify(method: string, params?: unknown): void;
  onNotification(listener: AcpNotificationListener): () => void;
  onServerRequest(handler: AcpServerRequestHandler | null): void;
  onExit(listener: AcpExitListener): () => void;
  isAlive(): boolean;
  close(): Promise<void>;
}

export class AcpError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
}

export function createAcpClient(options: AcpClientOptions = {}): AcpClient {
  const command = options.command ?? "agy";
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const idleMs = options.idleMs ?? 30_000;
  let child: ChildProcess | null = null;
  let ready: Promise<AcpInitializeResult> | null = null;
  let nextId = 0;
  const pending = new Map<AcpRequestId, Pending>();
  const listeners = new Set<AcpNotificationListener>();
  const exitListeners = new Set<AcpExitListener>();
  let serverRequestHandler: AcpServerRequestHandler | null = null;
  let idleTimer: NodeJS.Timeout | undefined;
  let stderr = "";

  const failAll = (error: Error) => {
    for (const [id, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(error);
    }
  };

  const send = (message: object) => {
    if (child?.stdin?.writable) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    }
  };

  const call = (method: string, params: unknown, timeoutOverride?: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (!child?.stdin?.writable) {
        reject(new AcpError(`agy acp: cannot send ${method}, process is not running`));
        return;
      }
      const id = ++nextId;
      const effectiveTimeout = timeoutOverride !== undefined ? timeoutOverride : requestTimeoutMs;
      let timer: NodeJS.Timeout | undefined;
      if (effectiveTimeout > 0) {
        timer = setTimeout(() => {
          pending.delete(id);
          reject(new AcpError(`agy acp: ${method} timed out after ${effectiveTimeout / 1000}s`));
        }, effectiveTimeout);
        timer.unref();
      }
      pending.set(id, { resolve, reject, timer });
      send({ id, method, ...(params !== undefined && { params }) });
    });

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: {
      id?: unknown;
      method?: unknown;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;

    const hasId = typeof message.id === "number" || typeof message.id === "string";

    // Response to one of our requests (no `method`).
    if (hasId && message.method === undefined) {
      const id = message.id as AcpRequestId;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new AcpError(message.error.message ?? "agy acp error", message.error.code));
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    // Server -> client request (note: agy acp sends string IDs like "1").
    if (hasId && typeof message.method === "string") {
      const reqId = message.id as AcpRequestId;
      if (serverRequestHandler) {
        Promise.resolve(serverRequestHandler(message.method, message.params)).then(
          result => send({ id: reqId, result: result ?? {} }),
          err => {
            const msg = err instanceof Error ? err.message : String(err);
            const code = msg.startsWith("unsupported server request") ? -32601 : -32603;
            send({ id: reqId, error: { code, message: msg } });
          },
        );
      } else {
        send({ id: reqId, error: { code: -32601, message: `method not supported by client: ${message.method}` } });
      }
      return;
    }

    // Server notification.
    if (!hasId && typeof message.method === "string") {
      for (const listener of listeners) {
        try {
          listener(message.method, message.params);
        } catch {
          // isolate listener errors
        }
      }
    }
  };

  const start = (): Promise<AcpInitializeResult> => {
    stderr = "";
    const args = [...(options.prefixArgs ?? []), "acp", "--stdio", ...(options.extraArgs ?? [])];
    const proc = spawnExecutable(command, args, {
      cwd: options.cwd ?? os.homedir(),
      env: childEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      ...(process.platform !== "win32" ? { detached: true } : {}),
    });
    child = proc;
    proc.stdin?.on("error", () => {});
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk.slice(0, 8192 - stderr.length);
    });
    createInterface({ input: proc.stdout! }).on("line", handleLine);
    const onGone = (error: Error) => {
      if (child === proc) {
        child = null;
        ready = null;
      }
      failAll(error);
      for (const listener of exitListeners) {
        try {
          listener(error);
        } catch {
          // isolate listener errors
        }
      }
    };
    proc.once("error", cause => onGone(new AcpError(`failed to start agy acp: ${cause.message}`)));
    proc.once("exit", (code, signal) => {
      const detail = stderr.trim();
      onGone(new AcpError(`agy acp exited (${code ?? signal})${detail ? `: ${detail}` : ""}`));
    });
    return call("initialize", { protocolVersion: 1, clientCapabilities: {} }) as Promise<AcpInitializeResult>;
  };

  const touch = () => {
    if (idleMs <= 0) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (pending.size === 0) void close();
      else touch();
    }, idleMs);
    idleTimer.unref();
  };

  const ensureReady = (): Promise<AcpInitializeResult> => {
    touch();
    if (!ready) {
      ready = start();
      ready.catch(() => {
        void close();
      });
    }
    return ready;
  };

  function close(): Promise<void> {
    clearTimeout(idleTimer);
    const proc = child;
    child = null;
    ready = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>(resolve => {
      proc.once("exit", () => resolve());
      proc.once("error", () => resolve());
    });
    proc.stdin?.end();
    killChild(proc, "SIGTERM");
    const force = setTimeout(() => killChild(proc, "SIGKILL"), 3_000);
    force.unref();
    return exited.finally(() => clearTimeout(force));
  }

  return {
    ensureReady,
    async request<T>(method: string, params?: unknown, callOptions?: { timeoutMs?: number }): Promise<T> {
      touch();
      await ensureReady();
      try {
        return await call(method, params, callOptions?.timeoutMs) as T;
      } finally {
        touch();
      }
    },
    notify(method: string, params?: unknown): void {
      send({ method, ...(params !== undefined && { params }) });
    },
    onNotification(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onServerRequest(handler) {
      serverRequestHandler = handler;
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => { exitListeners.delete(listener); };
    },
    isAlive() {
      return child !== null && child.exitCode === null && child.signalCode === null && Boolean(child.stdin?.writable);
    },
    close,
  };
}
