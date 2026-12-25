import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULTS, loadConfig, PROJECT_CONFIG, roleAllowed, userConfigPath } from "../src/config";
import { describeArgs } from "../src/herdr";

let home: string;
let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(HERDR_|XDG_)/.test(key)) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "herdr-config-"));
  process.env.HOME = home;
});
afterEach(() => {
  process.env = saved;
  rmSync(home, { recursive: true, force: true });
});
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

test("defaults < user < project < environment", () => {
  const repo = join(home, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "a/b"), { recursive: true });
  write(userConfigPath(), '{"maxStack":3,"ratio":0.5,"direction":"right"}');
  write(join(repo, PROJECT_CONFIG), '{"maxStack":4,"ratio":0.6}');
  process.env.HERDR_SUBAGENT_MAX_STACK = "5";
  expect(loadConfig(join(repo, "a/b"))).toEqual({ ...DEFAULTS, maxStack: 5, ratio: 0.6, direction: "right" });
});

test("a project file above the repository root is ignored", () => {
  write(join(home, PROJECT_CONFIG), '{"maxStack":4}');
  mkdirSync(join(home, "repo/.git"), { recursive: true });
  expect(loadConfig(join(home, "repo"))).toEqual(DEFAULTS);
});

test("bad files and values fall back", () => {
  write(userConfigPath(), "{nope");
  process.env.HERDR_SUBAGENT_RATIO = "wide";
  process.env.HERDR_SUBAGENT_MAX_PANES = "0";
  expect(loadConfig()).toEqual({ ...DEFAULTS, maxPanes: 1 });
  write(userConfigPath(), '{"constructor":1,"maxStack":null,"include":[1],"closeDelay":30}');
  delete process.env.HERDR_SUBAGENT_MAX_PANES;
  expect(loadConfig()).toEqual({ ...DEFAULTS, closeDelay: 30 });
});

test("role filters", () => {
  const config = { ...DEFAULTS, include: ["omo.*", "oracle"], exclude: ["omo.b"] };
  expect(["omo.a", "omo.b", "omoxa", "oracle", "explore"].map((role) => roleAllowed(role, config)))
    .toEqual([true, false, false, true, false]);
});

test("logged herdr commands hide titles", () => {
  expect(describeArgs(["pane", "rename", "w1:p1", "secret"])).toBe("pane rename w1:p1 <redacted>");
  expect(describeArgs(["tab", "create", "--label", "secret", "--no-focus"])).toBe(
    "tab create --label <redacted> --no-focus",
  );
});
