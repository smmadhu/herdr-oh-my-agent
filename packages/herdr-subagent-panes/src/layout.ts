import type { Config } from "./config";
import { snapshot, type Herdr, type PaneInfo, type Snapshot } from "./herdr";
import { log } from "./log";

export type Host = { paneId: string; tabId?: string; workspaceId?: string };
export type Placed = { paneId: string; terminalId?: string };

// Herdr splits a pane into [existing, new] and gives the existing pane `ratio`
// of the area. Splitting the main pane for every subagent would shrink it
// geometrically, so subagents form a chain instead: the first split gives the
// main pane a fixed share, each new subagent splits the last pane in the
// chain, and the ratios are rebalanced so all subagents get equal space.
type Stack = {
  /** Pane the first split comes off; absent for overflow tabs, which start with their root pane. */
  anchor?: string;
  tabId?: string;
  direction: Config["direction"];
  panes: string[];
  /** ratios[i] is panes[i] versus the rest of the chain. */
  ratios: number[];
};

type Area = { main: Stack; overflow: Stack[] };

const removeAt = (stack: Stack, index: number): void => {
  stack.ratios.splice(index === stack.panes.length - 1 ? Math.max(0, index - 1) : index, 1);
  stack.panes.splice(index, 1);
};

const prune = (stack: Stack, live: Snapshot): void => {
  for (let i = stack.panes.length - 1; i >= 0; i--) {
    const pane = live.get(stack.panes[i]);
    if (!pane || (stack.tabId && pane.tab_id && pane.tab_id !== stack.tabId)) removeAt(stack, i);
  }
};

const placed = (pane: PaneInfo | undefined): Placed | undefined =>
  pane?.pane_id ? { paneId: String(pane.pane_id), terminalId: pane.terminal_id } : undefined;

export class Layout {
  private areas = new Map<string, Area>();
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * `reclaim` is offered the panes of a full stack and may close a finished
   * one, returning its id.
   */
  constructor(
    private herdr: Herdr,
    private reclaim: (panes: string[]) => Promise<string | undefined>,
  ) {}

  // Fan-out delegations arrive at once; concurrent splits would race.
  private locked<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** `adopted` counts panes beside the host that predate this process. */
  place(host: Host, config: Config, label: string, cwd: string, adopted = 0) {
    return this.locked(async (): Promise<Placed | undefined> => {
      if (config.placement === "tab") return this.createTab(host, label, cwd);
      const live = await snapshot(this.herdr);
      if (!live) return undefined;

      let area = this.areas.get(host.paneId);
      if (!area) {
        area = {
          main: { anchor: host.paneId, direction: config.direction, panes: [], ratios: [] },
          overflow: [],
        };
        this.areas.set(host.paneId, area);
      }
      const { main } = area;
      main.tabId = live.get(host.paneId)?.tab_id ?? host.tabId;
      prune(main, live);
      if (main.panes.length === 0) main.direction = config.direction;
      for (const stack of area.overflow) prune(stack, live);
      area.overflow = area.overflow.filter((stack) => stack.panes.length > 0);

      if (await this.hasRoom(main, config.maxStack - adopted)) {
        return (await this.split(main, config, cwd)) ?? this.createTab(host, label, cwd);
      }
      if (config.overflow === "tab") return this.createTab(host, label, cwd);

      for (const stack of area.overflow) {
        if (await this.hasRoom(stack, config.overflowMaxStack)) {
          // Reclaiming the only pane closes the tab with it.
          if (stack.panes.length === 0) continue;
          const pane = await this.split(stack, config, cwd);
          if (pane) return pane;
        }
      }
      area.overflow = area.overflow.filter((stack) => stack.panes.length > 0);
      const count = area.overflow.length;
      const pane = await this.createTab(host, count ? `subagents ${count + 1}` : "subagents", cwd);
      if (pane) {
        area.overflow.push({
          tabId: pane.tabId,
          direction: config.direction,
          panes: [pane.paneId],
          ratios: [],
        });
      }
      return pane;
    });
  }

  remove(paneId: string): Promise<void> {
    return this.locked(async () => {
      for (const area of this.areas.values()) {
        for (const stack of [area.main, ...area.overflow]) {
          const index = stack.panes.indexOf(paneId);
          if (index === -1) continue;
          removeAt(stack, index);
          await this.rebalance(stack);
          return;
        }
      }
    });
  }

  private async hasRoom(stack: Stack, limit: number): Promise<boolean> {
    if (stack.panes.length < limit) return true;
    if (limit <= 0) return false;
    const closed = await this.reclaim([...stack.panes]);
    const index = closed ? stack.panes.indexOf(closed) : -1;
    if (index === -1) return false;
    removeAt(stack, index);
    await this.rebalance(stack);
    return stack.panes.length < limit;
  }

  private async createTab(host: Host, label: string, cwd: string) {
    const args = ["tab", "create", "--label", label, "--no-focus"];
    if (host.workspaceId) args.push("--workspace", host.workspaceId);
    if (cwd) args.push("--cwd", cwd);
    const root = (await this.herdr(args))?.result?.root_pane as PaneInfo | undefined;
    const pane = placed(root);
    return pane && { ...pane, tabId: root?.tab_id };
  }

  private async split(stack: Stack, config: Config, cwd: string): Promise<Placed | undefined> {
    const chained = stack.panes.length > 0;
    const target = chained ? stack.panes[stack.panes.length - 1] : stack.anchor;
    if (!target) return undefined;
    const args = [
      "pane", "split", target,
      "--direction", stack.direction,
      "--ratio", String(chained ? 0.5 : config.ratio),
      "--no-focus",
    ];
    if (cwd) args.push("--cwd", cwd);
    const pane = placed((await this.herdr(args))?.result?.pane);
    if (!pane) return undefined;
    stack.panes.push(pane.paneId);
    if (chained) stack.ratios.push(0.5);
    await this.rebalance(stack);
    return pane;
  }

  // For N panes the chain needs ratios 1/N, 1/(N-1), ..., 1/2.
  private async rebalance(stack: Stack): Promise<void> {
    const count = stack.panes.length;
    for (let i = 0; i < count - 1 && i < stack.ratios.length; i++) {
      const desired = Math.max(0.1, 1 / (count - i));
      const delta = stack.ratios[i] - desired;
      if (Math.abs(delta) >= 0.01) {
        const opposite = stack.direction === "down" ? "up" : "left";
        const result = await this.herdr([
          "pane", "resize",
          "--pane", stack.panes[delta > 0 ? i + 1 : i],
          "--direction", delta > 0 ? opposite : stack.direction,
          "--amount", Math.abs(delta).toFixed(3),
        ]);
        if (result === undefined) {
          log(`rebalance failed for split ${i} beside ${stack.panes[i]}`);
          continue;
        }
      }
      stack.ratios[i] = desired;
    }
  }
}
