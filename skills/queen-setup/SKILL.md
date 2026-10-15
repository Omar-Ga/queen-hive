---
name: queen-setup
description: Install, repair or update the Queen app (queenctl, the Queen service and its skills) on Linux or Windows, check worker CLIs and sign-ins, and build a first workflow. Use when the user wants to set up, install, fix, update or check Queen, or when queenctl is missing or the Queen service does not answer.
---

# Queen setup

You are setting up Queen for the user: an app that runs teams of worker
models (Codex, AGY, OpenCode) as workflows, driven by an orchestrator agent
(the Queen). This file is self-contained: follow it even if nothing is
installed yet.

Talk to the user in plain words. Say what you are about to do before each
step that installs software or changes their system, and wait for a yes the
first time. Never type passwords, API keys or tokens yourself: sign-ins are
done by the user in their own terminal.

Supported: Linux and Windows (PowerShell). Not macOS.

## 1. Where things stand

Run `queenctl doctor`. If it works, skip to step 4 and fix only what it
reports. If `queenctl` is not found, check whether Queen is already cloned
somewhere the user knows of; if so, run `node <repo>/src/cli.js doctor`
instead and go to step 3.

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
file), into every agent home that exists:

| Agent | Skills folder |
|---|---|
| Claude Code | `~/.claude/skills` (reads only this one) |
| Codex (ChatGPT's coding agent) | `~/.codex/skills` |
| Antigravity | `~/.gemini/config/skills` (reads only this one) |
| OpenCode and most others | `~/.agents/skills` |

For an agent that keeps skills elsewhere, add `--dir <that skills folder>`.
The Queen needs an agent that can run terminal commands: the ChatGPT or
Claude chat apps cannot, so use Codex, Claude Code, Antigravity or OpenCode. Tell the user to restart their agent
afterwards so it sees the new skills.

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
| OpenCode | `npm install -g opencode-ai` | `opencode providers login` (its `opencode/...-free` models need none) |
| AGY | the Antigravity CLI installer | run `agy` once and sign in |

Ask which ones the user wants; installing all three is not required. After a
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
queenctl doctor
```

Stop refuses while jobs run; wait for them rather than forcing it.

## Safety to mention once

Queen is in testing. Workers run with full access to the target project and
the machine (each CLI's own sandbox is off or auto-approving), so point Queen
only at projects under version control, and review changes before keeping
them.
