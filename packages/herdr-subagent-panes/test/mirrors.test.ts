import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeduper, handleEvent } from "../src/events";
import { Mirrors, mirrorCommand, type SessionInfo } from "../src/mirrors";
import { FakeHerdr } from "./fake-herdr";

const FAST = {
  readyAttempts: 3, readyDelay: 1, hostAttempts: 2, hostDelay: 1, sweepInterval: 3_600_000,
  probeAfter: 0, probeGrace: 5, focusRecheck: 10, closeRetry: 10,
};
const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

let home: string;
let saved: NodeJS.ProcessEnv;
let herdr: FakeHerdr;
let sessions: Map<string, SessionInfo>;
let running: Set<string>;
let mirrors: Mirrors;
let cleanups: Array<() => void>;

const boot = () => {
  const instance = new Mirrors(herdr.run, FAST);
  cleanups.push(
    instance.attach({
      get: async ({ sessionID }) => sessions.get(sessionID),
      wait: async ({ sessionID }) => {
        while (running.has(sessionID)) await settle(2);
      },
    }),
  );
  return instance;
};

let eventId = 0;
const emit = (type: string, data: Record<string, unknown>, to = mirrors) =>
  handleEvent({ id: `evt_${eventId++}`, type, data }, to, createDeduper());

const child = (id: string, parentID = "ses_root", agent = "explore") => {
  sessions.set(id, { id, parentID, agent, title: `secret task ${id}`, location: { directory: "/repo" } });
  running.add(id);
  emit("session.created", { sessionID: id, info: sessions.get(id) });
  emit("session.execution.started", { sessionID: id });
};
const finish = (id: string, how = "succeeded", extra = {}) => {
  running.delete(id);
  emit(`session.execution.${how}`, { sessionID: id, ...extra });
};
const mirrorPane = (id: string) =>
  [...herdr.panes.values()].find((pane) => pane.tokens?.session === id);
const records = () => {
  try {
    return readdirSync(join(home, ".local/share/herdr-subagent-panes/mirrors"));
  } catch {
    return [];
  }
};

beforeEach(() => {
  saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(HERDR_|OPENCODE_|XDG_)/.test(key)) delete process.env[key];
  }
  home = mkdtempSync(join(tmpdir(), "herdr-panes-"));
  process.env.HOME = home;
  process.env.HERDR_SUBAGENT_CLOSE_DELAY = "0";
  herdr = new FakeHerdr();
  sessions = new Map([["ses_root", { id: "ses_root", location: { directory: "/repo" } }]]);
  running = new Set();
  cleanups = [];
  mirrors = boot();
});
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  process.env = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("opening", () => {
  test("splits below the host, runs mini, and closes when done", async () => {
    const host = herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    expect(herdr.calls.find((args) => args[1] === "split")?.[2]).toBe(host.pane_id);
    const pane = mirrorPane("ses_a")!;
    expect(herdr.calls.find((args) => args[1] === "run")?.[3]).toEndWith("opencode mini --session ses_a");
    expect(herdr.lastState(pane.pane_id)).toBe("working");
    expect(records()).toEqual(["ses_a.json"]);
    finish("ses_a");
    await settle();
    expect(herdr.panes.has(pane.pane_id)).toBe(false);
    expect(records()).toEqual([]);
  });

  test("root sessions are never mirrored", async () => {
    herdr.addHost("ses_root");
    emit("session.created", { sessionID: "ses_root" });
    emit("session.execution.started", { sessionID: "ses_root" });
    await settle();
    expect(herdr.panes.size).toBe(1);
  });

  test("fan-out opens one pane per child and respects maxPanes", async () => {
    process.env.HERDR_SUBAGENT_MAX_PANES = "5";
    herdr.addHost("ses_root");
    for (let i = 0; i < 9; i++) child(`ses_${i}`);
    await settle(80);
    expect(herdr.panes.size).toBe(6);
  });

  test("finds the new host when the orchestrator moves to another pane", async () => {
    const old = herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    herdr.panes.delete(old.pane_id);
    const moved = herdr.addHost("ses_root");
    child("ses_b");
    await settle();
    expect(mirrorPane("ses_b")?.tab_id).toBe(moved.tab_id);
  });

  test("keeps using the last pane when the TUI switches sessions", async () => {
    const host = herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    host.agent_session = { value: "ses_other" };
    child("ses_b");
    await settle();
    expect(mirrorPane("ses_b")?.tab_id).toBe(host.tab_id);
  });

  test("never falls back to an inherited pane showing something else", async () => {
    const unrelated = herdr.addHost("ses_unrelated");
    process.env.HERDR_PANE_ID = unrelated.pane_id;
    child("ses_a");
    await settle();
    expect(herdr.panes.size).toBe(1);
  });

  test("uses the inherited pane when it reports no session in the same directory", async () => {
    const pane = herdr.addPane({ agent: "opencode" });
    process.env.HERDR_PANE_ID = pane.pane_id;
    child("ses_a");
    await settle();
    expect(mirrorPane("ses_a")?.tab_id).toBe(pane.tab_id);
  });

  test("nested subagents open beside the same orchestrator", async () => {
    const host = herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    child("ses_b", "ses_a");
    await settle();
    expect(mirrorPane("ses_b")?.tab_id).toBe(host.tab_id);
  });

  test("filters roles", async () => {
    process.env.HERDR_SUBAGENT_EXCLUDE = "expl*";
    herdr.addHost("ses_root");
    child("ses_a");
    child("ses_b", "ses_root", "oracle");
    await settle();
    expect(mirrorPane("ses_a")).toBeUndefined();
    expect(mirrorPane("ses_b")).toBeDefined();
  });

  test("survives herdr being unavailable", async () => {
    herdr.addHost("ses_root");
    herdr.down = true;
    child("ses_a");
    finish("ses_a");
    await settle();
    expect(herdr.panes.size).toBe(1);
  });
});

