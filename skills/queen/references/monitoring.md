# Reading results, failures and lost monitoring

```sh
queenctl resume                                  # after losing your context: every open job, its workers, unread items
queenctl jobs [--status <status>] [--limit <n>]  # recent jobs: find one you lost track of
queenctl wait <job-id> --quiet                   # what is waiting for you; after close, the finished job
queenctl status <job-id> [--quiet]               # the job now, without waiting
queenctl room <job-id>                           # the conversation and tokens per worker
queenctl summary <job-id>                        # workers, timing, outcome
queenctl executions <job-id>                     # every turn of every worker
queenctl execution <job-id> <execution-id>       # one turn: its exact prompt and result
queenctl events <job-id> [--after <seq>]         # timeline
queenctl cancel <job-id> --reason <text>
```

## Reading cheaply

A worker's report arrives through `wait` (or `send`). It is a claim: check the
parts that matter against the evidence it names (a test run, a file, a diff),
not by redoing the work. `queenctl diff <job> <worker> --stat` shows what a
worker changed without reading files whole, and a job's `verify` commands
attach real test output to every report (`room.md`).

Queen's record of a job (`job_dir` in `status`) holds:

```
<job_dir>/snapshot/work-order.md
<job_dir>/snapshot/skills/<skill-id>/             the skills as the workers got them
<job_dir>/executions/<execution-id>/prompt.md     what the worker was told on that turn
<job_dir>/executions/<execution-id>/stderr.log    its CLI's error output
```

## Terminal states

| Status | Meaning | What to do |
|---|---|---|
| `succeeded` | You closed the job as done (or it closed itself with the last report after 30 idle minutes) | Report the result |
| `failed` | You closed it with `--blocked`, a worker ran `complete --blocked`, or nobody reported before the room was abandoned | Read `error`, and each worker's own error in `node_runs` |
| `canceled` | Someone canceled it | Partial edits may remain in the target |
| `interrupted` | The service restarted mid-job | A worker may have edited files. Inspect the target before opening a new job |

A job never restarts itself. A new job is a new submission, and the target may
already hold partial changes: say so in the new work order, or clean up first.

## When a worker fails

A failed turn arrives in `wait` as an `errors` entry; the job stays open and
the worker keeps its session, so you can `send` it again or spawn another.

| What you see | Cause | Next step |
|---|---|---|
| `exceeded the ... time limit` or `stopped as stalled` | The worker ran too long, or went silent for 10 minutes | Check `stderr.log`; give it a smaller step, or check the provider |
| `could not start` | The worker CLI is missing or not signed in | `queenctl adapters`; tell the user |
| `... reported an error: The '<model>' model is not supported` | The model does not exist or the account cannot use it | Compare with `queenctl models`; ask the user which model to use |
| `error.category: quota_exhausted` | The model's quota ran out; `resets_at` says when it comes back, and the job is kept open until then | Ask the user (or follow your personality): wait for the reset, or spawn the work on another model |
| Rate limit or provider errors | The model provider refused | Tell the user; choose another model or wait |
| `ended its turn without a final message` | The worker produced no report | `send` it a short "report what you did" message |
| `cannot be asked` / `busy` | You wrote to a worker that is working or waiting on someone | `wait` for its report first |

## When monitoring breaks

If you lost your context (a new conversation, a compacted one), run
`queenctl resume` first: it lists each open job with its work order's title,
every worker (model, state, last report, tokens), the unread reports and
questions, and what to do next. Then continue with `wait` on that job.

A lost connection says nothing about the job. If the waiter is still alive,
continue its native session. After the waiter has ended or monitoring has
failed, follow the installed recipe to resume waiting for the same job ID;
find a lost ID with `queenctl jobs`. Do not resubmit, cancel or restart the
service to recover. If the service itself is down, tell the user; a job that
was running is marked `interrupted` when it comes back.

## Cleaning up

`queenctl jobs prune` removes the stored transcripts of finished jobs (default
older than 7 days, current project; `--older-than <days>`, `--job <id>`,
`--all-projects`, `--dry-run` first to see the bytes). Results, prompts and
events stay. Run it only when the user asks.

## Reporting to the user

Lead with the outcome. A failed or abandoned job is reported as such first,
with the cause in plain words (a worker's "Codex reported an error: ..." is
the provider's own message) and the next step, even when the change is mostly
there. Then what changed, what was verified and by whom (a worker's test run,
your own look at the diff), and anything unresolved. Say plainly when you are
relaying a worker's claim that you did not check.
