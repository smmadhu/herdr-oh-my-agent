import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The log is the only observable surface when things go wrong, so every
// decision is recorded here. Tail it with:
//   tail -f ~/.local/share/herdr-subagent-panes/plugin.log
const MAX_LOG_BYTES = 1_000_000;

export const dataDir = (): string =>
  join(process.env.HOME || homedir(), ".local", "share", "herdr-subagent-panes");

export const log = (message: string): void => {
  try {
    const dir = dataDir();
    const file = join(dir, "plugin.log");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      if (statSync(file).size > MAX_LOG_BYTES) {
        renameSync(file, `${file}.1`);
        chmodSync(`${file}.1`, 0o600);
      }
    } catch {
      // no log file yet
    }
    appendFileSync(file, `${new Date().toISOString()} [pid ${process.pid}] ${message}\n`, {
      mode: 0o600,
    });
  } catch {
    // logging must never break the plugin
  }
};