describe("placement", () => {
  const tabsUsed = () => {
    const counts = new Map<string, number>();
    for (const pane of herdr.panes.values()) {
      if (pane.tokens) counts.set(pane.tab_id!, (counts.get(pane.tab_id!) ?? 0) + 1);
    }
    return [...counts.values()];
  };

  test("groups overflow into shared tabs", async () => {
    herdr.addHost("ses_root");
    for (let i = 0; i < 7; i++) child(`ses_${i}`);
    await settle(80);
    expect(tabsUsed()).toEqual([2, 4, 1]);
    const labels = herdr.calls.filter((args) => args[0] === "tab").map((args) => args[3]);
    expect(labels).toEqual(["subagents", "subagents 2"]);
  });

  test("overflow=tab keeps one tab per extra subagent", async () => {
    process.env.HERDR_SUBAGENT_OVERFLOW = "tab";
    herdr.addHost("ses_root");
    for (let i = 0; i < 4; i++) child(`ses_${i}`);
    await settle(80);
    expect(tabsUsed()).toEqual([2, 1, 1]);
  });

  test("reuses the slot of a finished pane that is waiting to close", async () => {
    process.env.HERDR_SUBAGENT_CLOSE_DELAY = "60";
    const host = herdr.addHost("ses_root");
    child("ses_a");
    child("ses_b");
    await settle();
    finish("ses_a");
    await settle();
    expect(mirrorPane("ses_a")).toBeDefined();
    child("ses_c");
    await settle();
    expect(mirrorPane("ses_a")).toBeUndefined();
    expect(mirrorPane("ses_c")?.tab_id).toBe(host.tab_id);
  });
});

