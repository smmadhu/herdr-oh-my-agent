#!/usr/bin/env bun
// Registers (or with --remove, unregisters) the bundled OpenCode plugin in
// the `plugin` array of the user's opencode.json(c). Idempotent. Edits only
// that array, so comments and formatting survive; writes a timestamped backup
// first and refuses to write a result it cannot verify.

import {
  copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const remove = process.argv.includes("--remove");
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pluginPath = join(repoRoot, "packages", "herdr-subagent-panes");

let jsonc;
try {
  jsonc = createRequire(join(pluginPath, "package.json"))("jsonc-parser");
} catch {
  fail(`dependencies missing; run: bun install --cwd "${pluginPath}"`);
}

const configDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
const candidates = ["opencode.json", "opencode.jsonc"].map((name) => join(configDir, name));
const configPath = process.env.OPENCODE_CONFIG || candidates.find(existsSync) || candidates[0];

if (!existsSync(configPath)) {
  if (remove) {
    console.log(`nothing to do: ${configPath} does not exist`);
    process.exit(0);
  }
  mkdirSync(dirname(configPath), { recursive: true });
  const config = { $schema: "https://opencode.ai/config.json", plugin: [pluginPath] };
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  console.log(`created ${configPath} with plugin registered`);
  process.exit(0);
}

const parse = (text) => {
  const errors = [];
  const value = jsonc.parse(text, errors, { allowTrailingComma: true });
  return { value, errors: errors.length };
};
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// Entries are a path/package name, or [path, options].
const pathOf = (entry) => {
  const path = Array.isArray(entry) ? entry[0] : entry;
  return typeof path === "string" ? path.replace(/^file:\/\//, "").replace(/\/+$/, "") : "";
};
const isOurs = (entry) => pathOf(entry) === pluginPath;
// Another checkout of this plugin would open a second pane per subagent.
const isOtherCopy = (entry) =>
  !isOurs(entry) && pathOf(entry).endsWith("/packages/herdr-subagent-panes");

const original = readFileSync(configPath, "utf8");
const before = parse(original);
const manual = `edit the "plugin" array manually; the entry is:\n  ${pluginPath}`;
if (!isObject(before.value)) fail(`${configPath} is not a JSON object; ${manual}`);
const current = before.value.plugin;
if (current !== undefined && !Array.isArray(current)) {
  fail(`"plugin" in ${configPath} is not an array; ${manual}`);
}

const entries = current ?? [];
const others = entries.filter(isOtherCopy);
if (remove ? !entries.some(isOurs) : entries.some(isOurs) && others.length === 0) {
  console.log(
    remove ? `not registered in ${configPath}; nothing to do` : `already registered in ${configPath}`,
  );
  process.exit(0);
}

const formattingOptions = { insertSpaces: true, tabSize: 2 };
let updated = original;
const edit = (path, value, options) => {
  updated = jsonc.applyEdits(
    updated,
    jsonc.modify(updated, path, value, { formattingOptions, ...options }),
  );
};
for (let i = entries.length - 1; i >= 0; i--) {
  if (remove ? isOurs(entries[i]) : isOtherCopy(entries[i])) edit(["plugin", i], undefined);
}
if (!remove && !entries.some(isOurs)) {
  if (current === undefined) edit(["plugin"], [pluginPath]);
  else edit(["plugin", -1], pluginPath, { isArrayInsertion: true });
}

const expected = entries.filter((entry) => !(remove ? isOurs(entry) : isOtherCopy(entry)));
if (!remove && !entries.some(isOurs)) expected.push(pluginPath);
const after = parse(updated);
if (
  after.errors > before.errors ||
  JSON.stringify(after.value) !== JSON.stringify({ ...before.value, plugin: expected })
) {
  fail(`could not safely update ${configPath} (left unchanged); ${manual}`);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = `${configPath}.bak.${stamp}`;
copyFileSync(configPath, backupPath);
// Write beside the real file and rename, so an interruption cannot truncate
// it; resolving first keeps a symlinked (dotfiles) config a symlink.
const target = realpathSync(configPath);
const temp = join(dirname(target), `.${basename(target)}.${process.pid}.tmp`);
writeFileSync(temp, updated, { mode: statSync(target).mode });
renameSync(temp, target);

if (!remove) for (const entry of others) console.log(`replaced other copy: ${pathOf(entry)}`);
console.log(
  `${remove ? "unregistered from" : "registered in"} ${configPath} (backup: ${backupPath})`,
);
console.log("restart opencode for the change to take effect");
