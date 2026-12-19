import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// Mirrors every oh-my-openagent subagent delegation into its own Herdr pane
// or tab by attaching to the real child OpenCode session in the new pane.
// Observation only — native task-tool delegation is untouched, and there is
// no double execution: the pane shows the genuine session, which persists on
// disk and stays re-attachable.
//
// OpenCode v2 plugin module shape: default export is `{ id, setup }`. The
// shared v2 background server may not inherit HERDR_PANE_ID/HERDR_WORKSPACE_ID,
// so the host pane is resolved from Herdr's pane list by the parent OpenCode
// session id (falling back to HERDR_PANE_ID when present).
//
// No-ops entirely when not inside a Herdr-managed pane or when the herdr
// binary is unavailable. Herdr calls are best-effort with timeouts — they must
// never affect delegation.
//
// Config (env vars, read once at plugin load):
//   HERDR_SUBAGENT_PANES=0            disable entirely
//   HERDR_SUBAGENT_PLACEMENT=tab      new tab per subagent (default: split)
//   HERDR_SUBAGENT_DIRECTION=down     stack subagent panes below the main pane
//                                     (default: down; right = columns beside it)
//   HERDR_SUBAGENT_RATIO=0.4          main pane's share of the first split
//                                     (split placement only; 0.1-0.9)
//   HERDR_SUBAGENT_MAX_STACK=2        max subagent panes stacked in the main
//                                     tab; extra subagents open in new tabs so
//                                     every pane stays readable
//   HERDR_SUBAGENT_LIFECYCLE=keep     leave pane open when subagent goes
//                                     idle (default: close_on_done)
//   HERDR_SUBAGENT_MAX_PANES=8        cap on concurrent mirror panes
//   OPENCODE_SERVER=<url>             optional override passed to `opencode --server`
//   HERDR_BIN_PATH=<path>             optional herdr executable override

const SOURCE = "oh-my-openagent:subagent";
const HERDR_TIMEOUT_MS = 5000;
const HERDR_MAX_STDOUT_BYTES = 2_000_000;
const HERDR_MAX_STDERR_BYTES = 200_000;
const SESSION_READY_ATTEMPTS = 10;
const SESSION_READY_DELAY_MS = 300;

// Debug log — confirms the plugin loaded and records every decision.
// Tail it with: tail -f ~/.local/share/herdr-subagent-panes/plugin.log
const LOG_DIR = join(homedir(), ".local", "share", "herdr-subagent-panes");
const LOG_FILE = join(LOG_DIR, "plugin.log");
let logDirReady = false;
const log = (message: string) => {
  try {
    if (!logDirReady) {
      mkdirSync(LOG_DIR, { recursive: true });
      logDirReady = true;
    }
    appendFileSync(LOG_FILE, `${new Date().toISOString()} [pid ${process.pid}] ${message}\n`);
  } catch {
    // logging must never break the plugin
  }
};

const env = (key: string): string | undefined => {
  const value = process.env[key]?.trim();
  return value ? value : undefined;
};

type SessionInfo = {
  id?: string;
  sessionID?: string;
  parentID?: string;
  title?: string;
  agent?: string;
  directory?: string;
  location?: { directory?: string };
};

type PluginEvent = {
  id?: string;
  created?: number;
  type?: string;
  data?: Record<string, any>;
  properties?: Record<string, any>;
  location?: { directory?: string };
};

type EventSubscription = {
  types?: string[];
  signal?: AbortSignal;
};

type PluginContext = {
  location?: {
    directory?: string;
    workspaceID?: string;
    project?: { directory?: string };
  };
  event: {
    subscribe(options: EventSubscription): AsyncIterable<PluginEvent>;
  };
  session: {
    get(input: { sessionID: string }): Promise<SessionInfo | undefined>;
  };
};

type HostPane = {
  paneId: string;
  workspaceId?: string;
};

type SplitDirection = "down" | "right";

