import { env, loadConfig, roleAllowed, type Config } from "./config";
import { snapshot, type Herdr, type PaneInfo, type Snapshot } from "./herdr";
import { Layout, type Host } from "./layout";
import { log } from "./log";
import { deleteMirror, listAbandoned, saveMirror, type State, type StoredMirror } from "./store";

const SOURCE = "oh-my-openagent:subagent";
const MAX_REMEMBERED = 4000;

export type SessionInfo = {
  id?: string;
  parentID?: string;
  title?: string;
  agent?: string;
  directory?: string;
  location?: { directory?: string };
};

export type SessionApi = {
  get(input: { sessionID: string }): Promise<SessionInfo | undefined>;
  /** Resolves once the session's agent stops running; at once when idle. */
  wait?(input: { sessionID: string }): Promise<unknown>;
};

export const TIMINGS = {
  readyAttempts: 10,
  readyDelay: 300,
  hostAttempts: 5,
  hostDelay: 400,
  sweepInterval: 30_000,
  /** How long a pane may run before its session is checked for a missed finish event. */
  probeAfter: 60_000,
  probeGrace: 5_000,
  focusRecheck: 5_000,
  closeRetry: 30_000,
};

type Mirror = StoredMirror & {
  config: Config;
  title?: string;
  role: string;
  seq: number;
  /** Bumped on every state change, so late async work can tell it is stale. */
  epoch: number;
  startedAt: number;
  adopted: boolean;
  probing: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** Serializes herdr reports for this pane. */
  reports: Promise<unknown>;
};

const finished = (state: State | undefined): boolean => state === "done" || state === "failed";

