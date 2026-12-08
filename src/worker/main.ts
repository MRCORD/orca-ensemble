// The plugin's worker: Orca starts it when the plugin is enabled (it has hooks and a status bar item, so it stays up).
import { chmodSync, realpathSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { toJson } from "../shared/json";
import { PLUGIN_MESSAGE_PREFIX } from "../shared/modes";
import { dataDir, socketPath } from "../shared/paths";
import type { ShimExec, ShimExecResult, ShimRequest } from "../shared/ipc";
import type { Caller } from "./caller";
import type { AppState } from "../shared/views";
import { OrcaAdapter, type OrcaWorker } from "./adapter";
import { createApi } from "./api";
import { CLIENT_BIN, handleClient } from "./client";
import { installClientCommand, removeCurrent, writeCurrent } from "./client-install";
import { handleShim, initCollaboration, lastMessage, noteAgentWorking, onAgentStatus, startSweep } from "./collab";
import { onAgentLaunch, onAgentPrompt, type HookDeps } from "./hooks";
import { listenRetrying, privateSocketFolder } from "./listen";
import { PresetEdits } from "./preset-edits";
import { Store } from "./store";
import { teamOfLead } from "./teams";
import { adoptVersionData, versionSockets } from "./versions";
import { browserHandler, openInBrowser, startWebServer } from "./web";

const pluginRoot = (() => {
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    return realpathSync(join(here, ".."));
  } catch {
    return join(here, "..");
  }
})();

let locale = "en";
/** Logs every agent status change to `orca plugin logs`; on while the plugin is young. */
const debugStatus = false;

