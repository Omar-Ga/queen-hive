# Queen–Worker Workflow

This app runs saved worker workflows against a per-submission target directory, including ordinary non-Git directories. `queenctl submit` uses the shell's current working directory as the target; the work-order file can live elsewhere. Configure AGY, Codex, OpenCode, and Claude Code workers in a linear sequence, with an optional repair loop. The UI and loopback API run together; jobs and configuration live outside the target at `~/.local/state/queen-worker` by default.

> **Testing phase.** Queen drives each worker CLI with its own safety prompts turned off: Codex runs with its sandbox disabled, AGY auto-approves, OpenCode runs with `--auto`, Claude Code with `--permission-mode bypassPermissions`. Workers can change anything the CLI can reach, not only the target project. Point Queen at projects under version control and review changes before keeping them. Sandboxing for the CLIs that support it comes later. Linux and Windows are supported; macOS is not.

## Quick start

The easiest way: ask your AI agent (Claude Code, Codex, or any agent with a terminal) to *"set up Queen by following https://github.com/Omar-Ga/queen-hive/blob/main/skills/queen-setup/SKILL.md"*. It installs everything, checks your worker CLIs and builds a first workflow with you.

By hand (Node 22.13+ and Git):

```sh
git clone https://github.com/Omar-Ga/queen-hive.git && cd queen-hive
npm install && npm run build && npm link
queenctl install-skill      # Queen skills for Claude Code, Codex, Antigravity, OpenCode
queenctl service start      # background service + canvas at http://127.0.0.1:4174
queenctl doctor             # what is missing, with a fix for each
```

Sign in to at least one worker CLI (`codex login`, `opencode auth login`, `claude auth login`, or run `agy` once), then ask your agent to delegate work to Queen, or open the canvas and pick **New workflow** to start from a template.

## Run it for development

```sh
npm install
npm run dev
```

