# herdr-subagent-panes (OpenCode v2)

Part of the [OpenCode v2 fork of herdr-oh-my-agent](../../README.md), an
unofficial fork of [GavinTomlins/herdr-oh-my-agent](https://github.com/GavinTomlins/herdr-oh-my-agent).

OpenCode v2 plugin that mirrors every oh-my-openagent subagent delegation into
its own Herdr pane (or tab) by attaching to the real child OpenCode session in
the new pane:

```
opencode mini --session <childSessionId>
```

The pane is created with `--cwd <childSessionDir>`, so the compact `mini` view
starts in the child session's directory. The v2 CLI connects to OpenCode's
shared background service by default. If the orchestrator runs against a
non-default server, set `OPENCODE_SERVER=<url>` to pass `--server <url>` to the
new pane.

Observation only — omo's native delegation is untouched and nothing executes
twice. Each pane shows the genuine subagent session (live while it works, full
transcript replay afterwards), and sessions persist on disk so panes can be
re-attached any time.

See the [repository README](../../README.md) for installation, usage examples,
and troubleshooting, and [AGENTS.md](../../AGENTS.md) for agent-operable
install/verify procedures.

## Requirements

- **OpenCode v2.4.4+** (the plugin uses the v2 plugin module shape: default
  export `{ id, setup }`, `PluginContext.event.subscribe`, and
  `PluginContext.session.get`).
- A Herdr-managed pane running the orchestrator session. The host pane is
  resolved from `herdr pane list` by the parent OpenCode session id, with
  `HERDR_PANE_ID`/`HERDR_WORKSPACE_ID` used as a fallback when present. This
  keeps the plugin working inside OpenCode v2's shared background server,
  which may not inherit pane environment variables.
- `herdr` on PATH inside the server process (or set `HERDR_BIN_PATH`).
- No port setup: OpenCode v2 uses its shared background service by default.
  Set `OPENCODE_SERVER` only when attaching to a custom server URL.
- omo's own tmux mirroring stays **disabled** (`tmux.enabled: false`, the
  default) — this plugin is its Herdr analogue.

## Install / register

```bash
bun install --cwd .                      # from this directory
bun ../../scripts/register-opencode-plugin.mjs   # adds this path to opencode.json
```

Or add this directory's absolute path to the `plugin` array of your
`opencode.json` manually. Restart opencode afterwards — plugins load at
startup only.

## Configuration (env vars, read at plugin load)

| Variable | Default | Meaning |
|---|---|---|
| `HERDR_SUBAGENT_PANES` | `1` | `0` disables entirely |
| `HERDR_SUBAGENT_PLACEMENT` | `split` | `tab` = new tab per subagent; `split` = panes stacked under the orchestrator |
| `HERDR_SUBAGENT_DIRECTION` | `down` | `down` = subagent panes stacked below the main pane; `right` = columns beside it |
| `HERDR_SUBAGENT_RATIO` | `0.4` | main pane's share of the first split (split placement only, `0.1`–`0.9`); subagent panes share the rest evenly |
| `HERDR_SUBAGENT_MAX_STACK` | `2` | max subagent panes stacked in the main tab; extra subagents open in their own labeled tabs |
| `HERDR_SUBAGENT_LIFECYCLE` | `close_on_done` | `close_on_done` closes the pane/tab when the subagent finishes; `keep` leaves it open for review |
| `HERDR_SUBAGENT_MAX_PANES` | `8` | cap on live mirror panes per orchestrator session; closed panes are pruned automatically |
| `OPENCODE_SERVER` | unset | optional `--server <url>` passed to the `opencode` command in the new pane |
| `HERDR_BIN_PATH` | `herdr` on PATH | optional explicit path to the `herdr` executable |

With the default `close_on_done`, panes close automatically when the subagent
finishes. Set `HERDR_SUBAGENT_LIFECYCLE=keep` to leave panes open for review;
max-panes slots are then only freed when panes are closed or deleted, so heavy
orchestrations may want a higher cap.

## How it works

1. `event` subscription (v2 `PluginContext.event.subscribe`): `session.created`
   (or `session.renamed` / update fetch) with a `parentID` → a subagent was
   delegated.
2. Resolves the orchestrator's Herdr pane by matching the parent session id in
   `herdr pane list` (falling back to `HERDR_PANE_ID`).
3. Waits until the server can serve the child session (`session.get`).
4. `herdr pane split` / `herdr tab create` (`--no-focus`), reads the new pane
   id from the JSON response.
5. Creates the pane/tab with `--cwd <child dir>` and runs
   `herdr pane run <paneId> "env … opencode mini --session '<child>'"` (adds
   `--server <url>` when `OPENCODE_SERVER` is set). The compact `mini` view is
   used because OpenCode's full TUI reserves the bottom of short panes for its
   composer/subagent panel, leaving stacked subagent panes looking like the
   same empty "Subagents" menu. The child command keeps `HERDR_ENV=1` (so
   OpenCode hides its own session tab strip inside Herdr) and sets
   `OPENCODE_CLI_CONFIG_CONTENT={"tabs":{"mode":"off"}}`, while unsetting
   `HERDR_PANE_ID`/`HERDR_SOCKET_PATH`/workspace/tab IDs so Herdr's built-in
   OpenCode TUI reporter does not report the orchestrator's session.
6. Reports display metadata (`--display-agent <role>: <task>`, tokens
   `parent`/`session`, title) and drives the pane's semantic status itself via
   `herdr pane report-agent` from the child session's execution/permission/form
   events (`working`, `blocked`, `idle`); an explicit resume command is
   attached for Herdr session restore.
7. `session.idle`/`session.deleted` / execution finished → pane closes per
   lifecycle config (default `close_on_done`).

All herdr calls are best-effort: 5s timeout, `.nothrow().quiet()`, failures
never affect delegation. Every decision is appended to
`~/.local/share/herdr-subagent-panes/plugin.log`.

## Verify (inside a Herdr pane)

```bash
HERDR_SUBAGENT_PLACEMENT=tab opencode
```

Then give the orchestrator a real task that delegates (e.g. "Delegate to the
oracle subagent: read README.md and assess its structure"). A new tab/pane
should appear within ~2s of delegation. Trivial-sounding test prompts can be
refused as busywork — use a plausible small task.
