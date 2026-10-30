# Following a job and reading its result

```sh
queenctl jobs [--status <status>] [--limit <n>]  # recent jobs: find one you lost track of
queenctl wait <job-id> --quiet                   # portable waiter; see installed waiting instructions
queenctl status <job-id> [--quiet]                 # full state now, without waiting
queenctl summary <job-id>
queenctl acceptance <job-id>                     # machine check results
queenctl executions <job-id>                     # every pass of every worker
queenctl execution <job-id> <execution-id>       # one pass: prompt, result, paths
queenctl events <job-id> [--after <seq>]         # timeline
queenctl cancel <job-id> --reason <text>
```

## Reading cheaply

`wait --quiet` returns status, a summary of at most 600 characters, the
target, record and workspace paths, and the final execution's evidence paths. Start
there. A truncated summary is marked `result_truncated`; the complete report is
in the job record folder.

The job record folder (`job_dir`) holds Queen's files, which you can read selectively:

```
<job_dir>/snapshot/workflow.json                  frozen configuration
<job_dir>/snapshot/work-order.md
<job_dir>/executions/<execution-id>/prompt.md     what the worker was told
<job_dir>/executions/<execution-id>/result.md     its report
<job_dir>/executions/<execution-id>/handoff.md    what it passed on
<job_dir>/executions/<execution-id>/stderr.log    its CLI's error output
```

The workers' shared workspace (`workspace_path`, `<target>/.queen/jobs/<job-id>/`)
holds what they wrote for each other and for you: plans, findings, logs, and each
execution's evidence in `outputs/<execution-id>/`. It is hidden from git. To
build on an earlier run, submit with `--from <job-id>`: the new job's workers
read that folder as a read-only reference. It piles up in the target; remove
old ones with `queenctl jobs prune` (add `--dry-run` first to see the bytes it
would free; `--older-than <days>` or `--job <id>` to choose). It also drops the
job's stored transcripts; the result and handoffs stay. Run it only when the
user asks.

Read the final evaluator's report first. Open its checklist or probes only when
a specific claim looks wrong or a requirement has no evidence. `git diff --stat`
shows what changed without reading files whole.

## While a job runs

Follow **Installed waiting instructions** in the installed Queen `SKILL.md`.
Setup may have replaced the portable recipe with your harness's native
process-wait tools. Keep the existing waiter session when a tool yields; a
still-running response is not a reason to start another waiter. Use `status`
or `events` only when the user asks how it is going, or monitoring itself fails.

## Terminal states

| Status | Meaning | What to do |
|---|---|---|
| `succeeded` | The chain finished, the loop (if any) was accepted, and checks passed | Read the evaluator's evidence, then report |
| `stopped` | The before-run agent explicitly chose STOP; the workflow never started | Return its report from `result` / `before_run`; do not resume automatically |
| `failed` | A worker, the loop or a check stopped the job | Read `error`; see below |
| `canceled` | Someone canceled it | Partial edits may remain in the target |
| `interrupted` | The service restarted mid-job | A worker may have edited files. Inspect the target before resubmitting |

A job never restarts itself after `stopped`, `failed`, `canceled` or `interrupted`.
Resubmitting is a new job with a new submission ID, and the target may already
hold partial changes: say so in the new work order, or clean up first.

**Skipping the before-run agent on a resubmit.** Add `--skip-before-run` only
when all of these hold: it is the same task as an earlier job, that job's
before-run agent chose CONTINUE, and the work order has not changed in
substance (noting partial changes or a failure cause does not count). Copy any
part of its report the workers still need into the new work order; nothing
carries over automatically. Never skip on a new task, after a STOP, or when the
agent is `required` (the submit is rejected). A skipped job shows
`before_run.status: "skipped"` with `skipped_at_submission: true`.

## Common failures

| What you see | Cause | Next step |
|---|---|---|
| `Repair loop exhausted N total passes` | The Reviewer kept finding problems | Read the latest findings in `error`. Usually the work order is ambiguous or contradictory on that point: fix it and resubmit, or raise `max_passes` if progress was steady |
| `cannot run yet: choose a model` | The workflow is a draft | `queenctl workflow set <workflow> <worker> model=...` |
| Worker reported blocked | The worker decided it could not proceed | Its reason is the result. It is usually right: resolve the blocker |
| `exceeded the ... time limit` or `stopped as stalled` | The worker ran too long, or went silent for 10 minutes | Check `stderr.log`; split the task, or check the provider |
| `could not start` | The worker CLI is missing or not signed in | `queenctl adapters`; tell the user |
| `... reported an error: The '<model>' model is not supported` | The worker's model does not exist or the account cannot use it | Compare with `queenctl models`; ask the user which model to use, then `workflow set` |
| Rate limit, quota or provider errors | The model provider refused | Tell the user; choose another model or wait |
| `Repair sessions are unavailable` | A worker's session could not be resumed for a repair pass | Resubmit; the loop cannot continue without it |
| `Loop acceptance checks are unknown` | A loop check could not be evaluated | See `checks.md`; often a git check outside a repository |
| `Required acceptance checks failed` | Submission checks failed after the chain finished | `queenctl acceptance <job-id>` |

Before-run agents have one attempt, with no automatic rerun or decision reminder.
A failed execution cannot apply a staged CONTINUE. Their reports and paths appear
in `before_run` and execution history; STOP is distinct from an execution error.

The service already retries what is safe to retry: a chain worker whose process
crashed or stalled is rerun once in the same execution, and a worker that
finished without delivering its report is reminded once. `node.retried` and
`node.nudged` in `queenctl events` show when that happened. You do not need to
resubmit for those.

## When monitoring breaks

A lost connection says nothing about the job. If the waiter is still alive,
continue its native session. After the waiter has ended or monitoring has
failed, follow the installed recipe to resume waiting for the same job ID;
find a lost ID with `queenctl jobs`. Do not resubmit, cancel or restart the
service to recover. If the service itself is down, tell the user; a job that
was running will be marked `interrupted` when it comes back.

## Reporting to the user

Lead with the terminal status. A failed job is reported as failed first, with
the cause in plain words (`error` names it; "Codex reported an error: ..." is
the provider's own message) and the next step, even when the change is mostly
there. Then what changed, what was verified and by whom (the
Reviewer's probes, the machine checks, your own look at the diff), and anything
unresolved. Say plainly when you are relaying a worker's claim that you did not
check.
