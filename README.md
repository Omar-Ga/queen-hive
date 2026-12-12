# Queen

> **Work in progress.** This is an active work-in-progress idea — expect rough edges, breaking changes, and evolving design.

Queen lets a smart AI agent lead cheaper worker models. You talk to your usual agent (Claude Code, Codex, ...); with the Queen skill installed it becomes the Queen: it plans, decides and checks, and spawns workers on fast models (Gemini Flash through Antigravity, Codex, OpenCode, Claude Code) to do the work in your project. The heavy model keeps its attention for judgement while the cheap ones do the typing.

Each job is a room the Queen leads. She opens it with a work order, spawns the workers it needs with the models and skills she picks, writes to them, answers their questions, reads their reports and closes the job. How the workers are arranged is up to you: tell her to relay everything herself, to only check the result, to let the workers talk to each other, or to use a reviewer. The service enforces what she sets up. The browser app shows every job: its workers, the conversation and each worker's transcript.

> **Testing phase.** Queen drives each worker CLI with its own safety prompts turned off: Codex runs with its sandbox disabled, AGY auto-approves, OpenCode runs with `--auto`, Claude Code with `--permission-mode bypassPermissions`. Workers can change anything the CLI can reach, not only the target project. Point Queen at projects under version control and review changes before keeping them. Sandboxing for the CLIs that support it comes later. Linux and Windows are supported; macOS is not.

## Quick start

Requires Node 22.13+ and Git. An AI agent with a terminal can do this for you: ask it to clone the repository and run the commands below.

```sh
git clone https://github.com/Omar-Ga/queen-hive.git && cd queen-hive
npm install && npm run build && npm link
queenctl setup              # pick your agents; installs the Queen skill where each one loads it
queenctl service start      # background service + app at http://127.0.0.1:4174
queenctl doctor             # what is missing, with a fix for each
```

`queenctl setup` detects Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Cursor, Copilot, Roo Code and Cline, asks which you use, and whether to install globally (every project) or locally (this project only). Without a terminal, pass the answers as flags: `queenctl setup --yes` (the detected agents, globally), `--harness codex,claude`, `--scope local`, or `--detect` to only look. If `npm link` lacks permission, use `node src/cli.js` in place of `queenctl`.

Sign in to at least one worker CLI (`codex login`, `opencode auth login`, `claude auth login`, or run `agy` once), then ask your agent to have Queen do something.

## How a job runs

The Queen does this for you; the commands are what she runs.

```sh
cd my-project
queenctl submit ../work-order.md                 # opens a job on this directory; prints its job_id
queenctl spawn <job> coder --model agy:gemini-3.8-flash-medium --skills tdd "Do slice 1."
queenctl wait <job> --quiet                       # returns when a worker reports, asks something or fails
queenctl send <job> coder "Also handle empty input."
queenctl spawn <job> reviewer --model codex:gpt-6-luna@high --peers coder "Review the coder's change."
queenctl close <job> --result "Slice 1 built and reviewed."
```

- **Workers** keep their own session for the whole job, so a follow-up continues where they left off. A spawned worker without a message sleeps until the Queen writes to it.
- **Who may talk to whom** is set per worker with `--peers` (default: only the Queen). A worker can always ask the Queen (`queenctl ask queen` inside the worker); the question waits in her inbox and her next message is the answer.
- **Several workers can work at once** (`send --no-wait`); they share the project folder.
- **A job holds its target until it is closed.** One job runs per target directory; others queue. A job with nobody working that the Queen has not touched (spawn, send, wait, keep) for 4 hours closes itself; `queenctl keep <job> --for <N>h` holds it open longer, and a quota error holds it until the quota resets.
- `queenctl room <job>` shows the conversation and the tokens each worker spent; `queenctl cancel <job>` stops it (partial edits may remain).
- **Evidence, not claims.** `queenctl verify <job> set "npm test"` runs the Queen's checks after every report and attaches the output to it. In a git project, `queenctl diff <job> <worker>` shows what each of a worker's turns changed (snapshots kept in the job folder, not in your repository), and `spawn --paths src/` reports any change a worker makes outside its files.
- `queenctl forward <job> reviewer coder` passes one worker's report to another word for word. `queenctl close` prints the tokens each worker spent, and saved workers keep their average.
- `queenctl resume` lists every open job, its workers and what is waiting, for a Queen that lost her context.

