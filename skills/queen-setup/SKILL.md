---
name: queen-setup
description: Install, repair or update the Queen app (queenctl, the Queen service and its skills) on Linux or Windows, check worker CLIs and sign-ins, and build a first workflow. Use when the user wants to set up, install, fix, update or check Queen, or when queenctl is missing or the Queen service does not answer.
---

# Queen setup

You are setting up Queen for the user: an app that runs teams of worker
models (Codex, AGY, OpenCode, Claude Code) as workflows, driven by an orchestrator agent
(the Queen). This file is self-contained: follow it even if nothing is
installed yet.

Talk to the user in plain words. Say what you are about to do before each
step that installs software or changes their system, and wait for a yes the
first time. Never type passwords, API keys or tokens yourself: sign-ins are
done by the user in their own terminal.

Supported: Linux and Windows (PowerShell). Not macOS.

## 1. Where things stand

Run `queenctl doctor`. If Queen is installed, go to step 3, keeping existing
configuration and fixing only what doctor reports. If `queenctl` is not found,
read `.queen-install.json` beside this installed skill when present:
`source_root` records the repository. Otherwise check whether Queen is already
cloned somewhere the user knows of (a linked skill resolves inside
`<repo>/skills/queen-setup`). Confirm `<repo>/src/cli.js` exists, then use
`node <repo>/src/cli.js doctor` and go to step 3. If the source moved, locate
it rather than guessing. Use the node invocation for subsequent commands too.

Needed for installing:

| Tool | Check | If missing |
|---|---|---|
| Node.js 22.13 or newer | `node --version` | Install from https://nodejs.org (LTS) |
| Git | `git --version` | Linux: the distribution's package manager. Windows: https://git-scm.com or `winget install Git.Git` |

On Windows, open a new terminal after installing either, so PATH updates.

## 2. Install

Ask where to put it; suggest `~/queen-hive` (Windows: `$HOME\queen-hive`).

```
git clone https://github.com/Omar-Ga/queen-hive.git <folder>
cd <folder>
npm install
npm run build
npm link
```

- If the clone asks for credentials or fails with "not found", the repository
  is private: the user needs access from its owner, and to be signed in to
  GitHub (for example `gh auth login`). Do not try other URLs.
- `npm link` puts `queenctl` on PATH. If it fails for lack of permissions,
  do not use sudo on the user's behalf: tell them, or use
  `node <folder>/src/cli.js` in place of `queenctl` from here on.

## 3. Skills

```
queenctl install-skill
```

This links two skills, `queen` (the orchestrator) and `queen-setup` (this
file), into the skills folder of every agent it finds.
For an agent that keeps skills elsewhere, add `--dir <that skills folder>`.
Queen needs an agent that can run terminal commands.

### Customize this harness's waiting instructions

Do this during setup, repair and updates, even if doctor already passes:

1. Identify your current harness from your session context and inspect the
   actual tools available to you, including their parameters and permitted
   wait windows. Do not infer capabilities merely from a model or harness
   name, or from the worker CLIs installed on the machine.
2. Establish the dedicated skills folder that this harness actually loads.
   Use the current skill's location and the harness's configuration or
   documentation. A shared folder such as `~/.agents/skills` must not receive
   harness-specific edits. If you cannot establish a dedicated folder,
   leave the portable instructions intact and explain that customization
   was skipped. Do not change global harness settings.
3. Run `queenctl install-skill --dir "<dedicated skills folder>" --copy`.
   This creates editable copies of both skills, converting Queen-owned
   links and refreshing Queen-managed copies. It replaces previous local
   edits. Read the receipt: proceed only if both copies installed/refreshed
   successfully. Never use `--force` or remove an unrelated directory to
   bypass a conflict. Do not edit through a symlink or junction into the
   checkout; inspect the installed path before editing.