export default async function activate(orca: OrcaWorker): Promise<void> {
  const adapter = new OrcaAdapter(orca);
  // The sessions and runs an earlier version kept under its own folder, once (see versions.ts).
  try {
    const adopted = adoptVersionData(pluginRoot);
    if (adopted) orca.log(`${PLUGIN_MESSAGE_PREFIX} took over the sessions and runs in ${adopted}`);
  } catch (error) {
    orca.log(`${PLUGIN_MESSAGE_PREFIX} could not take over an earlier version's sessions: ${String(error)}`);
  }
  const store = new Store(dataDir(pluginRoot));
  await store.load();
  initCollaboration(adapter, store, (lead) => teamOfLead(orca, lead), join(pluginRoot, "bin", "agent-team"));
  const problems: string[] = [];
  if (!adapter.cliPath) problems.push("The orca CLI was not found beside Orca, so members can't be started or messaged in the background.");

  const settings = async (): Promise<AppState["settings"]> => {
    const read: Record<string, unknown> = (await orca.host.call<{ settings: Record<string, unknown> }>("settings.get", {}).catch(() => ({ settings: {} as Record<string, unknown> }))).settings;
    const language = read.language === "zh" || read.language === "en" ? read.language : "auto";
    return { language, directive: read.nativeDirective !== false, defaultTeam: typeof read.defaultTeam === "string" ? read.defaultTeam : "" };
  };

  // ----- The browser view (overview and run reports): only the calls in BROWSER_CALLS, over HTTP on 127.0.0.1.
  const web = startWebServer({
    reportHtml: join(pluginRoot, "dist", "run-report.html"),
    overviewHtml: join(pluginRoot, "dist", "overview.html"),
    handler: (name) => browserHandler(api, name),
    log: (message) => orca.log(message),
  });

  // ----- Panels: one request handler per API method; changes are pushed so panels refresh.
  // A preset saved in the team editor reaches the panels as a change too.
  const presetEdits = new PresetEdits(orca, () => store.onChange(null));
  void presetEdits.restore().catch(() => undefined);
  const api = createApi({ adapter, store, settings, locale: () => locale, problems: () => problems, browser: { url: web.url, open: (url) => openInBrowser(url) }, presetEdits });
  for (const [name, handler] of Object.entries(api)) {
    orca.panels.handle(`api.${name}`, async (input: { locale?: string } & Record<string, unknown>) => {
      if (input && typeof input.locale === "string") locale = input.locale;
      // The answer must be plain JSON too (see shared/json.ts).
      return toJson(await (handler as (input: unknown) => unknown)(input ?? {}));
    });
  }
  let pending: ReturnType<typeof setTimeout> | null = null;
  const changed = new Set<string>();
  store.onChange = (runId) => {
    if (runId) changed.add(runId);
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      const runs = [...changed];
      changed.clear();
      try {
        orca.panels.post("changed", { runs });
      } catch {
        // No panel open.
      }
      web.post("changed", { runs });
      void updateStatusBar();
    }, 400);
  };

  // ----- Status bar: what the teams are doing.
  async function updateStatusBar(): Promise<void> {
    const active = store.activeRuns();
    const working = active.reduce((sum, run) => sum + run.members.filter((member) => member.state === "working").length, 0);
    // A red PR of a live session needs the user as much as a member that waits for them: its lead was told, and may not be able to act.
    const live = new Set(store.leads().filter((lead) => !lead.endedAt).map((lead) => lead.terminalId));
    const redPr = store.members().some((member) => live.has(member.leadTerminalId) && member.pr?.state === "open" && (member.pr.verdict === "fail" || member.pr.verdict === "infra"));
    const attention = redPr || active.some((run) => run.members.some((member) => member.state === "attention"));
    const briefs = store.leads().filter((lead) => lead.brief && !lead.endedAt).length;
    const zh = locale.toLowerCase().startsWith("zh");
    const text = active.length
      ? zh ? `团队 ${active.length} · ${working} 工作中${briefs ? ` · ${briefs} 待确认` : ""}` : `Teams ${active.length} · ${working} working${briefs ? ` · ${briefs} to confirm` : ""}`
      : briefs ? (zh ? `团队 · ${briefs} 待确认` : `Teams · ${briefs} to confirm`) : zh ? "团队" : "Teams";
    await orca.host.call("statusBar.update", { id: "teams", text, icon: "bot", tone: attention ? "warning" : briefs ? "accent" : working ? "success" : "neutral", tooltip: zh ? "智能体团队：打开面板" : "Ensemble: open the panel", visible: true }).catch(() => undefined);
  }
  void updateStatusBar();

  // ----- Agent status
  orca.events.on("agent.status.changed", (payload) => {
    // A chat's status carries no terminal id: its pane key names the chat.
    const terminalId = OrcaAdapter.handleOf(payload) ?? undefined;
    if (process.env.AGENT_TEAM_DEBUG || debugStatus) {
      const role = store.lead(terminalId) ? "lead" : store.member(terminalId)?.title ?? "-";
      orca.log(`status ${role} ${terminalId?.slice(5, 13)} ${payload.state} main=${payload.mainAgent?.state ?? "-"}/${payload.mainAgent?.outcome ?? "-"}`);
    }
    adapter.noteStatus({ ...payload, terminalId });
    void onAgentStatus({ ...payload, terminalId }).catch((error) => orca.log(`status: ${String(error)}`));
  });
  orca.events.on("workspace.removed", (payload: { workspaceId: string; path: string }) => {
    void (async () => {
      for (const lead of store.leads()) if (lead.path === payload.path && !lead.endedAt) await store.patchLead(lead.terminalId, { endedAt: new Date().toISOString() });
    })();
  });

  // ----- Hooks
  const hookDeps: HookDeps = {
    orca,
    store,
    pluginRoot,
    socket: socketPath(pluginRoot),
    nodeBin: process.execPath,
    settings: async () => {
      const value = await settings();
      return { directive: value.directive, defaultTeam: value.defaultTeam, language: value.language };
    },
    locale: () => locale,
  };
  orca.hooks.on("agent.launch.before", async (event, next) => next(await onAgentLaunch(hookDeps, event).catch((error) => {
    orca.log(`launch hook: ${String(error)}`);
    return event;
  })));
  orca.hooks.on("agent.prompt.before", async (event, next) => {
    const changedPrompt = await onAgentPrompt(hookDeps, event, async (terminalId) => {
      const row = adapter.agents.get(terminalId);
      const context = await adapter.focusedWorkspace().catch(() => null);
      const workspaceId = row?.workspaceId ?? context?.workspaceId ?? null;
      const path = workspaceId?.includes("::") ? workspaceId.slice(workspaceId.indexOf("::") + 2) : null;
      return path ? { workspaceId, path } : null;
    }).catch(() => null);
    return next(changedPrompt ?? event);
  });

  // ----- Commands
  orca.commands.register("ensemble.openLatestReport", async () => {
    const run = store.allRuns().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (!run) return locale.startsWith("zh") ? "还没有团队运行。" : "No team run yet.";
    const result = await api.openReport({ runId: run.id });
    return result.ok ? undefined : result.error;
  });
  orca.commands.register("ensemble.installCommand", async () => {
    const zh = locale.startsWith("zh");
    try {
      const path = installClientCommand(homedir());
      return zh
        ? `已安装 ${path}。其他 agent 或终端可以运行 \`${CLIENT_BIN} help\` 来驱动团队（需要 ~/.local/bin 在 PATH 上，否则用完整路径）。`
        : `Installed ${path}. Other agents and shells can run \`${CLIENT_BIN} help\` to drive teams (with ~/.local/bin on the PATH, or by its full path).`;
    } catch (error) {
      return zh ? `安装失败：${String(error)}` : `Could not install the command: ${String(error)}`;
    }
  });
  orca.commands.register("ensemble.startHere", async () => {
    await orca.host.call("commands.run", { action: "sidebar.right.toggle" }).catch(() => undefined);
    return locale.startsWith("zh") ? "在右侧「智能体团队」面板里选择团队并开始。也可以在新 agent 的第一条消息开头写 @team。" : "Pick a team in the Ensemble panel on the right and start. You can also begin a new agent's first prompt with @team.";
  });

  // ----- The agents' `agent-team` command: on the plugin's socket, and on the sockets earlier versions served, which
  // the agents they started still call.
  const servers = [socketPath(pluginRoot), ...versionSockets(pluginRoot)].map((path) =>
    serveShim(path, (request, caller) => {
      // `orca-ensemble`, from any shell: the panel's actions, for other agents and people.
      if (request.client) return handleClient(request, { api, lastReply: lastMessage, send: (id, text) => adapter.send(id, text), state: (id) => adapter.stateOf(id), workspaces: () => adapter.listWorkspaces() });
      if (request.terminalId) noteAgentWorking(request.terminalId);
      return handleShim(request, caller);
    }, (message) => orca.log(message)),
  );
  try {
    writeCurrent(homedir(), { socket: socketPath(pluginRoot), pluginRoot, node: process.execPath, pid: process.pid });
  } catch {
    // `orca-ensemble` still finds this plugin by its own folder.
  }
  const stopSweep = startSweep();

  // Leads whose terminal is gone end; checked now and then, not on every view.
  const liveness = setInterval(() => {
    void (async () => {
      for (const lead of store.leads().filter((entry) => !entry.endedAt)) {
        const seen = adapter.agents.get(lead.terminalId);
        if (seen && Date.now() - seen.at < 120_000) continue;
        if (!(await adapter.terminalAlive(lead.terminalId))) await store.patchLead(lead.terminalId, { endedAt: new Date().toISOString() });
      }
      await store.prune();
    })().catch(() => undefined);
  }, 120_000);
  liveness.unref?.();

  orca.log(`${PLUGIN_MESSAGE_PREFIX} ready: socket ${socketPath(pluginRoot)}, data ${dataDir(pluginRoot)}, cli ${adapter.cliPath ?? "missing"}`);
  deactivateHandlers.push(() => {
    stopSweep();
    clearInterval(liveness);
    for (const server of servers) server.close();
    web.close();
    presetEdits.close();
    removeCurrent(homedir(), process.pid);
  });
}

