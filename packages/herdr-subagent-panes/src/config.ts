import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { log } from "./log";

export type Config = {
  enabled: boolean;
  placement: "split" | "tab";
  direction: "down" | "right";
  ratio: number;
  maxStack: number;
  overflow: "group" | "tab";
  overflowMaxStack: number;
  lifecycle: "close_on_done" | "keep";
  closeDelay: number;
  failedCloseDelay: number;
  maxPanes: number;
  include: string[];
  exclude: string[];
  notifications: "off" | "failed" | "all";
};

export const DEFAULTS: Config = {
  enabled: true,
  placement: "split",
  direction: "down",
  ratio: 0.4,
  maxStack: 2,
  overflow: "group",
  overflowMaxStack: 4,
  lifecycle: "close_on_done",
  closeDelay: 10,
  failedCloseDelay: 120,
  maxPanes: 8,
  include: [],
  exclude: [],
  notifications: "failed",
};

type Parser<T> = (raw: unknown) => T | undefined;

const oneOf =
  <T extends string>(...values: T[]): Parser<T> =>
  (raw) =>
    values.find((value) => value === raw);

const num =
  (min: number, max: number, integer = false): Parser<number> =>
  (raw) => {
    if (typeof raw !== "number" && typeof raw !== "string") return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value)) return undefined;
    return Math.min(max, Math.max(min, integer ? Math.floor(value) : value));
  };

const bool: Parser<boolean> = (raw) =>
  raw === true || raw === "1" || raw === "true"
    ? true
    : raw === false || raw === "0" || raw === "false"
      ? false
      : undefined;

const list: Parser<string[]> = (raw) => {
  const items = typeof raw === "string" ? raw.split(",") : raw;
  if (!Array.isArray(items) || items.some((item) => typeof item !== "string")) return undefined;
  return items.map((item: string) => item.trim().toLowerCase()).filter(Boolean);
};

const DAY = 86_400;
const FIELDS: { [K in keyof Config]: { env: string; parse: Parser<Config[K]> } } = {
  enabled: { env: "HERDR_SUBAGENT_PANES", parse: bool },
  placement: { env: "HERDR_SUBAGENT_PLACEMENT", parse: oneOf("split", "tab") },
  direction: { env: "HERDR_SUBAGENT_DIRECTION", parse: oneOf("down", "right") },
  ratio: { env: "HERDR_SUBAGENT_RATIO", parse: num(0.1, 0.9) },
  maxStack: { env: "HERDR_SUBAGENT_MAX_STACK", parse: num(0, 20, true) },
  overflow: { env: "HERDR_SUBAGENT_OVERFLOW", parse: oneOf("group", "tab") },
  overflowMaxStack: { env: "HERDR_SUBAGENT_OVERFLOW_MAX_STACK", parse: num(1, 20, true) },
  lifecycle: { env: "HERDR_SUBAGENT_LIFECYCLE", parse: oneOf("close_on_done", "keep") },
  closeDelay: { env: "HERDR_SUBAGENT_CLOSE_DELAY", parse: num(0, DAY) },
  failedCloseDelay: { env: "HERDR_SUBAGENT_FAILED_CLOSE_DELAY", parse: num(0, DAY) },
  maxPanes: { env: "HERDR_SUBAGENT_MAX_PANES", parse: num(1, 100, true) },
  include: { env: "HERDR_SUBAGENT_INCLUDE", parse: list },
  exclude: { env: "HERDR_SUBAGENT_EXCLUDE", parse: list },
  notifications: { env: "HERDR_SUBAGENT_NOTIFICATIONS", parse: oneOf("off", "failed", "all") },
};

export const env = (key: string): string | undefined => process.env[key]?.trim() || undefined;

// Config is re-read for every subagent, so warn once per distinct problem.
const warned = new Set<string>();
const warn = (message: string): void => {
  if (warned.has(message)) return;
  warned.add(message);
  log(message);
};

const apply = (target: Config, source: Record<string, unknown>, origin: string): void => {
  for (const key of Object.keys(source)) {
    if (key === "$schema") continue;
    const field = Object.hasOwn(FIELDS, key) ? FIELDS[key as keyof Config] : undefined;
    if (!field) {
      warn(`config: ignoring unknown key "${key}" in ${origin}`);
      continue;
    }
    const value = field.parse(source[key]);
    if (value === undefined) warn(`config: ignoring invalid value for "${key}" in ${origin}`);
    else Object.assign(target, { [key]: value });
  }
};

const readJson = (file: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    warn(`config: ${file} is not a JSON object; ignoring it`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      warn(`config: could not read ${file}: ${String(error).slice(0, 200)}`);
    }
  }
  return {};
};

export const userConfigPath = (): string =>
  join(
    env("XDG_CONFIG_HOME") ?? join(process.env.HOME || homedir(), ".config"),
    "herdr-subagent-panes",
    "config.json",
  );

export const PROJECT_CONFIG = ".herdr-subagent-panes.json";

/** Nearest project config between `directory` and its repository root. */
const projectConfigPath = (directory: string): string | undefined => {
  for (let dir = directory; ; dir = dirname(dir)) {
    const file = join(dir, PROJECT_CONFIG);
    if (existsSync(file)) return file;
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return undefined;
  }
};

/**
 * Defaults < user file < project file < environment. Project files can come
 * from an untrusted checkout, so only the display settings above are readable
 * from them; the herdr binary and server URL stay environment-only.
 */
export const loadConfig = (directory?: string): Config => {
  const config = { ...DEFAULTS };
  const userFile = userConfigPath();
  apply(config, readJson(userFile), userFile);
  const projectFile = directory ? projectConfigPath(directory) : undefined;
  if (projectFile) apply(config, readJson(projectFile), projectFile);
  const fromEnv: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(FIELDS)) {
    const value = env(field.env);
    if (value !== undefined) fromEnv[key] = value;
  }
  apply(config, fromEnv, "environment");
  return config;
};

const matches = (role: string, pattern: string): boolean =>
  new RegExp(
    `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, ".*")}$`,
  ).test(role);

export const roleAllowed = (role: string, config: Config): boolean =>
  (config.include.length === 0 || config.include.some((pattern) => matches(role, pattern))) &&
  !config.exclude.some((pattern) => matches(role, pattern));
