import { afterEach, beforeEach, expect, test } from "bun:test";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "jsonc-parser";

const script = resolve(import.meta.dir, "../../../scripts/register-opencode-plugin.mjs");
const plugin = resolve(import.meta.dir, "..");
let dir: string;
let config: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "herdr-register-"));
  config = join(dir, "opencode.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (args: string[] = [], env: Record<string, string> = { OPENCODE_CONFIG: config }) => {
  const { OPENCODE_CONFIG, XDG_CONFIG_HOME, ...rest } = process.env;
  const result = Bun.spawnSync([process.execPath, script, ...args], { env: { ...rest, ...env } });
  return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
};
const read = () => readFileSync(config, "utf8");

test("round-trips a commented config without touching the rest", () => {
  const text = '{\n  // "plugin": []\n  "model": "x", // keep\n  "plugin": ["a"]\n}\n';
  writeFileSync(config, text);
  expect(run().code).toBe(0);
  expect(parse(read())).toEqual({ model: "x", plugin: ["a", plugin] });
  expect(read()).toContain('// "plugin": []');
  expect(run().out).toContain("already registered");
  expect(run(["--remove"]).code).toBe(0);
  expect(parse(read())).toEqual({ model: "x", plugin: ["a"] });
  expect(readdirSync(dir).filter((name) => name.includes(".bak.")).length).toBe(2);
});

test("adds a missing plugin array even when only a comment mentions one", () => {
  writeFileSync(config, '{\n  // "plugin": []\n  "model": "x"\n}\n');
  expect(run().code).toBe(0);
  expect(parse(read())).toEqual({ model: "x", plugin: [plugin] });
});

test("replaces another checkout of this plugin", () => {
  writeFileSync(config, JSON.stringify({ plugin: ["/old/packages/herdr-subagent-panes", "b"] }));
  expect(run().out).toContain("replaced other copy");
  expect(parse(read())).toEqual({ plugin: ["b", plugin] });
});

test("creates missing directories and prefers an existing .jsonc", () => {
  expect(run([], { XDG_CONFIG_HOME: join(dir, "x") }).code).toBe(0);
  expect(parse(readFileSync(join(dir, "x/opencode/opencode.json"), "utf8")).plugin).toEqual([plugin]);
  rmSync(join(dir, "x/opencode/opencode.json"));
  writeFileSync(join(dir, "x/opencode/opencode.jsonc"), "{}");
  expect(run([], { XDG_CONFIG_HOME: join(dir, "x") }).code).toBe(0);
  expect(readdirSync(join(dir, "x/opencode"))).not.toContain("opencode.json");
});

test("refuses a config it cannot understand", () => {
  for (const text of ["[]", "", '{"plugin": "a"}']) {
    writeFileSync(config, text);
    expect(run().code).toBe(1);
    expect(read()).toBe(text);
  }
});

test("keeps a symlinked config a symlink", () => {
  writeFileSync(join(dir, "real.json"), "{}");
  symlinkSync(join(dir, "real.json"), config);
  expect(run().code).toBe(0);
  expect(lstatSync(config).isSymbolicLink()).toBe(true);
  expect(parse(read()).plugin).toEqual([plugin]);
});