const deactivateHandlers: Array<() => void> = [];

export function deactivate(): void {
  for (const handler of deactivateHandlers.splice(0)) handler();
}

/**
 * Serves `agent-team` on a Unix socket (a named pipe on Windows). Protocol 1: one JSON request line in, one JSON
 * response out. Protocol 2 (the request says `protocol: 2`): while the request is handled, the worker may send `exec`
 * lines, which the command runs as `orca <args> --json` in its own shell and answers with `exec-result` lines; the reply
 * line ends the connection.
 */
function serveShim(path: string, handle: (request: ShimRequest, caller: Caller | null) => Promise<{ text: string; isError: boolean; data?: unknown }>, log: (message: string) => void): Server {
  // Only in a folder of this user's alone: no one else can make the socket first, or reach it.
  const problem = privateSocketFolder(path);
  if (problem) {
    log(`agent-team socket: not served at ${path}: ${problem}`);
    return createServer();
  }
  // A pipe can't be removed (trying connects to whoever holds it), and goes away with its last holder.
  if (process.platform !== "win32") {
    try {
      unlinkSync(path);
    } catch {
      // No stale socket.
    }
  }
  const server = createServer((socket) => {
    let buffer = "";
    let request: ShimRequest | null = null;
    let next = 1;
    let closed = false;
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
    const settleAll = (error: Error) => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      pending.clear();
    };
    socket.setEncoding("utf8");
    socket.on("close", () => {
      closed = true;
      settleAll(new Error("The agent-team command went away."));
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        if (request) {
          // An answer to one of our exec lines.
          let answer: ShimExecResult;
          try {
            answer = JSON.parse(line) as ShimExecResult;
          } catch {
            continue;
          }
          const entry = answer?.kind === "exec-result" ? pending.get(answer.id) : undefined;
          if (!entry) continue;
          pending.delete(answer.id);
          clearTimeout(entry.timer);
          if (answer.ok) entry.resolve(answer.result);
          else entry.reject(Object.assign(new Error(answer.error || "orca CLI failed"), { code: answer.code }));
          continue;
        }
        try {
          request = JSON.parse(line) as ShimRequest;
        } catch {
          socket.end(JSON.stringify({ text: "Malformed request.", isError: true }) + "\n");
          return;
        }
        const live = request;
        const twoWay = (live.protocol ?? 1) >= 2 && !!live.terminalId;
        const caller: Caller | null = twoWay
          ? {
              handle: live.terminalId!,
              exec: <T,>(args: string[], timeoutMs = 120_000) =>
                new Promise<T>((resolve, reject) => {
                  if (closed) return reject(new Error("The agent-team command went away."));
                  const id = next++;
                  const timer = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error(`orca ${args.slice(0, 2).join(" ")} timed out in the agent's shell`));
                  }, timeoutMs + 5_000);
                  pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
                  const message: ShimExec = { kind: "exec", id, args, timeoutMs };
                  socket.write(JSON.stringify(message) + "\n");
                }),
            }
          : null;
        const finish = (response: { text: string; isError: boolean; data?: unknown }) => {
          settleAll(new Error("The request finished."));
          if (!closed) socket.end(JSON.stringify(twoWay ? { kind: "reply", ...response } : response) + "\n");
        };
        void handle(live, caller).then(finish, (error) => finish({ text: String(error), isError: true }));
      }
    });
    socket.on("error", () => undefined);
  });
  // Only this user may talk to the plugin: `orca-ensemble` can start agents. (A Windows pipe has no mode to set.)
  if (process.platform !== "win32") {
    server.on("listening", () => {
      try {
        chmodSync(path, 0o600);
      } catch {
        // The folder's own permissions still apply.
      }
    });
  }
  listenRetrying(server, path, log);
  return server;
}