// Herdr splits the target pane into [existing, new] and gives the existing
// pane `ratio` of the split area. Splitting the same main pane for every
// subagent therefore shrinks the main pane geometrically. Instead keep a
// chain of subagent panes below/right of the main pane: the first split gives
// the main pane a fixed share, then each new subagent splits the last pane in
// the stack and split ratios are rebalanced so all subagents get equal space.
type SubagentStack = {
  hostPaneId: string;
  direction: SplitDirection;
  /** Subagent panes in stack order (index 0 is closest to the main pane). */
  panes: string[];
  /** Ratio of split i: panes[i] (first child) vs the rest of the stack. */
  ratios: number[];
};

type AgentReportState = "working" | "idle" | "blocked" | "unknown";

type MirrorRecord = {
  sessionId: string;
  parentID: string;
  paneId: string;
  /** Herdr-reported agent label. Prefixed so it can never collide with a built-in agent. */
  agent: string;
  directory: string;
  seq: number;
};

type SharedState = {
  seenSessions: Set<string>;
  skippedSessions: Set<string>;
  panesBySession: Map<string, string>;
  hostPaneCache: Map<string, HostPane>;
  stacksByHostPane: Map<string, SubagentStack>;
  stackLock: Promise<void>;
  mirrorsBySession: Map<string, MirrorRecord>;
  sessionStates: Map<string, AgentReportState>;
  seenEventIds: Set<string>;
};

// OpenCode v2 may instantiate a plugin per location within the same server
// process. Share session/host maps so the same child session can never be
// mirrored twice across instances.
const sharedStateStore = globalThis as typeof globalThis & {
  __herdrSubagentPanesState?: SharedState;
};
const sharedState: SharedState = (sharedStateStore.__herdrSubagentPanesState ??= {
  seenSessions: new Set<string>(),
  skippedSessions: new Set<string>(),
  panesBySession: new Map<string, string>(),
  hostPaneCache: new Map<string, HostPane>(),
  stacksByHostPane: new Map<string, SubagentStack>(),
  stackLock: Promise.resolve(),
  mirrorsBySession: new Map<string, MirrorRecord>(),
  sessionStates: new Map<string, AgentReportState>(),
  seenEventIds: new Set<string>(),
});
// Defensively fill fields if an older plugin instance created the shared state.
sharedState.skippedSessions ??= new Set<string>();
sharedState.stacksByHostPane ??= new Map<string, SubagentStack>();
sharedState.stackLock ??= Promise.resolve();
sharedState.mirrorsBySession ??= new Map<string, MirrorRecord>();
sharedState.sessionStates ??= new Map<string, AgentReportState>();
sharedState.seenEventIds ??= new Set<string>();

const HOST_EVENT_TYPES = [
  "session.created",
  "session.renamed",
  "session.idle",
  "session.deleted",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
];