describe("lifecycle", () => {
  test("a resumed subagent gets a pane again", async () => {
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    finish("ses_a");
    await settle();
    expect(mirrorPane("ses_a")).toBeUndefined();
    emit("session.execution.started", { sessionID: "ses_a" });
    await settle();
    expect(mirrorPane("ses_a")).toBeDefined();
  });

  test("renaming a finished subagent does not reopen it", async () => {
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    finish("ses_a");
    await settle();
    emit("session.renamed", { sessionID: "ses_a", title: "x" });
    await settle();
    expect(mirrorPane("ses_a")).toBeUndefined();
  });

  test("resuming during the close delay cancels the close", async () => {
    process.env.HERDR_SUBAGENT_CLOSE_DELAY = "0.05";
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    finish("ses_a");
    emit("session.execution.started", { sessionID: "ses_a" });
    await settle(120);
    expect(mirrorPane("ses_a")).toBeDefined();
  });

  test("a failure is labelled, notified, kept through idle, then closed", async () => {
    process.env.HERDR_SUBAGENT_FAILED_CLOSE_DELAY = "0.1";
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    finish("ses_a", "failed", { error: { message: "boom" } });
    emit("session.idle", { sessionID: "ses_a" });
    await settle(30);
    const pane = mirrorPane("ses_a")!;
    expect(herdr.lastState(pane.pane_id)).toBe("idle");
    expect(herdr.calls.some((args) => args.includes("idle=failed"))).toBe(true);
    expect(herdr.count("notification")).toBe(1);
    await settle(150);
    expect(herdr.panes.has(pane.pane_id)).toBe(false);
  });

  test("a focused pane stays until focus moves away", async () => {
    process.env.HERDR_SUBAGENT_CLOSE_DELAY = "0.01";
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    const pane = mirrorPane("ses_a")!;
    pane.focused = true;
    finish("ses_a");
    await settle(60);
    expect(herdr.panes.has(pane.pane_id)).toBe(true);
    pane.focused = false;
    await settle(60);
    expect(herdr.panes.has(pane.pane_id)).toBe(false);
  });

  test("stays blocked until every question is answered", async () => {
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    const { pane_id } = mirrorPane("ses_a")!;
    emit("permission.asked", { id: "per_1", sessionID: "ses_a" });
    emit("form.created", { form: { id: "frm_1", sessionID: "ses_a" } });
    emit("permission.replied", { requestID: "per_1", sessionID: "ses_a" });
    await settle();
    expect(herdr.lastState(pane_id)).toBe("blocked");
    emit("form.replied", { id: "frm_1", sessionID: "ses_a" });
    await settle();
    expect(herdr.lastState(pane_id)).toBe("working");
  });

  test("keep leaves the pane open", async () => {
    process.env.HERDR_SUBAGENT_LIFECYCLE = "keep";
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    finish("ses_a");
    await settle();
    expect(herdr.lastState(mirrorPane("ses_a")!.pane_id)).toBe("idle");
  });

  test("a failed close is retried", async () => {
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    herdr.down = true;
    finish("ses_a");
    await settle(20);
    herdr.down = false;
    await settle(60);
    expect(mirrorPane("ses_a")).toBeUndefined();
  });
});

describe("recovery", () => {
  test("closes a pane whose finish event was missed, but not a running one", async () => {
    herdr.addHost("ses_root");
    child("ses_a");
    child("ses_b");
    await settle();
    running.delete("ses_a");
    await mirrors.sweep();
    await settle(60);
    expect(mirrorPane("ses_a")).toBeUndefined();
    expect(mirrorPane("ses_b")).toBeDefined();
  });

  const crash = () => {
    // Pretend the records belong to a server process that no longer exists.
    const dir = join(home, ".local/share/herdr-subagent-panes/mirrors");
    for (const name of readdirSync(dir)) {
      const data = JSON.parse(readFileSync(join(dir, name), "utf8"));
      writeFileSync(join(dir, name), JSON.stringify({ ...data, ownerPid: 2 ** 30 }));
    }
    running.clear();
  };

  test("a new server closes panes left by a dead one, even after a Herdr restart", async () => {
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    crash();
    herdr.restart();
    boot();
    await settle(60);
    expect(herdr.panes.size).toBe(1);
    expect(records()).toEqual([]);
  });

  test("never closes a pane that is no longer ours", async () => {
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    const pane = mirrorPane("ses_a")!;
    crash();
    herdr.restart();
    pane.label = "my shell";
    boot();
    await settle(60);
    expect(herdr.panes.has(pane.pane_id)).toBe(true);
    expect(records()).toEqual([]);
  });

  test("leaves panes of a live server alone", async () => {
    herdr.addHost("ses_root");
    child("ses_a");
    await settle();
    const dir = join(home, ".local/share/herdr-subagent-panes/mirrors");
    const data = JSON.parse(readFileSync(join(dir, "ses_a.json"), "utf8"));
    writeFileSync(join(dir, "ses_a.json"), JSON.stringify({ ...data, ownerPid: process.ppid }));
    boot();
    await settle(60);
    expect(herdr.panes.size).toBe(2);
  });
});

test("task titles reach neither the log nor the records", async () => {
  herdr.addHost("ses_root");
  child("ses_a");
  await settle();
  const dir = join(home, ".local/share/herdr-subagent-panes");
  expect(readFileSync(join(dir, "plugin.log"), "utf8")).not.toContain("secret");
  expect(readFileSync(join(dir, "mirrors/ses_a.json"), "utf8")).not.toContain("secret");
});

test("events are handled once across plugin instances", () => {
  const isNew = createDeduper();
  expect(isNew({ id: "evt_1", type: "session.idle" }, "ses_a")).toBe(true);
  expect(isNew({ id: "evt_1", type: "session.idle" }, "ses_a")).toBe(false);
});

test("a custom server is passed through", () => {
  process.env.OPENCODE_SERVER = "http://localhost:4096";
  expect(mirrorCommand("ses_a").slice(-4)).toEqual(["--server", "http://localhost:4096", "--session", "ses_a"]);
});