4. Edit **the installed** `queen/SKILL.md`, replacing the text between
   `<!-- queen-wait:start -->` and `<!-- queen-wait:end -->` with a concrete
   waiting recipe for the tools exposed in your session. Keep the markers.
   Write the actual tool names, parameters, session-handle handling and
   longest wait windows permitted by those tools and your session's rules.
   Preserve the rest of the skill, its references and its installation marker.
   The agent performs this edit; the CLI only installs fresh copies.

A suitable native tool must wait on the relevant terminal process or a real
job completion signal. A tool that waits only for native subagents cannot
wait for a Queen job. Do not create a subagent just to wait, invent tool
support, or maintain a list of recipes for other harnesses.

For a native process waiter, start `queenctl wait <job-id> --quiet` **once**
with your terminal tool and retain its returned session handle. Then use
the native continuation/wait tool on that same session, requesting the
longest permitted window each time it yields. Codex's terminal session wait,
when available, works this way: Queen's command bridges the Queen job ID to
a process; the native tool waits on the process handle, not the Queen job ID.
Do not start another waiter while the existing one is still running.

If no suitable native waiting tool is exposed, keep the portable block.
Whichever recipe you write must retain the original job ID, stay silent,
recognize `succeeded`, `stopped`, `failed`, `canceled` and `interrupted` as
terminal (only `succeeded` exits zero), and preserve monitoring recovery:
continue a live waiter, and launch a replacement only after it ended or
monitoring failed. Never resubmit, cancel or restart the service to recover.

Read the edited file back. Review it against native waiting, unavailable
native tools, and monitoring failure; ensure it preserves session ownership
and all terminal states. This is an instruction review, not a real worker
job or a model-quota test. Tell the user to restart their agent afterwards
so it loads the refreshed instructions. Future sessions use the saved recipe;
re-customize during setup or updates if the harness's tools change.

## 4. The service

```
queenctl service start
```

It runs in the background, logs to `service.log` in the data folder, and
serves the canvas at http://127.0.0.1:4174. `queenctl service status` shows
it; `queenctl service stop` stops it (it refuses while jobs are running).
After a reboot, start it again.

## 5. Worker CLIs

Run `queenctl doctor` and read the `cli:*` checks. At least one must be
installed and signed in:

| CLI | Install | Sign in (the user does this) |
|---|---|---|
| Codex | `npm install -g @openai/codex` | `codex login` |
| OpenCode | `npm install -g opencode-ai` | `opencode auth login` (its `opencode/...-free` models need none) |
| AGY | the Antigravity CLI installer | run `agy` once and sign in |
| Claude Code | `npm install -g @anthropic-ai/claude-code` | `claude auth login` |

Ask which ones the user wants; installing all of them is not required. After a
sign-in, `queenctl models --refresh` should list models for that CLI. Run
`queenctl doctor` again until `ok` is true.

## 6. A first workflow

Ask which CLI and models the user wants for the coder and the reviewer
(suggest a stronger thinking level for the reviewer). Then:

```
queenctl workflow create --from code-review --name "Code and review" --model coder=<adapter>:<model> --model reviewer=<adapter>:<model>
queenctl workflow default "Code and review"
```

`queenctl models` lists valid model IDs. The canvas does the same from New
workflow. Then hand over: from here the `queen` skill takes the user's
requests. Mention that the Queen's personality can be switched (for example
to autopilot) from the canvas's top bar or by asking.

## Updating

```
cd <folder>
git pull
npm install
npm run build
queenctl service stop
queenctl service start
```

Stop refuses while jobs run; wait for them rather than forcing it.
After pulling, read the fresh `skills/queen-setup/SKILL.md` from the checkout
and follow its Skills step again: refresh the current harness's copies and
reapply native waiting customization using the tools now available. Default
linked installations update with the checkout; other harnesses' customized
copies stay untouched until setup runs in those harnesses. Run
`queenctl doctor` afterwards. Refresh replaces local skill edits before
customization is reapplied.

## Safety to mention once

Queen is in testing. Workers run with full access to the target project and
the machine (each CLI's own sandbox is off or auto-approving), so point Queen
only at projects under version control, and review changes before keeping
them.