Open [http://127.0.0.1:4174](http://127.0.0.1:4174). The service uses `agy`, `codex`, `opencode`, and `claude` from `PATH`; override locations with `QUEEN_AGY_PATH`, `QUEEN_CODEX_PATH`, `QUEEN_OPENCODE_PATH`, and `QUEEN_CLAUDE_PATH`. `QUEEN_PROJECT_ROOT` sets the default target for clients that omit one (including the UI). Set `QUEEN_DATA_DIR` to change persistent storage; it must remain outside every submitted target.

Install the small CLI once with `npm link` from this repository. Then submit and follow separately:

```sh
queenctl submit ./work-order.md
queenctl wait <job-id>
```

Run `queenctl submit` from the intended project directory. It resolves and sends that directory as `project_root`, which is shown in the acceptance receipt and job detail. Keep the work-order file outside the target project when the Queen's planning rules require it.

`submit` returns immediately after acceptance with one machine-readable JSON receipt on stdout (`job_id`, `submission_id`, `status`, `project_root`); human hints go to stderr. It does not wait for workers. `wait` polls and writes the terminal JSON object (`job_id`, `submission_id`, `status`, `work_order`, `result`, `error`). Terminal statuses are `succeeded`, `failed`, `canceled`, and `interrupted`; cancel/interrupt reasons state that partial file changes may remain. `cancel <job-id> [--reason <text>]` stops queued work or terminates the active worker process tree without starting later nodes. The dispatcher runs at most `QUEEN_MAX_ACTIVE_JOBS` jobs (default 2) with one active job per target directory, admitting queued jobs in submission order; queue position and wait reasons are visible in job detail, summaries, and `/v1/gui/context`. Queued jobs survive restarts; running jobs are marked `interrupted` and never silently replayed. Pass `--submission-id <id>` to make a retry idempotent; reuse that ID only with the identical work-order text and target directory. The CLI reads the same local service token as the UI from the state directory; `QUEEN_TOKEN` can override it.

## Queen skill vs worker skills

- The Queen skill at `skills/queen/` (skill name `queen`) is a portable profile for an external AI with terminal access: it talks with the user, builds and edits workflows, writes work orders, runs jobs and reports results. Install it with `queenctl install-skill`: it links the skill as `queen` into the skills folder of every agent home it finds (`~/.claude/skills`, `~/.codex/skills`, `~/.agents/skills` which OpenCode and most other agents read, and Antigravity's `~/.gemini/config/skills`; Claude Code and Antigravity read only their own folder), or into each `--dir <skills folder>` you give. Running it again is safe; an unrelated link is left alone unless you pass `--force`, and unrelated directories are never replaced.
- Setup uses `queenctl install-skill --dir <this harness's dedicated skills folder> --copy` to create editable copies, then the setup agent rewrites its installed Queen waiting instructions using its actual native process-wait tools. Harnesses without a suitable tool retain the quiet CLI fallback. Copies carry `.queen-install.json` with their `source_root` for repository discovery and `doctor` recognition. Running `--copy` again refreshes managed copies, replacing local edits before setup reapplies customization. Ordinary installation preserves customized copies, and setup leaves other harnesses' copies untouched. Restart the agent to load the edited instructions.
- The Queen's behaviour comes from a personality. `default` talks things through and leaves decisions to you; `autopilot` plans, picks or builds a workflow, runs it, verifies and reruns on its own. `queenctl personality list | show [<id>] | use <id>` lists, prints and switches them; the choice is stored in `QUEEN_DATA_DIR/personality` and lasts across conversations. Your own personalities go in `QUEEN_DATA_DIR/personalities/<id>.md` and replace a shipped one with the same ID. Ask the Queen to create one and it reads `references/personalities.md` to do so. The UI's top bar shows the active personality with an autopilot switch and a picker (`GET /v1/personalities`, `PUT /v1/personality`); a change applies from the Queen's next conversation.
- Worker skills are separate: user-supplied folders imported through the UI into the warehouse at `QUEEN_DATA_DIR/warehouse/skills/`, assigned per worker, snapshotted per job, and read on demand by workers. See the canvas skill import and assignment controls.

For a production build, run `npm run build` followed by `npm start`; the same service then serves the built UI and API.

## Optional before-run agent

Each workflow can have one before-run agent, configured in the **Before-run**
tab or through the CLI. It receives the unchanged work order first and has a
frozen workflow configuration file available for context. Its purpose and
behavior come entirely from your instructions and assigned skills.

```sh
queenctl workflow add "My workflow" --before-run --id gate \
  --model codex:gpt-6-luna@medium --instructions-file ./before-run.md
queenctl workflow set "My workflow" gate skills=skill-a,skill-b
queenctl workflow preview "My workflow" gate
queenctl workflow remove "My workflow" gate
```

The agent explicitly submits one decision with a report:

```sh
queenctl before-run continue "<report>"
queenctl before-run continue -f <report-file>
queenctl before-run stop "<report>"
queenctl before-run stop -f <report-file>
```

Both commands use the injected job, worker and execution IDs and support the
usual scope flags and idempotent submission IDs. Reports must contain 1–20,000
characters. A receipt records a pending decision; only successful execution
applies it. Final assistant text and JSON cannot make or override the decision.

CONTINUE delivers the handoff to the first workflow worker, then the existing
workflow runs normally. STOP returns the report with job status `stopped` and
starts no workflow workers. `wait` and `status` return the report; only
`succeeded` exits zero. A missing decision or execution failure fails the job.
Before-run executions have no automatic rerun or decision reminder.

The agent runs once per job, never again inside a repair loop. To start a job
without it, for example when resubmitting the same task after a failure:

```sh
queenctl submit work-order.md --skip-before-run
```

Nothing from the earlier job's report carries over; put what the workers need
in the work order. To forbid skipping, tick **Required — can't be skipped** in
the Before-run tab, or run
`queenctl workflow set "My workflow" gate required=on`. A skip request on such
a workflow is rejected.

Queen injects only the position, command contract and execution context. It
supplies no checking criteria, task, file-editing policy, or default report
instructions. Workflows without this agent run as before.

## Repair loops and shared context

Connect a later worker back to an earlier worker in the forward chain. The curved connector's **+** opens acceptance criteria, total-pass limit (default **3**, including the first pass), and optional machine checks. One loop is supported. Workers before the loop run once; workers inside it repeat using their own native sessions; workers after it start only after acceptance. Missing sessions, unavailable verification, and exhausted passes stop visibly with retained findings.

The loop's source worker evaluates the criteria and explicitly requests `repeat` with repair feedback or `complete` with evidence. Structured results may include `loop: {decision: "repeat", feedback: "..."}` or `loop: {decision: "complete", evidence: "..."}`. In an evaluator execution, `queenctl handoff "<findings>"` requests repair; `queenctl loop complete "<evidence>"` requests acceptance. These commands use the injected job, worker, and execution IDs. Decisions take effect only after successful worker execution. Failed loop checks become repair feedback; unknown checks stop. Configured final job checks must pass before the job succeeds.

Workers receive the enabled immediate predecessor and explicitly selected **additional context sources**. For example, select the planner for a reviewer that must compare its specifications with the coder's result. Each invocation pins the exact source executions, avoiding stale outputs from previous passes.

Every job has a durable shared workspace under `QUEEN_DATA_DIR/jobs/<job-id>`:

```text
snapshot/work-order.md
snapshot/workflow.json
snapshot/workers/...
snapshot/skills/...
executions/<execution-id>/prompt.md
executions/<execution-id>/context.json
executions/<execution-id>/output/
executions/<execution-id>/result.md
executions/<execution-id>/handoff.md
```

Workers learn its location through `QUEEN_JOB_DIR` and receive their own `QUEEN_OUTPUT_DIR`. Backend-published handoffs provide context; supporting evidence belongs in the execution's output directory. Short handoffs are inline; long ones include an excerpt and explicit full-file instructions. File existence never schedules work. Directory ownership is prompt-level under the unrestricted worker sandbox.

## Worker completion

Workers submit a report through the CLI; their final chat message can be ordinary prose:

```sh
queenctl handoff "Changed files, verification, and guidance for the next worker"
queenctl complete "Final summary; evidence at the execution output path"
queenctl complete -f "$QUEEN_OUTPUT_DIR/report.md"
queenctl complete --blocked "Why the work cannot continue"
# Loop evaluator: choose one decision.
queenctl handoff "Observed defect, expected behavior, and reproduction"
queenctl loop complete -f "$QUEEN_OUTPUT_DIR/review.md"
```

The CLI builds the structured payload using the injected job, node, and execution IDs. Reports are limited to 20,000 characters; keep larger evidence in the execution output directory and reference its paths. A handoff completes an ordinary worker and forwards its report; an evaluator handoff requests repair. Loop completion also supplies the handoff for any following worker. Generic completion cannot bypass an evaluator's decision.

Accepted controls are staged until the native worker process succeeds. Provider errors, cancellation, timeout, blocked results, missing required sessions, and conflicting decisions still prevent advancement. Identical control retries are idempotent; stale execution controls are rejected. CLI reports are authoritative, so no second JSON response is needed. Legacy structured worker results remain supported when no CLI report was submitted; after-run workers retain their structured-result contract.

## Queen workflow controls

```sh
queenctl workflows
queenctl workflow show <id-or-name> [--brief]
queenctl workflow create <workflow.json>
queenctl workflow update <id-or-name> <update.json>
queenctl workflow validate <workflow.json>
queenctl workflow preview <id-or-name> <worker>
queenctl workflow rename|default|delete <id-or-name>
queenctl adapters
queenctl models --adapter agy
queenctl skills
queenctl jobs
queenctl executions <job-id>
queenctl execution <job-id> <execution-id>
```

Creation JSON is a workflow object. Update JSON contains `workflow` and `expected_version` from the inspected workflow. Conflicts return HTTP 409; reread and reconcile instead of overwriting another edit. Jobs keep their submitted configuration even when the workflow changes.

## Ready-made agents and workflows

The service ships a catalog of template agents (Coder, Reviewer, Scout, Bug reproducer, Test writer, Auditor, Reporter, Memory keeper) and workflow templates built from them (`code-review`, `scout-code-review`, `bug-fix`, `test-first`, `investigate`, `audit`).

```sh
queenctl templates
queenctl agents
queenctl workflow create --from code-review --model agy:gemini-3.8-flash-medium --model reviewer=agy:gemini-3.8-flash-high
queenctl workflow add "Code + review" reporter --model agy:gemini-3.8-flash-low
queenctl workflow set "Code + review" coder model=codex:gpt-6-luna@high
queenctl workflow show "Code + review" --brief
```

Templates carry no model. A workflow with a worker that has no model is saved as a draft and cannot be submitted until one is chosen. Using a template copies it into an ordinary workflow you own. Templates carry no project-specific checks; name the commands that must pass in the work order's `Verification` section.

CLI reads and idempotent submissions/control commands retry transient network failures with bounded requests. Receipt validation prevents ambiguous responses from being reported as acceptance. Monitoring exhaustion reports the same job ID and uncertainty; it does not stop the service or submit another job. Resume monitoring with `queenctl wait <job-id>`.

Use `queenctl wait <job-id> --quiet` to suppress progress messages while waiting and receive a compact terminal JSON receipt: status, a summary limited to 2,000 characters, app/shared workspace paths, and final execution evidence paths. Full reports remain in the job folder. Monitoring errors remain visible and failed jobs exit nonzero. Ordinary `wait` and `status` retain full JSON details; use `execution` for exact prompts and pass reports. The service stores the result; the Queen reads it through these commands.

## Checks

```sh
npm test
npm run build
```

`npm run benchmark:skills` is an optional assigned-skill gate using real AGY and Codex trials. It writes a fresh `/tmp/queen-slice5-*` report, consumes quota, and takes several minutes. Do not run it by default. Benchmark monitoring retains uncertain live jobs and their service references rather than killing work because a poll failed.
