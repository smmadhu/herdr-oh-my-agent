import { spawn } from "node:child_process";
import { log } from "./log";

const TIMEOUT_MS = 5000;
const MAX_STDOUT_BYTES = 2_000_000;
const MAX_STDERR_BYTES = 200_000;

/** Runs one herdr CLI call. Resolves to undefined on any failure; never rejects. */
export type Herdr = (args: string[]) => Promise<any | undefined>;

export type PaneInfo = {
  pane_id: string;
  tab_id?: string;
  workspace_id?: string;
  terminal_id?: string;
  label?: string;
  agent?: string;
  cwd?: string;
  foreground_cwd?: string;
  focused?: boolean;
  agent_session?: { value?: string };
  tokens?: Record<string, string>;
};

export type Snapshot = Map<string, PaneInfo>;

// Task titles and failure text can be sensitive; keep them out of the log.
const PRIVATE_FLAGS = new Set(["--label", "--title", "--display-agent", "--message", "--body"]);
export const describeArgs = (args: string[]): string =>
  args
    .map((arg, i) =>
      PRIVATE_FLAGS.has(args[i - 1]) ||
      (args[1] === "rename" && i === 3) ||
      (args[0] === "notification" && i === 2)
        ? "<redacted>"
        : arg,
    )
    .join(" ");

export const createHerdr =
  (bin: string): Herdr =>
  (args) =>
    new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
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
        child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
      } catch (error) {
        log(`herdr spawn failed: herdr ${describeArgs(args)} :: ${String(error).slice(0, 300)}`);
        finish(undefined);
        return;
      }
      timer = setTimeout(() => {
        log(`herdr timeout (${TIMEOUT_MS}ms): herdr ${describeArgs(args)}`);
        try {
          child.kill("SIGKILL");
        } catch {
          // process may already be gone
        }
        finish(undefined);
      }, TIMEOUT_MS);

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes >= MAX_STDOUT_BYTES) return;
        stdout.push(chunk);
        stdoutBytes += chunk.length;
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return;
        stderr.push(chunk);
        stderrBytes += chunk.length;
      });
      child.on("error", (error) => {
        if (settled) return;
        log(`herdr error: herdr ${describeArgs(args)} :: ${String(error).slice(0, 300)}`);
        finish(undefined);
      });
      child.on("close", (code, signal) => {
        if (settled) return;
        if (code !== 0) {
          const text = Buffer.concat(stderr).toString().trim().slice(0, 300);
          log(`herdr exit ${code ?? signal}: herdr ${describeArgs(args)} :: ${text}`);
          finish(undefined);
          return;
        }
        try {
          finish(JSON.parse(Buffer.concat(stdout).toString()));
        } catch {
          finish({});
        }
      });
    });

/** All panes by id, or undefined when Herdr could not be queried. */
export const snapshot = async (herdr: Herdr): Promise<Snapshot | undefined> => {
  const panes = (await herdr(["pane", "list"]))?.result?.panes;
  if (!Array.isArray(panes)) return undefined;
  return new Map(
    panes.filter((pane) => pane?.pane_id).map((pane) => [String(pane.pane_id), pane as PaneInfo]),
  );
};
