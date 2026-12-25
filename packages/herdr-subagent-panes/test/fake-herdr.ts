import type { Herdr, PaneInfo } from "../src/herdr";

/** In-memory Herdr covering the calls the plugin makes. */
export class FakeHerdr {
  panes = new Map<string, PaneInfo>();
  calls: string[][] = [];
  down = false;
  private next = 1;

  addPane(extra: Partial<PaneInfo> = {}): PaneInfo {
    const n = this.next++;
    const pane: PaneInfo = {
      pane_id: `w1:p${n}`,
      tab_id: `w1:t${n}`,
      workspace_id: "w1",
      terminal_id: `term_${n}`,
      cwd: "/repo",
      focused: false,
      ...extra,
    };
    this.panes.set(pane.pane_id, pane);
    return pane;
  }

  addHost(sessionId: string, extra: Partial<PaneInfo> = {}): PaneInfo {
    return this.addPane({ agent: "opencode", agent_session: { value: sessionId }, ...extra });
  }

  /** What a Herdr restart does: new terminals, reported metadata lost, labels kept. */
  restart(): void {
    for (const pane of this.panes.values()) {
      pane.terminal_id = `${pane.terminal_id}_restarted`;
      delete pane.tokens;
      delete pane.agent;
    }
  }

  count(...prefix: string[]): number {
    return this.calls.filter((args) => prefix.every((part, i) => args[i] === part)).length;
  }

  lastState(paneId: string): string | undefined {
    const call = this.calls.findLast((args) => args[1] === "report-agent" && args[2] === paneId);
    return call?.[call.indexOf("--state") + 1];
  }

  run: Herdr = async (args) => {
    this.calls.push(args);
    await Promise.resolve();
    if (this.down) return undefined;
    const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const ok = (result: unknown) => ({ result: structuredClone(result) });
    const [group, action, id] = args;

    if (group === "notification") return ok({});
    if (group === "tab") {
      return ok({ root_pane: this.addPane({ cwd: flag("--cwd") }) });
    }
    if (action === "list") return ok({ panes: [...this.panes.values()] });
    const pane = this.panes.get(action === "resize" ? flag("--pane")! : id);
    if (!pane) return undefined;
    switch (action) {
      case "split":
        return ok({ pane: this.addPane({ tab_id: pane.tab_id, cwd: flag("--cwd") }) });
      case "close":
        this.panes.delete(id);
        return ok({});
      case "rename":
        pane.label = args[3];
        return ok({});
      case "report-metadata":
        pane.tokens = Object.fromEntries(
          args.flatMap((arg, i) => (args[i - 1] === "--token" ? [arg.split("=") as [string, string]] : [])),
        );
        return ok({});
      default:
        return ok({});
    }
  };
}