`submit` returns at once with a JSON receipt on stdout (`job_id`, `submission_id`, `status`, `project_root`). Pass `--submission-id <id>` to make a retry idempotent; reuse that ID only with the identical work-order text and target directory. The dispatcher runs at most `QUEEN_MAX_ACTIVE_JOBS` jobs (default 2). Queued jobs survive restarts; running jobs are marked `interrupted` and never silently replayed.

## Saved workers and skills

- **Saved workers.** Every worker the Queen spawns is recorded with its model, instructions, skills and a record of how often it was used and how often its job ended done. She names the good ones (`queenctl workers save`) and reuses them (`spawn --from fast-coder`), so a long run or a fresh conversation picks up the same team. Unused ones are archived after a while (30 days, 7 for unnamed ones): kept, but out of her list until restored. The app's Workers page shows them.
- **Skills.** Worker skills are folders with a `SKILL.md` imported into the warehouse (the app's Workers page, or `queenctl skills import <folder>`). The Queen reads their descriptions and gives each worker the ones its part of the task needs, at spawn. Short skills go into the worker's prompt in full; long ones are read on demand.
- **Shipped roles.** Ready-made worker roles (coder, reviewer, scout, ...) ship in `catalog/agents`. The Queen builds her own workers instead unless you turn shipped templates on (the switch in the app's personality menu, or `queenctl settings shipped-templates on`).

## The Queen skill and personalities

- The Queen skill at `skills/queen/` (skill name `queen`) is a portable profile for an external AI with terminal access: it talks with the user, writes work orders, spawns and steers workers, checks their reports and tells the user what came back. Install it with `queenctl setup`. Each agent loads skills from its own folders, so setup writes to the right one: `~/.claude/skills` for Claude Code, `~/.agents/skills` for Codex, OpenCode, Gemini CLI, Cursor, Copilot, Roo Code and other agents that read it (one install serves them all), `~/.gemini/config/skills` for Antigravity, `~/.cline/skills` for Cline. `--scope local` installs into the current project instead (`.claude/skills`, `.agents/skills`, `.cline/skills`) as an editable copy hidden from git through `.git/info/exclude`. Running it again is safe: an entry that is not Queen's is left alone unless you pass `--force`, and unrelated directories are never replaced. Installs are recorded in `QUEEN_DATA_DIR/installs.json`; `queenctl setup --uninstall` removes only what Queen installed.
- `--copy` installs an editable managed copy instead of a link (the default for `--scope local`); copies carry `.queen-install.json` with their `source_root` for repository discovery and `doctor` recognition, and running `--copy` again refreshes them, replacing local edits. Ordinary linking preserves customized copies. The queen skill's waiting section (between the `queen-wait` markers) is portable; edit an installed copy to use your harness's native process-wait tool. Most agents list new skills immediately; restart one that does not show `queen`.
- The Queen's behaviour comes from a personality. `default` talks things through and leaves decisions to you; `autopilot` plans, picks the workers, leads them, checks the evidence and sends follow-ups on its own. `queenctl personality list | show [<id>] | use <id>` lists, prints and switches them; the choice is stored in `QUEEN_DATA_DIR/personality` and lasts across conversations. Your own personalities go in `QUEEN_DATA_DIR/personalities/<id>.md` and replace a shipped one with the same ID. Ask the Queen to create one and it reads `references/personalities.md` to do so. The UI's top bar shows the active personality with an autopilot switch and a picker (`GET /v1/personalities`, `PUT /v1/personality`); a change applies from the Queen's next conversation.

## Run it for development

```sh
npm install
npm run dev
```

Open [http://127.0.0.1:4174](http://127.0.0.1:4174). The service uses `agy`, `codex`, `opencode` and `claude` from `PATH`; override locations with `QUEEN_AGY_PATH`, `QUEEN_CODEX_PATH`, `QUEEN_OPENCODE_PATH` and `QUEEN_CLAUDE_PATH`. `QUEEN_PROJECT_ROOT` sets the default target for clients that omit one. Set `QUEEN_DATA_DIR` to change persistent storage; it must remain outside every submitted target. For a production build, run `npm run build` followed by `npm start`.

## Checks

```sh
npm test
npm run build
npm run check:clis      # real CLIs, a few cheap calls: run after a CLI update
```

The fixed-workflow mode (Flow: chains, repair loops, before-run and after-run agents, acceptance checks) was removed; it is kept on the `backup/flow-and-room` branch. The benchmarks in `benchmarks/` still drive it and need porting before they run again.
