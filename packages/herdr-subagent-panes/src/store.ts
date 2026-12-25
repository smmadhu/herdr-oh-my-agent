import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { env } from "./config";
import { dataDir, log } from "./log";

// One small file per mirrored pane, so a restarted (or another) OpenCode
// server can clean up panes whose owner died. Separate files avoid write
// contention between servers. No task titles are stored.

export type State = "working" | "blocked" | "done" | "failed";

export type StoredMirror = {
  sessionId: string;
  parentID: string;
  paneId: string;
  terminalId?: string;
  hostPaneId: string;
  agent: string;
  directory: string;
  state: State;
};

type StoredFile = StoredMirror & { ownerPid: number; socket: string };

const SESSION_ID = /^[A-Za-z0-9_-]+$/;
const storeDir = () => join(dataDir(), "mirrors");
const fileFor = (sessionId: string) => join(storeDir(), `${sessionId}.json`);
const socketPath = () =>
  env("HERDR_SOCKET_PATH") ??
  join(process.env.HOME || homedir(), ".config", "herdr", "herdr.sock");

export const saveMirror = (mirror: StoredMirror): void => {
  if (!SESSION_ID.test(mirror.sessionId)) return;
  const { sessionId, parentID, paneId, terminalId, hostPaneId, agent, directory, state } = mirror;
  const data: StoredFile = {
    sessionId, parentID, paneId, terminalId, hostPaneId, agent, directory, state,
    ownerPid: process.pid,
    socket: socketPath(),
  };
  try {
    mkdirSync(storeDir(), { recursive: true, mode: 0o700 });
    const temp = `${fileFor(sessionId)}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    renameSync(temp, fileFor(sessionId));
  } catch (error) {
    log(`could not persist mirror ${sessionId}: ${String(error).slice(0, 200)}`);
  }
};

export const deleteMirror = (sessionId: string): boolean => {
  if (!SESSION_ID.test(sessionId)) return false;
  try {
    unlinkSync(fileFor(sessionId));
    return true;
  } catch {
    return false;
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Mirrors in this Herdr instance whose owning server process is gone. */
export const listAbandoned = (): StoredMirror[] => {
  let names: string[];
  try {
    names = readdirSync(storeDir()).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const result: StoredMirror[] = [];
  for (const name of names) {
    try {
      const data = JSON.parse(readFileSync(join(storeDir(), name), "utf8")) as StoredFile;
      if (`${data.sessionId}.json` !== name || !data.paneId || !Number.isInteger(data.ownerPid)) continue;
      if (data.socket !== socketPath()) continue;
      if (data.ownerPid !== process.pid && alive(data.ownerPid)) continue;
      result.push(data);
    } catch {
      // partially written or foreign file
    }
  }
  return result;
};
