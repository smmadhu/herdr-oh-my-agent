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
  `herdr pane list` (falling back to `HERDR_PANE_ID`/`HERDR_WORKSPACE_ID`).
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
   (comments, embedded control characters); the script handles that with a
   textual splice fallback. Do not naively parse-and-rewrite the file.

## Install procedure

```bash
# 1. Dependencies for the OpenCode plugin
bun install --cwd packages/herdr-subagent-panes

# 2. Sanity: typecheck must pass
cd packages/herdr-subagent-panes && bunx tsc --noEmit --strict --target es2022 \
  --moduleResolution bundler --module esnext --lib es2022,dom --types bun index.ts

# 3. Register in opencode.json (idempotent, takes a backup)
bun scripts/register-opencode-plugin.mjs
#    Remove later with: bun scripts/register-opencode-plugin.mjs --remove
```

If installed through Herdr instead (`herdr plugin install
smmadhu/herdr-oh-my-agent`), step 1 runs automatically at install time and
step 3 is the manifest action
`smmadhu.herdr-oh-my-agent.register`.

Registration honors `OPENCODE_CONFIG`; otherwise it edits
`~/.config/opencode/opencode.json`. A restart of opencode is required —
plugins load at startup only.

## Configuration surface

Environment variables read once when opencode starts (full table in
README.md): `HERDR_SUBAGENT_PANES`, `HERDR_SUBAGENT_PLACEMENT` (split|tab),
`HERDR_SUBAGENT_DIRECTION` (down|right, default down), `HERDR_SUBAGENT_RATIO`,
`HERDR_SUBAGENT_MAX_STACK` (default 2; overflow opens tabs),
`HERDR_SUBAGENT_LIFECYCLE` (keep|close_on_done, default close_on_done),
`HERDR_SUBAGENT_MAX_PANES`, optional `OPENCODE_SERVER`, optional
`HERDR_BIN_PATH`.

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
   pane: `HERDR_SUBAGENT_PLACEMENT=tab opencode`.
3. Check the decision log:
   `cat ~/.local/share/herdr-subagent-panes/plugin.log`
   - `active: pane=… …` → loaded and armed. Proceed.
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
   `event session.created: id=ses_… parentID=ses_…` → `mirroring ses_…` →
   `spawned pane <pane-id> (agent=oracle)`, and a pane/tab appears in Herdr.
   `parentID=none` means the prompt did not delegate — pick a stronger prompt,
   not a different plugin configuration.
6. Failure lines carry the exact cause: `herdr exit <code> … :: <stderr>`,
   `herdr timeout`, `no Herdr pane found for parent session …`, or
   `spawn failed`. Fix what they name (herdr not on PATH, pane id stale, etc.)
   rather than guessing.

## File map

| Path | Purpose |
|---|---|
| `packages/herdr-subagent-panes/index.ts` | The entire OpenCode plugin (single file) |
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
- After changes: re-run the typecheck command above, then the smoke test:
  `HERDR_SUBAGENT_PANES=0 bun -e 'const m = await import("./index.ts");
  console.log(m.default.id, typeof m.default.setup)'`
  — must print `herdr.subagent-panes function`. Also test in an isolated
  temporary HOME against a fake `herdr` binary: load the plugin via
  `opencode serve`, create a child session with `parentID`, and confirm
  `pane list` → `pane split` → `pane run` (`opencode mini --session ...`).
- Version bumps go in both `packages/herdr-subagent-panes/package.json` and
  `herdr-plugin.toml`.
