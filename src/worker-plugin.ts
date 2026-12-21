import { createAgyPlugin, type AgyRunInput } from "./index.js";

/**
 * Superagent Worker entry (plugin API 1), named by `superagent.entry` in
 * package.json. The Worker imports this module and calls createWorkerPlugin
 * with its host settings; the returned object is the contract the Worker
 * dispatches through.
 */
export const PLUGIN_API_VERSION = 1;

export interface PluginHost {
  apiVersion: number;
  command?: string;
  model?: string;
  sessionBriefs: boolean;
  log(message: string): void;
}

interface RunInput {
  workspace: string;
  taskId: string;
  bindingId: string;
  harnessSessionRef: string;
  reportCommand: string;
  goal: string;
  title?: string;
  brief: AgyRunInput["brief"];
  signal: AbortSignal;
  detachSignal?: AbortSignal;
  onNativeStarted(harnessSessionRef: string): void;
  onActivity?: AgyRunInput["onActivity"];
  onProgress?: AgyRunInput["onProgress"];
  onActiveTool?: AgyRunInput["onActiveTool"];
  onRuntimeMeta?: AgyRunInput["onRuntimeMeta"];
  registerSteer?: AgyRunInput["registerSteer"];
  askCenter?: AgyRunInput["askCenter"];
}

/** fork has no center protocol yet: declare only what the Worker serves. */
const UNSERVED = new Set(["fork"]);

export function createWorkerPlugin(host: PluginHost) {
  if (host.apiVersion !== PLUGIN_API_VERSION) throw new Error(`unsupported plugin API ${host.apiVersion}`);
  const plugin = createAgyPlugin({
    ...(host.command && { command: host.command }),
    ...(host.model && { model: host.model }),
    sessionBriefs: host.sessionBriefs,
  });
  const native = <T extends { harnessSessionRef: string }>({ harnessSessionRef: _ref, ...rest }: T) => rest;
  return {
    id: plugin.id,
    harness: "agy",
    label: plugin.label,
    ...(host.model && { model: host.model }),
    capabilities: plugin.capabilities.filter(name => !UNSERVED.has(name)),
    appearance: plugin.appearance,
    sessions: plugin.sessions,
    quota: () => plugin.quota(),
    discoverWorkspaces: () => plugin.sessions.discoverWorkspaces(),
    run: async (action: "start" | "resume", input: RunInput) => {
      const outcome = action === "start"
        ? await plugin.start({ ...native(input), onNativeStarted: input.onNativeStarted })
        : await plugin.resume({ ...native(input), sessionId: input.harnessSessionRef, onNativeStarted: input.onNativeStarted });
      return { summary: outcome.summary, ...(outcome.report && { report: outcome.report }) };
    },
    attach: (input: Omit<RunInput, "brief" | "signal" | "onNativeStarted">) =>
      plugin.attach({ ...native(input), sessionId: input.harnessSessionRef }),
    close: () => plugin.close(),
  };
}