export const HerdrSubagentPanesPlugin = {
  id: "herdr.subagent-panes",
  setup(context: PluginContext) {
    const hostPaneIdFromEnv = env("HERDR_PANE_ID");
    const workspaceIdFromEnv = env("HERDR_WORKSPACE_ID");

    if (env("HERDR_SUBAGENT_PANES") === "0") {
      log("loaded but disabled: HERDR_SUBAGENT_PANES=0");
      return;
    }
    if (!context?.event?.subscribe || !context?.session?.get) {
      log("loaded but disabled: OpenCode v2 plugin context missing event/session APIs");
      return;
    }

    const directory = context.location?.directory ?? process.cwd();
    const placement = env("HERDR_SUBAGENT_PLACEMENT") === "tab" ? "tab" : "split";
    const direction: SplitDirection = env("HERDR_SUBAGENT_DIRECTION") === "right" ? "right" : "down";
    const rawRatio = Number(env("HERDR_SUBAGENT_RATIO") ?? "0.4");
    const ratio = Number.isFinite(rawRatio) && rawRatio > 0 ? Math.min(0.9, Math.max(0.1, rawRatio)) : 0.4;
    const lifecycle = env("HERDR_SUBAGENT_LIFECYCLE") === "keep" ? "keep" : "close_on_done";
    const maxPanes = Number(env("HERDR_SUBAGENT_MAX_PANES") ?? "8") || 8;
    const rawMaxStack = Number(env("HERDR_SUBAGENT_MAX_STACK") ?? "2");
    const maxStack = Number.isFinite(rawMaxStack) ? Math.max(0, Math.floor(rawMaxStack)) : 2;
    const herdrBin = env("HERDR_BIN_PATH") ?? "herdr";

    log(
      `active: pane=${hostPaneIdFromEnv ?? "(resolved per session)"} ` +
        `workspace=${workspaceIdFromEnv ?? "(resolved per session)"} ` +
        `placement=${placement} direction=${direction} ratio=${ratio} ` +
        `maxStack=${maxStack} lifecycle=${lifecycle} dir=${directory}`,
    );

    const {
      seenSessions,
      skippedSessions,
      hostPaneCache,
      stacksByHostPane,
      mirrorsBySession,
      sessionStates,
      seenEventIds,
    } = sharedState;

    const herdr = (args: string[]): Promise<any | undefined> =>
      new Promise((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;

        const finish = (value: any | undefined) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(value);
        };

        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(herdrBin, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
        } catch (error) {
          log(`herdr spawn failed: herdr ${args.join(" ")} :: ${String(error).slice(0, 300)}`);
          finish(undefined);
          return;
        }

        timer = setTimeout(() => {
          log(`herdr timeout (${HERDR_TIMEOUT_MS}ms): herdr ${args.join(" ")}`);
          try {
            child.kill("SIGKILL");
          } catch {
            // process may already be gone
          }
          finish(undefined);
        }, HERDR_TIMEOUT_MS);

        child.stdout?.on("data", (chunk: Buffer) => {
          if (stdoutBytes < HERDR_MAX_STDOUT_BYTES) {
            stdoutChunks.push(chunk);
            stdoutBytes += chunk.length;
          }
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          if (stderrBytes < HERDR_MAX_STDERR_BYTES) {
            stderrChunks.push(chunk);
            stderrBytes += chunk.length;
          }
        });
        child.on("error", (error) => {
          if (settled) return;
          log(`herdr error: herdr ${args.join(" ")} :: ${String(error).slice(0, 300)}`);
          finish(undefined);
        });
        child.on("close", (code, signal) => {
          if (settled) return;
          if (code !== 0) {
            const stderr = Buffer.concat(stderrChunks).toString().trim();
            log(
              `herdr exit ${code ?? signal}: herdr ${args.join(" ")} :: ` +
                stderr.slice(0, 300),
            );
            finish(undefined);
            return;
          }
          const text = Buffer.concat(stdoutChunks).toString().trim();
          if (!text) {
            finish({});
            return;
          }
          try {
            finish(JSON.parse(text));
          } catch {
            finish({});
          }
        });
      });

    const sanitizeRole = (raw: string): string =>
      raw
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "subagent";

    // omo titles child sessions "<description> (@<agent> subagent)" in v1 and
    // plain task titles in v2; v2 sessions also carry the OpenCode agent id.
    const agentFromTitle = (title: string | undefined): string => {
      const match = title?.match(/\(@(.+?) subagent\)\s*$/);
      return sanitizeRole(match?.[1] ?? "subagent");
    };

    // The v2 background server is shared across panes, so its process env may
    // not identify the orchestrator pane. Find the Herdr pane currently
    // reporting the parent OpenCode session; fall back to HERDR_PANE_ID.
    const resolveHostPane = async (parentSessionId: string): Promise<HostPane | undefined> => {
      const cached = hostPaneCache.get(parentSessionId);
      if (cached) return cached;

      const response = await herdr(["pane", "list"]);
      const panes = response?.result?.panes;
      if (Array.isArray(panes)) {
        const match = panes.find(
          (pane: any) => pane?.agent_session?.value === parentSessionId,
        );
        if (match?.pane_id) {
          const paneId = String(match.pane_id);
          const workspaceFromPane = paneId.includes(":") ? paneId.split(":")[0] : undefined;
          const host: HostPane = {
            paneId,
            workspaceId: match.workspace_id
              ? String(match.workspace_id)
              : workspaceFromPane || workspaceIdFromEnv,
          };
          hostPaneCache.set(parentSessionId, host);
          log(`resolved host pane ${host.paneId} for parent session ${parentSessionId}`);
          return host;
        }
      }

      if (hostPaneIdFromEnv) {
        const workspaceFromPane = hostPaneIdFromEnv.includes(":")
          ? hostPaneIdFromEnv.split(":")[0]
          : undefined;
        const host: HostPane = {
          paneId: hostPaneIdFromEnv,
          workspaceId: workspaceIdFromEnv || workspaceFromPane,
        };
        hostPaneCache.set(parentSessionId, host);
        return host;
      }
      return undefined;
    };

    // Serialize layout mutations: fan-out delegations create several child
    // sessions at once, and concurrent splits would race on the same stack.
    const withStackLock = <T>(task: () => Promise<T>): Promise<T> => {
      const run = sharedState.stackLock.then(task, task);
      sharedState.stackLock = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    };

    const oppositeDirection = (dir: SplitDirection): string => (dir === "down" ? "up" : "left");

    const livePaneIds = async (hostPaneId: string): Promise<Set<string> | undefined> => {
      const response = await herdr(["pane", "layout", "--pane", hostPaneId]);
      const layout = response?.result?.layout ?? response?.result;
      if (!Array.isArray(layout?.panes)) return undefined;
      return new Set(
        layout.panes
          .map((pane: any) => (pane?.pane_id ? String(pane.pane_id) : ""))
          .filter(Boolean),
      );
    };

    // Drop panes the user closed or moved out from under the tracked stack.
    const pruneStack = async (stack: SubagentStack): Promise<void> => {
      if (stack.panes.length === 0) return;
      const live = await livePaneIds(stack.hostPaneId);
      if (!live) return;
      for (let i = stack.panes.length - 1; i >= 0; i--) {
        if (live.has(stack.panes[i])) continue;
        if (i === stack.panes.length - 1) {
          stack.ratios.splice(Math.max(0, i - 1), 1);
        } else {
          stack.ratios.splice(i, 1);
        }
        stack.panes.splice(i, 1);
      }
    };

    // Give every subagent pane in the stack an equal share of the stack area.
    // For N panes the chain splits need ratios 1/N, 1/(N-1), ..., 1/2.
    const rebalanceStack = async (stack: SubagentStack): Promise<void> => {
      const count = stack.panes.length;
      if (count <= 1) return;
      for (let i = 0; i < count - 1 && i < stack.ratios.length; i++) {
        const desired = Math.max(0.1, 1 / (count - i));
        const current = stack.ratios[i];
        const delta = current - desired;
        if (Math.abs(delta) < 0.01) {
          stack.ratios[i] = desired;
          continue;
        }
        const args =
          delta > 0
            ? [
                "pane", "resize", "--pane", stack.panes[i + 1],
                "--direction", oppositeDirection(stack.direction),
                "--amount", delta.toFixed(3),
              ]
            : [
                "pane", "resize", "--pane", stack.panes[i],
                "--direction", stack.direction,
                "--amount", Math.abs(delta).toFixed(3),
              ];
        const result = await herdr(args);
        if (result !== undefined) {
          stack.ratios[i] = desired;
        } else {
          log(
            `rebalance failed for ${stack.hostPaneId} split ${i} ` +
              `(current=${current.toFixed(3)} desired=${desired.toFixed(3)})`,
          );
        }
      }
    };

    const createTabPane = async (
      host: HostPane,
      label: string,
      cwd: string,
    ): Promise<string | undefined> => {
      const args = ["tab", "create", "--label", label, "--no-focus"];
      const workspaceId = host.workspaceId ?? workspaceIdFromEnv;
      if (workspaceId) args.push("--workspace", workspaceId);
      if (cwd) args.push("--cwd", cwd);
      const response = await herdr(args);
      return response?.result?.root_pane?.pane_id;
    };

    const spawnPane = async (
      host: HostPane,
      label: string,
      cwd: string,
    ): Promise<string | undefined> => {
      if (placement === "tab") return createTabPane(host, label, cwd);
      return withStackLock(async () => {
        let stack = stacksByHostPane.get(host.paneId);
        if (!stack) {
          stack = { hostPaneId: host.paneId, direction, panes: [], ratios: [] };
          stacksByHostPane.set(host.paneId, stack);
        }
        await pruneStack(stack);

        if (stack.panes.length >= maxStack) {
          log(
            `stack ${host.paneId} full (${stack.panes.length}/${maxStack}); ` +
              `opening tab for "${label}"`,
          );
          return createTabPane(host, label, cwd);
        }

        const hasStack = stack.panes.length > 0;
        const target = hasStack ? stack.panes[stack.panes.length - 1] : host.paneId;
        // First split keeps `ratio` for the main pane; adding to the stack
        // splits the bottom-most (or right-most) subagent pane in half.
        const splitRatio = hasStack ? 0.5 : ratio;
        const splitArgs = [
          "pane", "split", target,
          "--direction", direction,
          "--ratio", String(splitRatio),
          "--no-focus",
        ];
        if (cwd) splitArgs.push("--cwd", cwd);
        const response = await herdr(splitArgs);
        let paneId = response?.result?.pane?.pane_id as string | undefined;

        if (!paneId && target !== host.paneId) {
          log(`split on stacked pane ${target} failed; falling back to host ${host.paneId}`);
          stack.panes = [];
          stack.ratios = [];
          const retryArgs = [
            "pane", "split", host.paneId,
            "--direction", direction,
            "--ratio", String(ratio),
            "--no-focus",
          ];
          if (cwd) retryArgs.push("--cwd", cwd);
          const retry = await herdr(retryArgs);
          paneId = retry?.result?.pane?.pane_id;
        }
        if (!paneId) return undefined;

        const newPaneId = String(paneId);
        const previousCount = stack.panes.length;
        stack.panes.push(newPaneId);
        if (previousCount >= 1) stack.ratios.push(0.5);
        await rebalanceStack(stack);
        log(
          `stack ${host.paneId}: ${previousCount} -> ${stack.panes.length} panes ` +
            `(direction=${direction})`,
        );
        return newPaneId;
      });
    };

    const removePaneFromStack = async (paneId: string): Promise<void> => {
      await withStackLock(async () => {
        for (const stack of stacksByHostPane.values()) {
          const index = stack.panes.indexOf(paneId);
          if (index === -1) continue;
          if (index === stack.panes.length - 1) {
            stack.panes.splice(index, 1);
            stack.ratios.splice(Math.max(0, index - 1), 1);
          } else {
            stack.panes.splice(index, 1);
            stack.ratios.splice(index, 1);
          }
          await rebalanceStack(stack);
          return;
        }
      });
    };

    const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

    // Herdr's built-in OpenCode TUI integration resolves a directly-attached
    // child session to its root parent, so every subagent pane would report
    // the orchestrator's session and idle/working state instead of its own.
    // Disable that integration inside mirrored panes (no pane/socket identity)
    // and let this plugin report each child's state plus an explicit resume
    // command instead.
    //
    // Keep HERDR_ENV=1: OpenCode hides its own session tab strip when it
    // detects Herdr; without it the subagent panes show stale OpenCode tabs
    // from the directory (including old unrelated sessions). Force tabs off
    // inline as well, in case the CLI config changes.
    const TABLESS_CLI_CONFIG = '{"tabs":{"mode":"off"}}';
    const CHILD_ENV_ARGS = [
      "-u", "HERDR_PANE_ID",
      "-u", "HERDR_SOCKET_PATH",
      "-u", "HERDR_WORKSPACE_ID",
      "-u", "HERDR_TAB_ID",
      "HERDR_ENV=1",
      `OPENCODE_CLI_CONFIG_CONTENT=${TABLESS_CLI_CONFIG}`,
    ];
    const CHILD_ENV_SHELL_ARGS = [
      "-u", "HERDR_PANE_ID",
      "-u", "HERDR_SOCKET_PATH",
      "-u", "HERDR_WORKSPACE_ID",
      "-u", "HERDR_TAB_ID",
      "HERDR_ENV=1",
      `OPENCODE_CLI_CONFIG_CONTENT=${shellQuote(TABLESS_CLI_CONFIG)}`,
    ];

    const buildResumeArgv = (sessionId: string, _dir: string): string[] | undefined => {
      const attachServer = env("OPENCODE_SERVER") ?? env("OPENCODE_ATTACH_URL");
      const argv = ["env", ...CHILD_ENV_ARGS, "opencode", "mini"];
      if (attachServer) argv.push("--server", attachServer);
      argv.push("--session", sessionId);
      const valid = argv.every(
        (part) =>
          !part.includes("'") &&
          !/[\u0000-\u001f]/.test(part) &&
          part.length > 0,
      );
      if (valid) return argv;
      // Never let an awkward server string break state reporting.
      return ["env", ...CHILD_ENV_ARGS, "opencode", "mini", "--session", sessionId];
    };

    const persistMirrorState = async (record: MirrorRecord, state: AgentReportState) => {
      record.seq += 1;
      const seq = record.seq;
      const args = [
        "pane", "report-agent", record.paneId,
        "--source", SOURCE,
        "--agent", record.agent,
        "--state", state,
        "--seq", String(seq),
      ];
      const resume = buildResumeArgv(record.sessionId, record.directory);
      if (resume) args.push("--", ...resume);
      const result = await herdr(args);
      if (result === undefined) {
        log(`state report failed: ${record.sessionId} pane=${record.paneId} state=${state} seq=${seq}`);
      }
    };

    const setMirrorState = async (sessionId: string | undefined, state: AgentReportState) => {
      if (!sessionId) return;
      if (skippedSessions.has(sessionId)) return;
      if (!mirrorsBySession.has(sessionId) && !seenSessions.has(sessionId)) return;
      const previous = sessionStates.get(sessionId);
      if (previous === state) return;
      sessionStates.set(sessionId, state);
      const record = mirrorsBySession.get(sessionId);
      log(
        `state ${sessionId}: ${previous ?? "(new)"} -> ${state}` +
          (record ? ` (pane ${record.paneId})` : " (pane pending)"),
      );
      if (record) await persistMirrorState(record, state);
    };

    // Herdr keeps completed panes and workspaces around for review; only live
    // panes still count against the concurrent mirror cap. Prune mirrors whose
    // pane was closed (by lifecycle, the user, or a past plugin instance).
    const pruneDeadMirrors = async (): Promise<void> => {
      if (mirrorsBySession.size === 0) return;
      const response = await herdr(["pane", "list"]);
      const panes = response?.result?.panes;
      if (!Array.isArray(panes)) return;
      const live = new Set(
        panes
          .map((pane: any) => (pane?.pane_id ? String(pane.pane_id) : ""))
          .filter(Boolean),
      );
      for (const [sessionId, record] of mirrorsBySession) {
        if (live.has(record.paneId)) continue;
        mirrorsBySession.delete(sessionId);
        sessionStates.delete(sessionId);
        log(`pruned gone mirror pane ${record.paneId} for ${sessionId}`);
      }
    };

    const mirrorSession = async (info: {
      id?: string;
      parentID?: string;
      title?: string;
      directory?: string;
    }) => {
      const sessionId = info.id;
      if (!sessionId || !info.parentID || seenSessions.has(sessionId)) return;
      seenSessions.add(sessionId);
      await pruneDeadMirrors();
      let activeForParent = 0;
      for (const mirror of mirrorsBySession.values()) {
        if (mirror.parentID === info.parentID) activeForParent += 1;
      }
      if (activeForParent >= maxPanes) {
        skippedSessions.add(sessionId);
        log(
          `skip ${sessionId}: max panes (${maxPanes}) reached for parent ${info.parentID} ` +
            `(${activeForParent} live)`,
        );
        return;
      }
      log(`mirroring ${sessionId} parent=${info.parentID} title="${info.title ?? ""}"`);

      // Attaching before the server can serve the session makes the client
      // exit immediately and the pane close — wait until it is queryable first.
      let sessionInfo: SessionInfo | undefined;
      for (let attempt = 0; attempt < SESSION_READY_ATTEMPTS; attempt++) {
        try {
          sessionInfo = await context.session.get({ sessionID: sessionId });
        } catch {
          sessionInfo = undefined;
        }
        if (sessionInfo) break;
        await new Promise((resolve) => setTimeout(resolve, SESSION_READY_DELAY_MS));
      }

      const title = info.title ?? sessionInfo?.title;
      const role = sanitizeRole(sessionInfo?.agent ?? agentFromTitle(title));
      const dir = info.directory ?? sessionInfo?.location?.directory ?? sessionInfo?.directory ?? directory;
      // Prefix the reported Herdr agent label so it cannot collide with a
      // built-in agent name (e.g. a subagent role called "codex").
      const herdrAgent = `omo-${role}`;
      const sidebarLabel = (title ? `${role}: ${title}` : role).slice(0, 80);
      const tabLabel = (title ? `${role}: ${title}` : role).slice(0, 48);

      const host = await resolveHostPane(info.parentID);
      if (!host) {
        log(`skip ${sessionId}: no Herdr pane found for parent session ${info.parentID}`);
        return;
      }

      const paneId = await spawnPane(host, tabLabel, dir);
      if (!paneId) {
        log(`spawn failed for ${sessionId} (agent=${herdrAgent}) — no pane id in herdr response`);
        return;
      }
      log(`spawned pane ${paneId} for ${sessionId} (agent=${herdrAgent})`);
      const record: MirrorRecord = {
        sessionId,
        parentID: info.parentID,
        paneId,
        agent: herdrAgent,
        directory: dir,
        seq: 0,
      };
      mirrorsBySession.set(sessionId, record);
      // Mark working right away so state events arriving while the pane
      // starts up (or a fast failure) win without sending a stale duplicate.
      sessionStates.set(sessionId, sessionStates.get(sessionId) ?? "working");

      // OpenCode v2 attaches to the shared background service by default;
      // OPENCODE_SERVER is only needed when the orchestrator used a custom
      // server. The pane was created with `--cwd <child dir>`, so `mini`
      // starts in the child session's directory.
      // The compact `mini` view avoids OpenCode's full-screen composer /
      // subagent panel, which otherwise fills short stacked panes and makes
      // every subagent pane look like the same empty "Subagents" menu.
      const attachServer = env("OPENCODE_SERVER") ?? env("OPENCODE_ATTACH_URL");
      const commandParts = ["env", ...CHILD_ENV_SHELL_ARGS, "opencode", "mini"];
      if (attachServer) commandParts.push("--server", shellQuote(attachServer));
      commandParts.push("--session", shellQuote(sessionId));
      await herdr(["pane", "run", paneId, commandParts.join(" ")]);

      const metadataArgs = [
        "pane", "report-metadata", paneId,
        "--source", SOURCE,
        "--display-agent", sidebarLabel,
        "--token", `parent=${host.paneId}`,
        "--token", `session=${sessionId}`,
      ];
      if (title) metadataArgs.push("--title", title.slice(0, 80));
      await herdr(metadataArgs);

      if (record.seq === 0) {
        const initialState = sessionStates.get(sessionId) ?? "working";
        log(`initial state for ${sessionId}: ${initialState}`);
        await persistMirrorState(record, initialState);
      }
      if (lifecycle === "close_on_done" && sessionStates.get(sessionId) === "idle") {
        await handleSessionDone(sessionId);
      }
    };

    const handleSessionDone = async (sessionId: string | undefined) => {
      if (!sessionId) return;
      const record = mirrorsBySession.get(sessionId);
      if (!record) return;
      if (lifecycle === "close_on_done") {
        const paneId = record.paneId;
        mirrorsBySession.delete(sessionId);
        sessionStates.delete(sessionId);
        const closed = await herdr(["pane", "close", paneId]);
        if (closed !== undefined) await removePaneFromStack(paneId);
      }
    };

    const stateForEvent = (type: string): AgentReportState | undefined => {
      switch (type) {
        case "session.execution.started":
        case "permission.replied":
        case "form.replied":
        case "form.cancelled":
          return "working";
        case "session.execution.succeeded":
        case "session.execution.interrupted":
        case "session.idle":
          return "idle";
        case "session.execution.failed":
        case "permission.asked":
        case "form.created":
          return "blocked";
        default:
          return undefined;
      }
    };

    const handleEvent = async (event: PluginEvent) => {
      const type = typeof event?.type === "string" ? event.type : undefined;
      if (!type) return;

      const payload = (event.data ?? event.properties ?? {}) as Record<string, any>;
      const info = (payload.info ?? payload) as Record<string, any>;
      const sessionId = (info.sessionID ??
        payload.sessionID ??
        payload.form?.sessionID ??
        info.id ??
        payload.info?.id) as string | undefined;

      // OpenCode v2 instantiates the plugin once per location, so every
      // instance receives the same server event. Handle each event only once
      // across instances; otherwise a slow instance can replay an older state
      // event after another instance already applied a newer one.
      const eventCreated = event.created ?? payload.created ?? payload.timestamp ?? payload.time;
      const eventKey =
        typeof event.id === "string" && event.id
          ? event.id
          : eventCreated !== undefined
            ? `${type}:${sessionId ?? ""}:${String(eventCreated)}`
            : undefined;
      if (eventKey) {
        if (seenEventIds.has(eventKey)) return;
        seenEventIds.add(eventKey);
        if (seenEventIds.size > 4000) {
          let removed = 0;
          for (const id of seenEventIds) {
            if (removed >= 2000) break;
            seenEventIds.delete(id);
            removed += 1;
          }
        }
      }

      if (type === "session.created" || type === "session.updated" || type === "session.renamed") {
        if (!sessionId) return;
        let parentID = info.parentID as string | undefined;
        let title = info.title as string | undefined;
        let directoryForEvent =
          info.location?.directory ??
          info.directory ??
          payload.location?.directory ??
          event.location?.directory;

        if (parentID === undefined || title === undefined) {
          try {
            const fetched = await context.session.get({ sessionID: sessionId });
            if (fetched) {
              parentID ??= fetched.parentID;
              title ??= fetched.title;
              directoryForEvent ??= fetched.location?.directory ?? fetched.directory;
            }
          } catch {
            // best-effort enrichment; event data may already be enough
          }
        }

        if (type === "session.created") {
          log(`event ${type}: id=${sessionId} parentID=${parentID ?? "none"}`);
        }
        if (parentID) {
          await mirrorSession({
            id: sessionId,
            parentID,
            title,
            directory: directoryForEvent,
          });
        }
        return;
      }

      const nextState = stateForEvent(type);
      if (nextState) {
        await setMirrorState(sessionId, nextState);
        if (nextState === "idle") await handleSessionDone(sessionId);
        return;
      }

      if (type === "session.deleted") {
        await handleSessionDone(sessionId);
        if (sessionId) {
          mirrorsBySession.delete(sessionId);
          sessionStates.delete(sessionId);
          skippedSessions.delete(sessionId);
        }
      }
    };

    const abort = new AbortController();
    let stopped = false;
    const eventStream = context.event.subscribe({
      types: HOST_EVENT_TYPES,
      signal: abort.signal,
    });

    (async () => {
      try {
        for await (const event of eventStream) {
          if (stopped) break;
          try {
            await handleEvent(event);
          } catch (error) {
            log(`event handler failed: ${String(error).slice(0, 300)}`);
          }
        }
      } catch (error) {
        if (!stopped) log(`event stream failed: ${String(error).slice(0, 300)}`);
      }
    })();

    return () => {
      stopped = true;
      abort.abort();
    };
  },
};

export default HerdrSubagentPanesPlugin;
