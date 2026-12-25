# herdr-oh-my-agent

**See every OpenCode subagent working live, each in its own [Herdr](https://herdr.dev) pane or tab — with full session state and scrollback.**

[![CI](https://github.com/smmadhu/herdr-oh-my-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/smmadhu/herdr-oh-my-agent/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/smmadhu/herdr-oh-my-agent)](https://github.com/smmadhu/herdr-oh-my-agent/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Herdr](https://img.shields.io/badge/herdr-%E2%89%A50.7.5-4c9a6a)](https://herdr.dev/docs/install/)
[![OpenCode](https://img.shields.io/badge/opencode-%E2%89%A52.4.4-3178c6)](https://opencode.ai)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux-lightgrey)](#requirements)

Built for OpenCode v2, and based on [the original project](https://github.com/GavinTomlins/herdr-oh-my-agent) by [Gavin Tomlins](https://github.com/GavinTomlins). See [what's different here](#whats-different-from-the-original).

**Split placement** (default) — subagent panes stack vertically below the orchestrator, each getting an equal share, as it delegates (`HERDR_SUBAGENT_DIRECTION=right` puts them in columns beside it instead):

![Demo: split placement — subagent panes appearing live beside the orchestrator](assets/demo.gif)

**Tab placement** (`HERDR_SUBAGENT_PLACEMENT=tab`) — each subagent gets its own labeled tab; the tab bar becomes your delegation timeline:

![Demo: tab placement — each subagent in its own labeled tab](assets/demo-tabs.gif)

*The demos were recorded with an earlier version; labels and closing behavior differ slightly now.*

[oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) (a.k.a. *oh-my-agent* / *omo*) turns [OpenCode](https://opencode.ai) into an orchestrated team: a coordinator agent (sisyphus, atlas, …) delegates work to specialist subagents (oracle, momus, explore, librarian, sisyphus-junior, …). Normally those delegations are invisible — you watch a single pane that just says "working", or you walk the session tree by hand (`Ctrl+X` + arrows) after the fact.

This plugin makes the whole team visible. The moment a delegation starts, the subagent's session appears in its own Herdr pane or tab, streaming live. When it finishes, the pane stays briefly so you can read the result, then closes (configurable). The session itself persists either way.

It works with any OpenCode subagent, not only oh-my-openagent's: every child session gets a pane.

> **What it is, precisely:** an OpenCode plugin, built around oh-my-openagent's delegation pattern, packaged and distributed as a Herdr plugin. The runtime logic loads inside OpenCode (that's where delegation events live); Herdr provides the panes, tabs, and agent sidebar it drives — and the `herdr plugin install` distribution channel.

## What's different from the original

- **OpenCode v2.4.4+ support** — migrated to the v2 plugin API (`{ id, setup }`, `PluginContext.event.subscribe`, `PluginContext.session.get`) and the v2 CLI (`opencode mini --session <child>`). Works with OpenCode's shared background server and resolves the orchestrator's Herdr pane by parent session id.
- **Vertical subagent stack by default** — subagents stack below the orchestrator (`HERDR_SUBAGENT_DIRECTION=down`, configurable `HERDR_SUBAGENT_RATIO`). Up to `HERDR_SUBAGENT_MAX_STACK` (default `2`) panes stack in the main tab; extra subagents share a "subagents" tab.
- **Stable pane geometry** — chain-splitting with ratio rebalancing keeps the main pane readable instead of shrinking it on every delegation. Dead panes are pruned and the pane cap is enforced per parent session.
- **Accurate per-subagent status in Herdr** — the plugin reports `working`, `blocked`, and `idle` states through `herdr pane report-agent` and disables Herdr's built-in TUI reporter in child panes, which otherwise reported the orchestrator's state on every subagent pane.
- **Clean child panes** — launches `opencode mini` in the child session's directory, hides OpenCode's stale session tab strip, and avoids the full TUI's empty "Subagents" composer panel filling short stacked panes.
- **Automatic cleanup** — `HERDR_SUBAGENT_LIFECYCLE` now defaults to `close_on_done`, closing panes/tabs shortly after a subagent finishes (longer after a failure). Set `keep` to leave them open for review. Panes orphaned by a server or Herdr restart are cleaned up by the next server, which only ever closes panes it can prove are its own.
- **Resumed and nested subagents** — a subagent that is resumed after its pane closed gets a new one, and subagents of subagents open beside the same orchestrator.
- **Settings files, role filters, and failure notifications** — see [Configuration](#configuration).
- **Deduplication and robustness** — prevents duplicate mirror panes across multiple OpenCode v2 plugin instances in the same server, and hardens Herdr CLI error handling and timeout behavior.
- **Updated documentation and lifecycle tests** — docs reflect the v2 command/env behavior; the test suite (`bun test`) runs against an in-memory Herdr and in CI.

## Why you'd want it

- **Live visibility** — every delegation pops its own pane the second it starts; the Herdr Agents sidebar tracks each one (working → done) without you polling.
- **Full scrollback, forever** — each pane attaches to the *real* child OpenCode session. Sessions persist on disk; scroll the entire transcript during or long after the run, or re-attach days later.
- **Zero interference** — pure observation. Delegation semantics, model routing, and safety behavior are untouched; nothing executes twice; a failed Herdr call can never break a delegation.
- **Panes or tabs, your call** — stack panes below the orchestrator (or beside it with `HERDR_SUBAGENT_DIRECTION=right`), or give each subagent its own tab, chosen by one setting.

## How it works

Every delegation creates a **real child OpenCode session** on the OpenCode server. This plugin (an OpenCode plugin) listens for those sessions being created and, for each one:

1. Creates a Herdr split below (or beside) your orchestrator, or a new tab (never stealing focus). The orchestrator keeps its share and subagent panes are balanced evenly in the remaining stack.
2. Runs `opencode mini --session <child-session-id>` in the child session's directory (OpenCode v2 CLI, connected to the shared background service) — the pane shows the *actual* subagent session, live.
3. Tracks the child session's execution events (`working`, `blocked`, `idle`) and reports its role/task label, status, and resume command to Herdr, so the Agents sidebar shows live status for every subagent and Herdr's session restore can revive the pane later. The child pane runs with Herdr's built-in OpenCode TUI reporter disabled (its pane/socket identity is withheld), because that reporter resolves a directly-attached child session to its orchestrator and would otherwise show the orchestrator's state on every subagent pane. `HERDR_ENV=1` is kept and OpenCode's own session tabs are forced off in child panes, so only the requested child session is shown. Child panes use OpenCode's compact `mini` view (with the pane's cwd set to the session directory), since the full TUI's composer/subagent panel otherwise fills short stacked panes and makes them look like the same empty "Subagents" menu.

```
┌─ orchestrator ──────────────────────────────────────┐
│ sisyphus: delegating                                │
│ ARCH-014 review to oracle + explore ...             │
├─ oracle ────────────────────────────────────────────┤
│ reviewing index.ts ...                              │
│ > read file                                         │
│ > the event handling is sound because ...           │
├─ explore ───────────────────────────────────────────┤
│ mapping repo layout ...                             │
└─────────────────────────────────────────────────────┘
```

## Requirements

| Requirement | Why |
|---|---|
| [Herdr](https://herdr.dev/docs/install/) ≥ 0.7.5 | The terminal multiplexer hosting the panes (last tested with 0.9.5) |
| [OpenCode](https://opencode.ai) ≥ 2.4.4 | v2 plugin API (`{ id, setup }`) and CLI `mini --session` |
| [oh-my-openagent](https://omo.dev/docs) ≥ 4.19 | Optional: a team of specialist subagents. OpenCode's own subagents work too |
| [Bun](https://bun.sh) | Runs the OpenCode plugin runtime |

No port configuration needed: OpenCode v2 uses its shared background service by default, so the new pane runs `opencode mini --session <child-id>` with the pane cwd set to the child session's directory. If the orchestrator runs against a custom server, set `OPENCODE_SERVER=<url>` to pass `--server <url>`. The plugin resolves the orchestrator's Herdr pane from the parent session id in `herdr pane list` (the v2 background server may not inherit `HERDR_PANE_ID`).

## Quick start

1. **Install** via the Herdr plugin system (review the preview, confirm):

   ```bash
   herdr plugin install smmadhu/herdr-oh-my-agent
   ```

2. **Register** the OpenCode plugin into your `opencode.json` (idempotent; a timestamped backup is taken first — `…unregister` reverses it):

   ```bash
   herdr plugin action invoke smmadhu.herdr-oh-my-agent.register
   ```

3. **Restart** the OpenCode server, since plugins load only at startup. This interrupts running sessions, so let them finish first:

   ```bash
   opencode service restart
   ```

   Then launch `opencode` inside a Herdr pane.

   Prefer tabs over splits? Put `{"placement": "tab"}` in `~/.config/herdr-subagent-panes/config.json`.

4. **Delegate.** Any prompt that makes the orchestrator delegate pops a live pane per subagent. Try:

   > Launch 4 general subagents in parallel, read-only. 1: map the folder structure. 2: list the 3 weakest spots in the error handling. 3: list what is untested. 4: compare the README with the code. Then combine their results.

   Two panes open below the orchestrator and two share a "subagents" tab. With oh-my-openagent, fan out several at once by prefixing a real task with omo's `ulw` keyword:

   > ulw Review this repository and identify gaps before the next release.

<details>
<summary>Manual install (without the Herdr plugin system)</summary>

```bash
git clone https://github.com/smmadhu/herdr-oh-my-agent
cd herdr-oh-my-agent
bun install --cwd packages/herdr-subagent-panes
bun scripts/register-opencode-plugin.mjs
```

Or add the absolute path of `packages/herdr-subagent-panes` to the `plugin` array of your `opencode.json` yourself, then restart the server.

</details>

<details>
<summary>Upgrading, or switching from the original project</summary>

Install and register as above, then restart the server. Registering replaces any other copy of this plugin in `opencode.json`, because two copies would open two panes per subagent.

Since 0.4.0, finished panes stay for 10 seconds (`closeDelay`) and extra subagents share a tab. For the 0.3.0 behavior, set `{"closeDelay": 0, "overflow": "tab"}`. Empty panes left behind by older versions are not cleaned up; close them yourself.

</details>

## Configuration

Settings come from, in increasing priority:

1. `~/.config/herdr-subagent-panes/config.json` — your defaults
2. `.herdr-subagent-panes.json` in the project (nearest one up to the repository root)
3. environment variables

Files are re-read for every new subagent, so changes apply without a restart. Environment variables belong to the OpenCode **server** process: v2 shares one background server between panes, so setting them on a later `opencode` launch has no effect until that server restarts. Prefer the file.

```json
{
  "closeDelay": 30,
  "exclude": ["explore"],
  "notifications": "all"
}
```

| File key | Variable | Default | Meaning |
|---|---|---|---|
| `enabled` | `HERDR_SUBAGENT_PANES` | `true` | `false` / `0` disables mirroring |
| `placement` | `HERDR_SUBAGENT_PLACEMENT` | `split` | `split` = panes stacked by the orchestrator; `tab` = new tab per subagent |
| `direction` | `HERDR_SUBAGENT_DIRECTION` | `down` | `down` = stacked below the main pane; `right` = columns beside it |
| `ratio` | `HERDR_SUBAGENT_RATIO` | `0.4` | Main pane's share of the first split (`0.1`–`0.9`); subagents share the rest evenly |
| `maxStack` | `HERDR_SUBAGENT_MAX_STACK` | `2` | Subagent panes in the main tab; more go to overflow |
| `overflow` | `HERDR_SUBAGENT_OVERFLOW` | `group` | `group` = extra subagents share a "subagents" tab; `tab` = one tab each |
| `overflowMaxStack` | `HERDR_SUBAGENT_OVERFLOW_MAX_STACK` | `4` | Panes per shared tab before another is opened |
| `lifecycle` | `HERDR_SUBAGENT_LIFECYCLE` | `close_on_done` | `close_on_done` closes finished panes; `keep` leaves them open |
| `closeDelay` | `HERDR_SUBAGENT_CLOSE_DELAY` | `10` | Seconds a finished pane stays open; `0` closes at once |
| `failedCloseDelay` | `HERDR_SUBAGENT_FAILED_CLOSE_DELAY` | `120` | The same for failed subagents |
| `maxPanes` | `HERDR_SUBAGENT_MAX_PANES` | `8` | Panes per orchestrator session, not counting ones about to close |
| `include` | `HERDR_SUBAGENT_INCLUDE` | all | Only mirror these roles (`*` wildcard; comma-separated in the variable) |
| `exclude` | `HERDR_SUBAGENT_EXCLUDE` | none | Never mirror these roles |
| `notifications` | `HERDR_SUBAGENT_NOTIFICATIONS` | `failed` | `off`, `failed`, or `all` (also when a subagent needs input). Requires `[ui.toast] delivery` in Herdr's config, which is off by default |

Environment only: `OPENCODE_SERVER` (passed as `--server <url>` in new panes) and `HERDR_BIN_PATH` (path to `herdr`).

A finished pane stays open while it is focused, and closes early if a new subagent needs its place in the stack.

Both placements are shown in the demos at the top of this page.

## Limitations

- **Panes are per-session, not per-agent.** Three oracle delegations = three panes, each with its own complete transcript. Busy orchestrations may need a higher `HERDR_SUBAGENT_MAX_PANES` cap or `HERDR_SUBAGENT_LIFECYCLE=keep` when you want to review panes after they finish.
- **Scrollback lives inside the pane.** Scroll there for the replayed transcript (`opencode mini` replays the newest 200 messages; open the session in `opencode` for all of it); Herdr's own `pane read` sees only the visible viewport of full-screen apps.
- **Trivial prompts don't delegate.** "What is today?" is answered inline by the orchestrator — no subagent, no pane. Correct behavior, not a failure.
- **Keep omo's tmux mirroring off** (`tmux.enabled: false`, the default). This plugin is its Herdr equivalent; running both fights over the same sessions.
- When no matching orchestrator Herdr pane can be resolved (or `herdr` is unavailable), the plugin skips mirroring and never affects delegation.

## Troubleshooting

The plugin logs every decision to `~/.local/share/herdr-subagent-panes/plugin.log` (rotated at 1 MB; task titles are not logged):

```bash
tail -f ~/.local/share/herdr-subagent-panes/plugin.log
```

| Symptom | Meaning / fix |
|---|---|
| No log file after starting opencode | Plugin not loaded — check the `plugin` array in `opencode.json`, restart opencode (plugins load at startup only) |
| `loaded but disabled: HERDR_SUBAGENT_PANES=0` | The plugin was disabled by configuration |
| `skip …: no Herdr pane found for parent session …` | The orchestrator's pane could not be resolved from `herdr pane list`; run OpenCode inside a Herdr pane and verify `herdr` is on PATH for the server process |
| `active: …` but no pane on delegation | Check the log for `herdr exit …` lines — they include herdr's stderr. Verify `herdr` is on PATH in the server process (or set `HERDR_BIN_PATH`), and that `no Herdr pane found for parent session …` is not reported |
| `skip …: role … filtered` or `skip …: max panes …` | Your `include`/`exclude` or `maxPanes` setting; see [Configuration](#configuration) |
| Settings have no effect | Environment variables only apply when the server starts; use the settings file. `config: ignoring …` log lines name bad keys or values |
| `Plugin must export a default definition with an id and an effect or setup function` | You are running an OpenCode version incompatible with this plugin version. OpenCode v2.4.4+ is required; update the plugin and restart opencode |
| `active: …` but no `child session …` line | Your prompt didn't cause a delegation — see the example prompts above |
| Pane appears then instantly closes | The attach raced session creation; the plugin waits for readiness, but if it recurs please open an issue |

## The ecosystem

- **Herdr** — mouse-first terminal multiplexer with native coding-agent awareness. [Docs](https://herdr.dev/docs/) · [GitHub](https://github.com/herdrdev/herdr) · [Agents guide](https://herdr.dev/docs/agents/) · [Plugin system](https://herdr.dev/docs/plugins/)
- **oh-my-openagent (oh-my-agent / omo)** — multi-agent orchestration for OpenCode: planning, delegation with evidence requirements, model routing per task category. [Docs](https://omo.dev/docs) · [GitHub](https://github.com/code-yeongyu/oh-my-openagent)
- **OpenCode** — the agent platform both build on; its v2 shared server, session APIs, and CLI `--session` flag make this plugin possible. [Site](https://opencode.ai)

## Roadmap

- **Sidebar tree view** — a Herdr-side companion rendering orchestrator → subagent nesting in the Agents sidebar via metadata tokens and `agent.view.set` projections.
- **Stream mode** — an alternative read-only plaintext transcript pane (line-oriented, so Herdr-native scrollback and `pane read` work on it).
- **Per-agent tab reuse** — optionally re-attach one long-lived tab per agent name instead of one tab per session.

## Repository layout

```
herdr-plugin.toml                    Herdr plugin manifest (build + register/unregister actions)
packages/herdr-subagent-panes/       The OpenCode plugin (Bun + TypeScript) and its tests
scripts/register-opencode-plugin.mjs Adds/removes the plugin in opencode.json safely
AGENTS.md                            Instructions for coding agents installing or operating this plugin
PLAN.md                              Design notes and roadmap detail
```

## Credits

- **Original project:** [Gavin Tomlins](https://github.com/GavinTomlins) — [GavinTomlins/herdr-oh-my-agent](https://github.com/GavinTomlins/herdr-oh-my-agent). All original design, plugin architecture, demos, and documentation credit belong to the original author.
- **OpenCode v2 version, maintained by [smmadhu](https://github.com/smmadhu):** [smmadhu/herdr-oh-my-agent](https://github.com/smmadhu/herdr-oh-my-agent).

## License

[MIT](LICENSE) © 2026 Gavin Tomlins (original work). Later modifications are released under the same MIT license; the original copyright and permission notice are preserved in [LICENSE](LICENSE).