const remember = (set: Set<string>, value: string): void => {
  set.add(value);
  if (set.size <= MAX_REMEMBERED) return;
  for (const old of set) {
    if (set.size <= MAX_REMEMBERED / 2) break;
    set.delete(old);
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const oneLine = (value: string, max: number): string =>
  value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").replace(/^[\s-]+/, "").trim().slice(0, max);

export const sanitizeRole = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "subagent";

// omo titles child sessions "<description> (@<agent> subagent)" in v1; v2
// sessions carry the agent id themselves.
const roleFor = (info: SessionInfo): string =>
  sanitizeRole(info.agent ?? info.title?.match(/\(@(.+?) subagent\)\s*$/)?.[1] ?? "subagent");

// Pane labels are the only pane identity that survives a Herdr restart
// (terminal ids and tokens do not), so every label ends with this marker. A
// pane is only ever closed after proving it is still ours.
const markerFor = (sessionId: string): string => `·${sessionId.slice(-6)}`;
const owns = (mirror: StoredMirror, pane: PaneInfo): boolean =>
  (mirror.terminalId !== undefined && pane.terminal_id === mirror.terminalId) ||
  pane.tokens?.session === mirror.sessionId ||
  pane.label?.endsWith(markerFor(mirror.sessionId)) === true;

// Herdr's built-in OpenCode integration resolves a directly attached child
// session to its root parent, so it would report the orchestrator's state on
// every subagent pane. Withhold the pane identity and report state here
// instead. HERDR_ENV=1 stays set because OpenCode hides its own session tabs
// when it detects Herdr; tabs are also forced off in case that changes.
//
// `mini` avoids the full TUI's composer/subagent panel, which otherwise fills
// short stacked panes.
export const mirrorCommand = (sessionId: string): string[] => {
  const server = env("OPENCODE_SERVER") ?? env("OPENCODE_ATTACH_URL");
  return [
    "env",
    "-u", "HERDR_PANE_ID",
    "-u", "HERDR_SOCKET_PATH",
    "-u", "HERDR_WORKSPACE_ID",
    "-u", "HERDR_TAB_ID",
    "HERDR_ENV=1",
    'OPENCODE_CLI_CONFIG_CONTENT={"tabs":{"mode":"off"}}',
    "opencode", "mini",
    ...(server ? ["--server", server] : []),
    "--session", sessionId,
  ];
};

const shellQuote = (value: string): string =>
  /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Owns every mirror pane in this server process. OpenCode instantiates the
 * plugin once per location, so all instances share one of these.
 */
export class Mirrors {
  private apis = new Set<SessionApi>();
  private mirrors = new Map<string, Mirror>();
  /** Children being set up, with the latest state seen meanwhile. */
  private pending = new Map<string, { parentID: string; state: State; counted: boolean }>();
  private seen = new Set<string>();
  private roots = new Set<string>();
  private asks = new Map<string, Set<string>>();
  private lastHosts = new Map<string, { paneId: string; terminalId?: string }>();
  private layout: Layout;
  private sweeper?: ReturnType<typeof setInterval>;
  private sweeping = false;

  constructor(
    private herdr: Herdr,
    private timings = TIMINGS,
  ) {
    this.layout = new Layout(herdr, (panes) => this.reclaim(panes));
  }

  /** Registers a plugin instance; returns its cleanup. */
  attach(api: SessionApi): () => void {
    this.apis.add(api);
    if (!this.sweeper) {
      this.sweeper = setInterval(() => void this.sweep(), this.timings.sweepInterval);
      this.sweeper.unref?.();
      void this.sweep();
    }
    return () => {
      this.apis.delete(api);
      if (this.apis.size > 0) return;
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    };
  }

  // --- events -------------------------------------------------------------

  /** A session was created or renamed. */
  async sessionSeen(sessionId: string, info: SessionInfo): Promise<void> {
    if (this.seen.has(sessionId) || this.pending.has(sessionId)) return;
    await this.consider(sessionId, info);
  }

  /** A run started; also re-opens a pane for a resumed subagent. */
  async started(sessionId: string): Promise<void> {
    this.asks.delete(sessionId);
    if (this.setState(sessionId, "working") || this.roots.has(sessionId)) return;
    await this.consider(sessionId, {});
  }

  finished(sessionId: string, state: "done" | "failed", message?: string): void {
    this.asks.delete(sessionId);
    // session.idle can trail a failure; keep showing the failure.
    const current = this.mirrors.get(sessionId)?.state ?? this.pending.get(sessionId)?.state;
    if (finished(current)) return;
    this.setState(sessionId, state, message);
  }

  asked(sessionId: string, askId: string): void {
    if (!this.mirrors.has(sessionId) && !this.pending.has(sessionId)) return;
    const open = this.asks.get(sessionId) ?? new Set<string>();
    this.asks.set(sessionId, open.add(askId));
    this.setState(sessionId, "blocked");
  }

  answered(sessionId: string, askId: string): void {
    const open = this.asks.get(sessionId);
    if (!open?.delete(askId) || open.size > 0) return;
    this.asks.delete(sessionId);
    this.setState(sessionId, "working");
  }

  async deleted(sessionId: string): Promise<void> {
    this.asks.delete(sessionId);
    this.roots.delete(sessionId);
    this.lastHosts.delete(sessionId);
    const mirror = this.mirrors.get(sessionId);
    if (!mirror) return;
    if (mirror.config.lifecycle === "close_on_done") {
      mirror.state = "done";
      mirror.epoch += 1;
      await this.close(mirror, true);
    } else {
      this.forget(mirror);
    }
  }

  // --- opening ------------------------------------------------------------

  private async session(sessionId: string): Promise<SessionInfo | undefined> {
    for (const api of this.apis) {
      try {
        const info = await api.get({ sessionID: sessionId });
        if (info) return info;
      } catch {
        // not served by this instance, or not queryable yet
      }
    }
    return undefined;
  }

  private async consider(sessionId: string, known: SessionInfo): Promise<void> {
    const entry = { parentID: known.parentID ?? "", state: "working" as State, counted: false };
    this.pending.set(sessionId, entry);
    let opened: Mirror | undefined;
    try {
      // Attaching before the server can serve the session makes the client
      // exit at once, so wait until it is queryable.
      let info = await this.session(sessionId);
      for (let i = 1; !info && known.parentID && i < this.timings.readyAttempts; i++) {
        await sleep(this.timings.readyDelay);
        info = await this.session(sessionId);
      }
      const merged: SessionInfo = {
        ...info,
        parentID: known.parentID ?? info?.parentID,
        title: known.title ?? info?.title,
        directory: known.directory ?? info?.location?.directory ?? info?.directory,
      };
      if (!merged.parentID) {
        if (info) remember(this.roots, sessionId);
        return;
      }
      if (!this.seen.has(sessionId)) log(`child session ${sessionId} parentID=${merged.parentID}`);
      remember(this.seen, sessionId);
      entry.parentID = merged.parentID;
      opened = await this.open(sessionId, merged.parentID, merged, entry);
    } finally {
      this.pending.delete(sessionId);
      if (!opened) this.asks.delete(sessionId);
    }
    if (opened && entry.state !== opened.state) this.transition(opened, entry.state);
  }

  private async open(
    sessionId: string,
    parentID: string,
    info: SessionInfo,
    entry: { counted: boolean; state: State },
  ): Promise<Mirror | undefined> {
    const directory = info.directory ?? "";
    const config = loadConfig(directory || undefined);
    const role = roleFor(info);
    if (!config.enabled) {
      log(`skip ${sessionId}: disabled by configuration`);
      return undefined;
    }
    if (!roleAllowed(role, config)) {
      log(`skip ${sessionId}: role ${role} filtered by include/exclude`);
      return undefined;
    }

    const takenAt = Date.now();
    this.dropGone(await snapshot(this.herdr), takenAt);
    let live = 0;
    for (const mirror of this.mirrors.values()) {
      // Finished panes that are about to close should not block new work.
      const closing = finished(mirror.state) && mirror.config.lifecycle === "close_on_done";
      if (mirror.parentID === parentID && !closing) live += 1;
    }
    for (const other of this.pending.values()) {
      if (other.parentID === parentID && other.counted) live += 1;
    }
    if (live >= config.maxPanes) {
      log(`skip ${sessionId}: max panes (${config.maxPanes}) reached for parent ${parentID}`);
      return undefined;
    }
    entry.counted = true;

    const marker = markerFor(sessionId);
    const title = info.title ? oneLine(info.title, 80) : undefined;
    const label = `${oneLine(title ? `${role}: ${title}` : role, 48)} ${marker}`;

    let pane: { paneId: string; terminalId?: string } | undefined;
    let host: Host | undefined;
    // The orchestrator pane can close or move between lookup and split, so
    // look it up again before giving up.
    for (let attempt = 0; attempt < 2 && !pane; attempt++) {
      host = await this.resolveHost(parentID);
      if (!host) {
        log(`skip ${sessionId}: no Herdr pane found for parent session ${parentID}`);
        return undefined;
      }
      const hostPaneId = host.paneId;
      const adopted = [...this.mirrors.values()].filter(
        (mirror) => mirror.adopted && mirror.hostPaneId === hostPaneId,
      ).length;
      pane = await this.layout.place(host, config, label, directory, adopted);
    }
    if (!pane || !host) {
      log(`spawn failed for ${sessionId} (agent=${role}): herdr returned no pane`);
      return undefined;
    }

    const mirror: Mirror = {
      sessionId,
      parentID,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      hostPaneId: host.paneId,
      // Prefixed so a role such as "codex" cannot collide with a built-in agent.
      agent: `omo-${role}`,
      directory,
      state: "working",
      config,
      title,
      role,
      seq: 0,
      epoch: 0,
      startedAt: Date.now(),
      adopted: false,
      probing: false,
      reports: Promise.resolve(),
    };
    this.mirrors.set(sessionId, mirror);
    saveMirror(mirror);
    log(`spawned pane ${mirror.paneId} for ${sessionId} (agent=${mirror.agent}, host=${host.paneId})`);

    await this.herdr(["pane", "rename", mirror.paneId, label]);
    await this.herdr([
      "pane", "run", mirror.paneId, mirrorCommand(sessionId).map(shellQuote).join(" "),
    ]);
    this.report(mirror);
    return mirror;
  }

  // The shared v2 server's own HERDR_PANE_ID names whichever pane happened to
  // start it, so the host is found by the session a pane reports. Nested
  // subagents and sessions no longer on screen resolve through their mirror,
  // the pane they were last seen in, or an ancestor.
  private async resolveHost(parentID: string): Promise<Host | undefined> {
    const chain = [parentID];
    let directory: string | undefined;
    for (let id: string | undefined = parentID; id && chain.length <= 6; ) {
      const info: SessionInfo | undefined = await this.session(id);
      directory ??= info?.location?.directory ?? info?.directory;
      id = info?.parentID;
      if (!id || chain.includes(id)) break;
      chain.push(id);
    }

    for (let attempt = 0; attempt < this.timings.hostAttempts; attempt++) {
      if (attempt > 0) await sleep(this.timings.hostDelay);
      const panes = await snapshot(this.herdr);
      if (!panes) continue;
      const toHost = (pane: PaneInfo): Host => ({
        paneId: String(pane.pane_id),
        tabId: pane.tab_id,
        workspaceId: pane.workspace_id ?? String(pane.pane_id).split(":")[0],
      });

      for (const id of chain) {
        for (const pane of panes.values()) {
          if (pane.agent_session?.value !== id) continue;
          this.lastHosts.set(id, { paneId: pane.pane_id, terminalId: pane.terminal_id });
          return toHost(pane);
        }
      }
      for (const id of chain) {
        const nested = panes.get(this.mirrors.get(id)?.hostPaneId ?? "");
        if (nested) return toHost(nested);
        const last = this.lastHosts.get(id);
        const pane = last && panes.get(last.paneId);
        if (pane && pane.terminal_id === last.terminalId && pane.agent === "opencode") {
          return toHost(pane);
        }
      }
      // Only trust the inherited pane when it runs an OpenCode that does not
      // report a session (Herdr integration missing) in the same directory.
      const inherited = panes.get(env("HERDR_PANE_ID") ?? "");
      if (
        inherited?.agent === "opencode" &&
        !inherited.agent_session?.value &&
        directory &&
        (inherited.cwd === directory || inherited.foreground_cwd === directory)
      ) {
        return toHost(inherited);
      }
    }
    return undefined;
  }

  // --- state --------------------------------------------------------------

  /** Returns whether the session is one we are tracking. */
  private setState(sessionId: string, state: State, message?: string): boolean {
    const mirror = this.mirrors.get(sessionId);
    // While a pane is still being set up, consider() applies the final state.
    const entry = this.pending.get(sessionId);
    if (entry) entry.state = state;
    if (mirror) this.transition(mirror, state, message);
    return Boolean(mirror || entry);
  }

  private transition(mirror: Mirror, state: State, message?: string): void {
    if (mirror.state === state) return;
    log(`state ${mirror.sessionId}: ${mirror.state} -> ${state} (pane ${mirror.paneId})`);
    if (finished(mirror.state)) mirror.startedAt = Date.now();
    mirror.state = state;
    mirror.epoch += 1;
    clearTimeout(mirror.timer);
    mirror.timer = undefined;
    saveMirror(mirror);
    if (finished(state)) this.scheduleClose(mirror);
    // An immediate close makes reporting to the pane pointless.
    if (!finished(state) || mirror.config.lifecycle === "keep" || this.delayFor(mirror) > 0) {
      this.report(mirror, message);
    }

    const { notifications } = mirror.config;
    if (
      (state === "failed" && notifications !== "off") ||
      (state === "blocked" && notifications === "all")
    ) {
      const what = state === "failed" ? "failed" : "needs input";
      // Herdr plays its own agent-state sounds, so stay silent.
      void this.herdr([
        "notification", "show", `Subagent ${mirror.role} ${what}`,
        "--body", mirror.title || mirror.sessionId,
        "--sound", "none",
      ]);
    }
  }

  private report(mirror: Mirror, message?: string): void {
    const { state } = mirror;
    // Monotonic across server restarts, so Herdr never sees it go backwards.
    mirror.seq = Math.max(mirror.seq + 1, Date.now());
    const agent = [
      "pane", "report-agent", mirror.paneId,
      "--source", SOURCE,
      "--agent", mirror.agent,
      "--state", finished(state) ? "idle" : state,
      "--seq", String(mirror.seq),
    ];
    const text = message && oneLine(message, 200);
    if (text) agent.push("--message", text);
    // Herdr re-runs this command when it restores the pane after a restart.
    agent.push("--", ...mirrorCommand(mirror.sessionId));

    // Each metadata report replaces the previous one, so always send it whole.
    const metadata = [
      "pane", "report-metadata", mirror.paneId,
      "--source", SOURCE,
      "--display-agent", mirror.title ? `${mirror.role}: ${mirror.title}`.slice(0, 80) : mirror.role,
      "--token", `parent=${mirror.hostPaneId}`,
      "--token", `session=${mirror.sessionId}`,
    ];
    if (mirror.title) metadata.push("--title", mirror.title);
    if (state === "failed") metadata.push("--state-label", "idle=failed");

    mirror.reports = mirror.reports.then(async () => {
      if (this.mirrors.get(mirror.sessionId) !== mirror) return;
      await this.herdr(agent);
      await this.herdr(metadata);
    });
  }

  // --- closing ------------------------------------------------------------

  private delayFor(mirror: Mirror): number {
    const { config, state } = mirror;
    return (state === "failed" ? config.failedCloseDelay : config.closeDelay) * 1000;
  }

  private scheduleClose(mirror: Mirror, delay = this.delayFor(mirror)): void {
    if (mirror.config.lifecycle !== "close_on_done") return;
    clearTimeout(mirror.timer);
    mirror.timer = setTimeout(() => void this.close(mirror), delay);
    mirror.timer.unref?.();
  }

  /** Forgets mirrors whose pane was closed, or whose pane id is no longer ours. */
  private dropGone(panes: Snapshot | undefined, takenAt: number): void {
    if (!panes) return;
    for (const mirror of this.mirrors.values()) {
      const pane = panes.get(mirror.paneId);
      if (pane && owns(mirror, pane)) continue;
      // Opened after this snapshot was taken.
      if (mirror.startedAt >= takenAt) continue;
      log(`pane ${mirror.paneId} for ${mirror.sessionId} is gone`);
      this.forget(mirror);
    }
  }

  private forget(mirror: Mirror): void {
    clearTimeout(mirror.timer);
    if (this.mirrors.get(mirror.sessionId) !== mirror) return;
    this.mirrors.delete(mirror.sessionId);
    this.asks.delete(mirror.sessionId);
    deleteMirror(mirror.sessionId);
  }

  private async close(mirror: Mirror, now = false): Promise<void> {
    if (await this.closePane(mirror, now)) await this.layout.remove(mirror.paneId);
  }

  /** Closes a finished pane once it is safe to; returns whether it was closed. */
  private async closePane(mirror: Mirror, now: boolean): Promise<boolean> {
    const epoch = mirror.epoch;
    const panes = await snapshot(this.herdr);
    if (this.mirrors.get(mirror.sessionId) !== mirror || mirror.epoch !== epoch) return false;
    if (!panes) {
      this.scheduleClose(mirror, this.timings.closeRetry);
      return false;
    }
    const pane = panes.get(mirror.paneId);
    if (!pane || !owns(mirror, pane)) {
      log(`pane ${mirror.paneId} for ${mirror.sessionId} is already gone`);
      this.forget(mirror);
      return false;
    }
    // Someone is reading it; try again once they look elsewhere.
    if (pane.focused && !now && this.delayFor(mirror) > 0) {
      this.scheduleClose(mirror, this.timings.focusRecheck);
      return false;
    }
    const closed = (await this.herdr(["pane", "close", mirror.paneId])) !== undefined;
    if (!closed) {
      if (finished(mirror.state)) this.scheduleClose(mirror, this.timings.closeRetry);
      return false;
    }
    log(`closed pane ${mirror.paneId} for ${mirror.sessionId} (${mirror.state})`);
    this.forget(mirror);
    // Resumed while the close was in flight.
    if (!finished(mirror.state)) void this.started(mirror.sessionId);
    return true;
  }

  /** Closes the longest-finished of `panes` early to make room for new work. */
  private async reclaim(panes: string[]): Promise<string | undefined> {
    const candidates = [...this.mirrors.values()].filter(
      (mirror) =>
        mirror.state === "done" &&
        mirror.config.lifecycle === "close_on_done" &&
        panes.includes(mirror.paneId),
    );
    for (const mirror of candidates) {
      if (await this.closePane(mirror, false)) return mirror.paneId;
    }
    return undefined;
  }

  // --- upkeep -------------------------------------------------------------

  /** Periodic safety net for closed panes, missed events, and dead servers. */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const abandoned = listAbandoned().filter(
        (stored) => !this.mirrors.has(stored.sessionId) && !this.pending.has(stored.sessionId),
      );
      if (this.mirrors.size === 0 && abandoned.length === 0) return;
      const takenAt = Date.now();
      const panes = await snapshot(this.herdr);
      if (!panes) return;
      this.dropGone(panes, takenAt);
      for (const stored of abandoned) this.adopt(stored, panes);
      for (const mirror of this.mirrors.values()) {
        const due = Date.now() - mirror.startedAt >= this.timings.probeAfter;
        if (!finished(mirror.state) && due) this.probe(mirror);
      }
    } catch (error) {
      log(`sweep failed: ${String(error).slice(0, 300)}`);
    } finally {
      this.sweeping = false;
    }
  }

  private adopt(stored: StoredMirror, panes: Snapshot): void {
    const { sessionId } = stored;
    if (this.mirrors.has(sessionId) || this.pending.has(sessionId)) return;
    // Deleting the file is the claim: only one server can succeed.
    if (!deleteMirror(sessionId)) return;
    const pane = panes.get(stored.paneId);
    if (!pane || !owns(stored, pane)) {
      log(`discarding record of ${sessionId}: pane ${stored.paneId} is gone`);
      return;
    }
    const mirror: Mirror = {
      ...stored,
      terminalId: pane.terminal_id,
      config: loadConfig(stored.directory || undefined),
      role: stored.agent.replace(/^omo-/, ""),
      seq: 0,
      epoch: 0,
      startedAt: Date.now(),
      adopted: true,
      probing: false,
      reports: Promise.resolve(),
    };
    this.mirrors.set(sessionId, mirror);
    remember(this.seen, sessionId);
    saveMirror(mirror);
    log(`adopted pane ${mirror.paneId} for ${sessionId} (${mirror.state}) from a stopped server`);
    if (finished(mirror.state)) this.scheduleClose(mirror);
    else this.probe(mirror);
  }

  /** Waits for the session to stop, in case its finish event never arrives. */
  private probe(mirror: Mirror): void {
    if (mirror.probing) return;
    const api = [...this.apis].find((candidate) => candidate.wait);
    if (!api?.wait) {
      // The server that ran an adopted session is dead, and so is its run.
      if (mirror.adopted) this.transition(mirror, "done");
      return;
    }
    const wait = () => api.wait!({ sessionID: mirror.sessionId });
    mirror.probing = true;
    void (async () => {
      let stopped: boolean;
      try {
        await wait();
        // Let the regular finish event win if it is merely late, then make
        // sure the session has not started another run meanwhile.
        await sleep(this.timings.probeGrace);
        stopped = await Promise.race([
          wait().then(() => true),
          sleep(this.timings.probeGrace).then(() => false),
        ]);
      } catch (error) {
        log(`could not check ${mirror.sessionId}: ${String(error).slice(0, 200)}`);
        stopped = mirror.adopted;
      }
      mirror.probing = false;
      if (!stopped || finished(mirror.state)) return;
      if (this.mirrors.get(mirror.sessionId) !== mirror) return;
      log(`${mirror.sessionId} stopped without a finish event`);
      this.transition(mirror, "done");
    })();
  }
}
