<div align="center">

# 👑 Queen

**Let a smart AI agent lead cheaper, faster worker models.**

![Status: Work in Progress](https://img.shields.io/badge/status-work_in_progress-yellow)
![Node: 22.13+](https://img.shields.io/badge/node-22.13%2B-brightgreen)
![Platform: Linux & Windows](https://img.shields.io/badge/platform-Linux%20%7C%20Windows-blue)

</div>

> [!NOTE]
> **Work in progress.** This is an active work-in-progress idea — expect rough edges, breaking changes, and evolving design.

> [!WARNING]
> **Unsandboxed worker execution.** Queen drives each worker CLI with its safety prompts disabled (`codex` without sandbox, `agy` auto-approving, `opencode --auto`, `claude --permission-mode bypassPermissions`). Workers can modify anything the CLI can reach, not just the target project. Always point Queen at projects under version control and review changes before keeping them. Sandboxing for supported CLIs is planned; macOS is not supported.

---

## Overview

You talk to your usual AI agent (Claude Code, Codex, etc.). With the **Queen** skill installed, that agent becomes the **Queen**: it plans, makes decisions, and checks results while spawning workers on fast, cheaper models (**Gemini Flash** via Antigravity, **Codex**, **OpenCode**, **Claude Code**) to do the hands-on work in your project. The heavy model keeps its attention for judgement while the fast models do the typing.

Each job is an open **room** led by the Queen. She opens it with a work order, spawns the workers it needs with specific models and skills, messages them, answers their questions, inspects their reports and diffs, and closes the job. You decide how the team is arranged—have her relay everything herself, only check the final result, let peers talk directly, or attach a reviewer. A browser UI at `http://127.0.0.1:4174` displays every job, its workers, the room conversation, and each worker's transcript.

```mermaid
flowchart LR
    User(["You"]) <-->|chat| Queen["Host Agent (Queen)"]
    Queen -->|queenctl CLI| Service["Queen Service & Web UI"]
    Service --> AGY["AGY Worker"]
    Service --> Codex["Codex Worker"]
    Service --> OpenCode["OpenCode Worker"]
    Service --> Claude["Claude Code Worker"]
```

---

## Quick Start

Requires **Node.js 22.13+** and **Git** (Linux or Windows). An AI agent with terminal access can set this up for you—ask it to clone the repo and run:

```sh
git clone https://github.com/Omar-Ga/queen-hive.git && cd queen-hive
npm install && npm run build && npm link
queenctl setup              # detect agents and install the Queen skill
queenctl service start      # start background service + UI at http://127.0.0.1:4174
queenctl doctor             # check dependencies and show fixes for anything missing
```

1. **Skill setup:** `queenctl setup` detects **Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Cursor, Copilot, Roo Code,** and **Cline**, and asks whether to install globally or locally. Non-interactive flags are also supported: `--yes`, `--harness codex,claude`, `--scope local`, or `--detect`.
   *(If `npm link` lacks permissions, run `node src/cli.js` instead of `queenctl`.)*
2. **Sign in to at least one worker CLI:** run `codex login`, `opencode auth login`, `claude auth login`, or launch `agy` once.
3. **Start delegating:** ask your host agent to use Queen on a task in your project.

---

## How a Job Runs

The Queen drives the room for you; these are the commands she runs under the hood:

```sh
cd my-project
queenctl submit ../work-order.md                 # open a job on this directory; prints job_id
queenctl spawn <job> coder --model agy:gemini-3.8-flash-medium --skills tdd "Do slice 1."
queenctl wait <job> --quiet                       # wait until a worker reports, asks, or fails
queenctl send <job> coder "Also handle empty input."
queenctl spawn <job> reviewer --model codex:gpt-6-luna@high --peers coder "Review the coder's change."
queenctl close <job> --result "Slice 1 built and reviewed."
```

- **Persistent sessions:** Workers keep their native session across the whole job, so follow-ups resume right where they left off. Spawning a worker without a message leaves it asleep until the Queen writes to it.
- **Peer routing & questions:** `--peers` controls who can talk to whom (default: only the Queen). Any worker can run `queenctl ask queen "<question>"`; it pauses in her inbox until her next `send` answers it.
- **Parallel workers:** Start multiple workers in the same project directory using `send --no-wait`.
- **Evidence, not claims:**
  - `queenctl verify <job> set "npm test"` runs verification commands after every report and attaches the output.
  - `queenctl diff <job> <worker>` inspects per-turn git patches stored in the job folder (nothing is written into your project's git repo).
  - `spawn --paths src/` flags any edits a worker makes outside its allowed paths.
- **Concurrency & recovery:** Only one active job runs per target directory (others queue; max active controlled by `QUEEN_MAX_ACTIVE_JOBS`, default `2`). Pass `--submission-id <id>` to `submit` for idempotent retries. Queued jobs survive service restarts; interrupted running jobs are marked `interrupted` and never silently replayed.
- **Auto-hold & timeouts:** Idle rooms untouched by the Queen for 4 hours close automatically; extend with `queenctl keep <job> --for <N>h`. Quota errors automatically hold the room until reset.

<details>
<summary><strong>Key <code>queenctl</code> Commands</strong></summary>

| Command | Purpose |
| :--- | :--- |
| `queenctl submit <work-order.md>` | Open a new job in the current directory (returns JSON receipt) |
| `queenctl spawn <job> <id> ...` | Add a worker (`--model`, `--from`, `--skills`, `--peers`, `--paths`) |
| `queenctl send <job> <worker> "<msg>"` | Message/resume a worker (add `--no-wait` for parallel runs) |
| `queenctl wait <job> [--quiet \| --brief]` | Wait for worker reports, questions, or errors |
| `queenctl forward <job> <from> <to>` | Forward one worker's latest report verbatim to another |
| `queenctl verify <job> set "<cmd>"...` | Configure shell checks run automatically after each report |
| `queenctl diff <job> [<worker>]` | View per-turn git diffs recorded for the job |
| `queenctl room <job>` | Inspect room conversation and per-worker token spend |
| `queenctl resume` | List open jobs, workers, and unread inbox items after context loss |
| `queenctl close <job> [--result ...]` | Close the job and print final token spend summary |
| `queenctl cancel <job>` | Cancel queued work or terminate running worker process trees |

</details>

---

## Workers, Skills & Personalities

- **Saved Workers:** Every spawned worker is tracked with its model, instructions, skills, and success/token history. Name proven setups with `queenctl workers save` and reuse them via `spawn --from <name>`. Unused workers are automatically archived after 30 days (7 days if unnamed) and can be restored from the **Workers** UI tab.
- **Skills Warehouse:** Import skill folders containing a `SKILL.md` via the **Workers** UI tab or `queenctl skills import <folder>`. The Queen assigns relevant skills at spawn—short skills are inlined into the prompt, while long ones are read on demand.
- **Shipped Roles:** Built-in role templates (`coder`, `reviewer`, `scout`, `auditor`, `spec-owner`, etc.) live in `catalog/agents/`. The Queen builds custom workers by default unless shipped templates are enabled in the UI personality menu or via `queenctl settings shipped-templates on`.
- **Personalities:** Control how autonomous the Queen is:
  - `default` — discusses plans and leaves key decisions to you.
  - `autopilot` — plans, spawns, verifies evidence, and sends follow-ups autonomously.
  - Manage via `queenctl personality list | show [<id>] | use <id>` or the UI top bar. Custom personalities live in `QUEEN_DATA_DIR/personalities/<id>.md`.

<details>
<summary><strong>Skill Installation Paths & Options</strong></summary>

`queenctl setup` writes the `queen` skill (`skills/queen/`) to the directory each agent reads:

| Agent(s) | Global Path |
| :--- | :--- |
| Claude Code | `~/.claude/skills` |
| Codex, OpenCode, Gemini CLI, Cursor, Copilot, Roo Code | `~/.agents/skills` |
| Antigravity | `~/.gemini/config/skills` |
| Cline | `~/.cline/skills` |

- `--scope local`: installs editable copies into the current project (`.claude/skills`, `.agents/skills`, `.cline/skills`) and hides them from git via `.git/info/exclude`.
- `--copy`: installs an editable managed copy (tracks `source_root` in `.queen-install.json`) instead of a symlink; re-running `--copy` refreshes it. You can customize the `queen-wait` block to use a harness's native process-wait tool.
- `--force`: overwrites an existing non-Queen entry; unrelated directories are never touched.
- `--uninstall`: cleanly removes only what Queen installed (tracked in `QUEEN_DATA_DIR/installs.json`).

</details>

---

## Development & Checks

Run the API service and Vite UI together in development mode:

```sh
npm install
npm run dev       # http://127.0.0.1:4174
```

For production, build the UI first and start the server:

```sh
npm run build
npm start
```

### Tests & Verification

```sh
npm test              # fast unit/integration suite with fake CLIs (no model quota)
npm run build         # build the Vite UI into dist/
npm run check:clis    # real-CLI contract check (costs a few cheap calls; run after CLI updates)
```

<details>
<summary><strong>Environment Variables</strong></summary>

| Variable | Default / Purpose |
| :--- | :--- |
| `QUEEN_PORT` | HTTP port (`4174`) |
| `QUEEN_DATA_DIR` | Persistent state dir (`~/.local/state/queen-worker`, `%LOCALAPPDATA%\queen-worker` on Windows). Must be outside every submitted project. |
| `QUEEN_PROJECT_ROOT` | Default target directory for clients that omit one |
| `QUEEN_MAX_ACTIVE_JOBS` | Max concurrent active jobs (`2`, range `0–16`) |
| `QUEEN_AGY_PATH` / `QUEEN_CODEX_PATH` / `QUEEN_OPENCODE_PATH` / `QUEEN_CLAUDE_PATH` | Override worker CLI executable paths |

</details>

> [!NOTE]
> The legacy fixed-workflow mode (Flow: chains, repair loops, before/after-run agents, acceptance checks) has been removed. The harnesses under `benchmarks/` still target Flow mode and need to be ported to rooms before running again.
