# AGENTS.md — operating guide for coding agents

Instructions for an agent asked to install, configure, verify, or debug this
plugin on a user's machine. Read README.md first for the human-level overview.

## What this repository is

An OpenCode v2 plugin (`packages/herdr-subagent-panes/`) that mirrors every
oh-my-openagent subagent delegation into its own Herdr pane or tab by running
`opencode mini --session <child-session-id>` in the child session's directory,
plus a Herdr plugin manifest (`herdr-plugin.toml`) that packages installation
and registration. This repository is an unofficial OpenCode v2 fork of
[GavinTomlins/herdr-oh-my-agent](https://github.com/GavinTomlins/herdr-oh-my-agent).

Key facts you should not re-derive:

- omo delegations create real child OpenCode sessions (`parentID` set). This
  plugin observes `session.created` events; it never alters delegation and
  never executes anything twice.
- This plugin targets the **OpenCode v2 plugin API** (default export
  `{ id, setup }`; `PluginContext.event.subscribe` and
  `PluginContext.session.get`). It also runs inside OpenCode v2's shared
  background server, which may not inherit `HERDR_PANE_ID`. The plugin resolves
  the orchestrator Herdr pane by matching the parent session id in
  `herdr pane list`. The inherited `HERDR_PANE_ID` names whichever pane
  started the shared server, so it is only trusted when that pane runs an
  OpenCode without a reported session in the same directory.
  It no-ops when no matching Herdr pane exists or the herdr binary fails.
- All `herdr` CLI calls are wrapped in a 5s timeout and swallow failures by
  design; the debug log is the only place failures surface.

## Safety rules

1. **Never run Herdr control/inspect commands from outside a Herdr pane.**
   Check `test "${HERDR_ENV:-}" = "1"` first. If it fails, hand the command to
   the user instead of running it.
2. **Never kill a running opencode process without checking with the user** —
   it may be mid-orchestration. Sessions persist on disk, but in-flight work
   is interrupted.
3. **Always back up `opencode.json` before modifying it.** The provided
   `scripts/register-opencode-plugin.mjs` does this automatically — prefer it
   over hand-editing. Some real-world configs are not strictly parseable JSON
   (comments, embedded control characters); the script edits only the `plugin`
   array, verifies the result before writing, and replaces other checkouts of
   this plugin (two copies would open two panes per subagent). Do not naively parse-and-rewrite the file.

## Install procedure

```bash
# 1. Dependencies for the OpenCode plugin
bun install --cwd packages/herdr-subagent-panes

# 2. Sanity: typecheck and tests must pass
(cd packages/herdr-subagent-panes && bun run typecheck && bun test)

# 3. Register in opencode.json (idempotent, takes a backup)
bun scripts/register-opencode-plugin.mjs
#    Remove later with: bun scripts/register-opencode-plugin.mjs --remove
```

If installed through Herdr instead (`herdr plugin install
smmadhu/herdr-oh-my-agent`), step 1 runs automatically at install time and
step 3 is the manifest action
`smmadhu.herdr-oh-my-agent.register`.

Registration honors `OPENCODE_CONFIG`; otherwise it edits
`~/.config/opencode/opencode.json` (or an existing `opencode.jsonc`). A restart of opencode is required —
plugins load at startup only.

## Configuration surface

Settings come from `~/.config/herdr-subagent-panes/config.json`, then
`.herdr-subagent-panes.json` in the project, then environment variables (full
table in README.md). Files are re-read for every subagent. Environment
variables are those of the shared OpenCode server process, so they only change
when that server restarts; prefer the file. `OPENCODE_SERVER` and
`HERDR_BIN_PATH` are environment-only on purpose: project files may come from
an untrusted checkout.

OpenCode v2 uses its shared background service by default, so no port
configuration is needed. The new pane runs `opencode mini --session <child>` in the child directory;
if the orchestrator uses a non-default server, set `OPENCODE_SERVER=<url>` so
the plugin passes `--server <url>`. Do not advise users to pin `--port`: that
is an OpenCode v1 pattern and causes "opencode hangs at launch" when an older
instance still holds the port.

## Verification procedure

1. Confirm registration: the absolute path of `packages/herdr-subagent-panes`
   appears in the `plugin` array of the opencode config.
2. Have the user (or a Herdr-hosted agent) restart opencode inside a Herdr
   pane.
3. Check the decision log:
   `cat ~/.local/share/herdr-subagent-panes/plugin.log`
   - `active: dir=… config=…` → loaded and armed (once per directory). Proceed.
   - `loaded but disabled: HERDR_SUBAGENT_PANES=0` → disabled by configuration.
   - `skip …: no Herdr pane found for parent session …` → the orchestrator's
     Herdr pane could not be resolved (run OpenCode inside a Herdr pane and
     verify `herdr` is on PATH for the server process).
   - No file → plugin not loaded; re-check registration and the restart.
4. Trigger a real delegation. Coordinators refuse artificial busywork, so use
   a small genuine task, e.g.:
   "Delegate to the oracle subagent: read README.md and give a one-paragraph
   assessment of its structure."
5. Expected log sequence:
   `child session ses_… parentID=ses_…` →
   `spawned pane <pane-id> for ses_… (agent=omo-oracle, host=…)`, and a
   pane/tab appears in Herdr. No `child session` line means the prompt did not delegate — pick a stronger prompt,
   not a different plugin configuration.
6. Failure lines carry the exact cause: `herdr exit <code> … :: <stderr>`,
   `herdr timeout`, `no Herdr pane found for parent session …`, or
   `spawn failed`. Fix what they name (herdr not on PATH, pane id stale, etc.)
   rather than guessing.

## File map

| Path | Purpose |
|---|---|
| `packages/herdr-subagent-panes/index.ts` | Plugin entry: guards, event subscription |
| `packages/herdr-subagent-panes/src/mirrors.ts` | Pane lifecycle: open, report, close, recover |
| `packages/herdr-subagent-panes/src/layout.ts` | Pane placement: stacks, overflow tabs, ratios |
| `packages/herdr-subagent-panes/src/{config,events,herdr,log,store}.ts` | Settings, event mapping, CLI wrapper, log, on-disk records |
| `packages/herdr-subagent-panes/test/` | Tests, run against an in-memory Herdr |
| `packages/herdr-subagent-panes/README.md` | Plugin-level docs |
| `scripts/register-opencode-plugin.mjs` | Safe opencode.json registration/unregistration |
| `herdr-plugin.toml` | Herdr manifest: build + register/unregister actions |
| `PLAN.md` | Design rationale, constraints, phased roadmap |

## Editing the plugin

- Keep the no-op guards (disabled flag, unresolvable host pane, unavailable
  `herdr`) and the timeout wrapper around every herdr call — delegation must
  never be able to fail because of this plugin.
- Log every new decision path via the existing `log()` helper; the log file is
  the only observable surface when things go wrong.
- Never close a pane without the ownership check (`owns` in `mirrors.ts`): pane
  ids can outlive this plugin's knowledge of them, and a wrong close destroys
  the user's work.
- After changes run `bun run typecheck` and `bun test` in
  `packages/herdr-subagent-panes`. Cover new lifecycle paths in
  `test/mirrors.test.ts`; `test/fake-herdr.ts` stands in for Herdr. For an
  end-to-end check use a separate `HOME`, `HERDR_SOCKET_PATH` and OpenCode
  server port, never the user's live ones.
- Version bumps go in both `packages/herdr-subagent-panes/package.json` and
  `herdr-plugin.toml`.
