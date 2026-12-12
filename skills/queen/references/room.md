# Running a job

A job is a room you lead. There is no fixed order: you spawn workers, write to
them, read their reports and decide when the job is done. How you use that
(relay everything, only verify, let workers talk, keep them apart) is what the
user asked for and what your personality says. Nothing here decides it for you.

## Opening a job

```sh
cd <target directory>
queenctl submit <work-order.md> [--submission-id <id>]   # the receipt has the job_id
```

The job opens empty and waits for you to spawn workers. Its target is the
directory you submitted from; one job runs per target, so a second job on the
same target queues until you close the first.

## Commands

```sh
queenctl spawn <job> <id> (--from <saved> | --model <adapter>:<model>[@<level>]) [--instructions-file <f>] [--skills <id>,<id> | +<id>] [--name <name>] [--peers all|<id>,<id>] [--paths <glob>,<glob>] ["<message>" | -f <file>]
queenctl send  <job> <worker> "<message>" [--no-wait]   # or -f <file>
queenctl forward <job> <from> <to> [--note "<text>" | -f <file>] [--no-wait]
queenctl wait  <job> --brief                            # or --quiet for JSON
queenctl report <job> <worker>                          # a worker's latest report again
queenctl keep  <job> --for 2h                           # hold an idle job open for a planned pause
queenctl verify <job> set "<command>" ["<command>"...] | clear | run
queenctl diff  <job> [<worker>] [--stat] [--turn <n>]
queenctl close <job> [--result "<text>" | -f <file>] [--blocked]
queenctl room  <job>                                    # the conversation and tokens per worker
queenctl room tell <job> <worker> "<note>"              # a note that does not wake the worker
queenctl resume                                         # every open job, after you lost your context
```

Write anything longer than a sentence (a brief, instructions, a note) to a
file next to the work order and pass it with `-f` / `--instructions-file`:
paragraphs inside shell quotes break on quotes, `$` and backticks.

- **`spawn`** adds a worker. With a message it starts working and returns at
  once (`"state":"working"`); without one it sleeps (`"state":"asleep"`).
  `--from` copies one of your saved workers (model, instructions, skills);
  `--skills` picks its warehouse skills. The message is its task. Every worker
  also receives the work order. Every spawned worker is kept in
  `queenctl workers` (`saved_as` in the output; several workers with the same
  setup share one entry); see `workers.md` for reusing and naming them.
  `--paths src/,tests/**` lists the files it may change: it is told so, and
  after each of its turns the service reports any change outside them.
- **`send`** wakes a worker in its own session, so it remembers everything it
  did. It prints the worker's report. With `--no-wait` it returns at once and
  the report arrives through `wait`. If that worker is waiting on a question it
  asked you, your message is the answer and no new turn starts. A worker's
  skills are fixed at spawn.
- **`forward`** sends one worker's latest report, word for word, to another
  (a reviewer's findings to the coder), with your note if you add one. It
  costs you no retyping, and nothing is lost in your paraphrase. Waits for the
  reply like `send`.
- **`wait`** returns as soon as there is something for you, as JSON:
  `reports` (a worker finished a turn), `questions` (a worker asked you
  something and is waiting), `errors` (a worker's turn failed), `working`
  (who is still busy) and `idle` (nobody is working). Each item is delivered
  once. After `close`, `wait` returns the finished job. In a git target each
  report and error also carries `changes`: the files that turn changed, any
  `outside_paths`, and `overlapped` when other workers worked at the same time
  (their edits may be mixed in). With verification set, a report carries
  `verify` too (see below). `send` and `forward` print the same after the
  worker's words, under `[Queen service]`. `--brief` prints the same as one
  readable line per item (files changed, allowed-path breaches, each check's
  summary line) followed by the end of each report; use it unless you need
  the JSON. A failed turn carries `error.category`; see "Quota" below.
- **`report`** prints a worker's latest report again (`send` and `wait` each
  deliver a report once).
- **`close`** ends the job and prints how it ended with the work tokens
  (uncached input + output) of each worker. Saved workers keep their average
  (`avg_work_tokens` in `queenctl workers`), so you can prefer the efficient
  ones. The result defaults to the last report; give your own summary with
  `--result`. `--blocked` ends it as failed (closed as not
  done). A job with nobody working that you have not touched (spawn, send,
  wait, keep) for 4 hours closes itself with the last report, or fails when
  nobody reported. Waiting with `wait` counts as touching it. Before a planned
  pause without `wait` (a long sleep, a break), run `queenctl keep <job> --for
  <N>h` (at most 48h).
- **`room tell`** leaves a note for a worker without waking it; it sees the
  note the next time it works (between steps if it is working now).

A sleeping worker costs nothing. You cost tokens every time you wake, so prefer
one `wait` that returns several reports over checking workers one by one, and
never poll with `room` or `status` while workers are busy.

## Quota and failed starts

- A worker whose model ran out of quota fails with `error.category:
  "quota_exhausted"` and, when the provider says, `error.resets_at`. The job is
  then kept open until shortly after that time (`kept_until`), so you can wait
  for the reset or spawn the same work on another model; which one is the
  user's call (or your personality's), not the service's.
- A worker that dies at startup before doing anything (no session, no tokens,
  no files) is started again once automatically; its report then says
  `retried_after`. Anything else that fails reaches you as an error to decide.
- `spawn --from` a saved worker shows `saved_avg_work_tokens` (and its
  `saved_used`/`saved_ok` record) before it runs: check it before falling back
  to an expensive model.

## Evidence: verification and diffs

- **`verify set`** gives the job its checks, for example
  `queenctl verify <job> set "npm test" "npm run build"`. From then on the
  service runs them in the target after every report a worker sends you, one
  after another until one fails, and attaches the outcome (`passed`, each
  command's exit code, the last lines of output and the full log's path). That
  is evidence you can trust without taking the worker's word or rerunning the
  suite yourself. Each command reports its own summary line ("378 passed, 2
  skipped"), and a failing one its own output tail. After a turn that changed
  no files (a review, an answer) the checks are skipped. Files the checks
  themselves change (screenshots, formatters) are listed as
  `changed_files` on the verification, so nothing changes unseen. `verify run` runs them now (for example before closing);
  `verify clear` stops them. Commands run with the service's permissions, so
  set only commands the user would run themselves. While workers run in
  parallel, a check may see another worker's half-finished edit (`concurrent`
  names them).
- **`diff`** shows what each of a worker's turns changed, from snapshots the
  service takes before and after every turn (git targets; the project's own
  repository is only read). Use `--stat` first, and `--turn <n>` for one turn.
  Prefer it to reading files whole. When `overlapped` names other workers, the
  turn's diff may include their edits.

## Who may talk to whom

`--peers` on `spawn` sets it, and the service enforces it:

- No `--peers` (the default): the worker talks only to you and is not told the
  other workers exist.
- `--peers coder,tester`: it may ask and tell those workers, and they may ask
  and tell it.
- `--peers all`: it may talk to every worker in the room.

`--peers` may name workers you have not spawned yet (`pending_peers` in the
output); the link applies once they exist. Spawn `backend --peers frontend`,
then `frontend`: they can now talk both ways. A worker that already worked is
told when a teammate it may contact joins.

What each shape costs:

- **Everything through you.** Most predictable, and you see every exchange. You
  wake on every message, so it spends the most of your tokens.
- **Workers talk directly.** Cheapest for you. Weak models do not always
  consult a teammate unless their instructions say when to, so say it in the
  message ("ask the coder which rules it was given before you review").
- **A reviewer you relay for.** You read the reviewer's findings and pass them
  to the coder in your own words. Costs a wake per round, keeps the coder's
  context clean.

## Questions from workers

Every room worker is told it may ask you when a requirement is unclear
(`queenctl ask queen "<question>"`). The question arrives in `wait`. Answer
with `send` to that worker. If you do not answer within 8 minutes the worker is
told to continue on its best assumption and to state it in its report; a later
`send` still reaches it as an ordinary message.

Put requirements the worker needs in its first message when they are short.
Hold them back and let it ask when they are long or only partly relevant: a
worker that asks gets exactly the rule it needs.

## Working in parallel

`send --no-wait` (and `spawn` with a message) return at once, so several
workers can work at the same time; `wait` then returns their reports as they
come. They all edit the same project folder: give workers that run at the same
time separate files (`--paths` makes the split checked), or run them one after
another.

## Arrangements users ask for

- **You as the middle:** spawn workers without `--peers`, relay what one
  needs from another in your own words.
- **You only verify:** spawn them with `--peers all`, tell them how to divide
  the work, and check the result before closing.
- **A reviewer:** spawn one with the review skill; when it reports findings,
  send them to the coder (in its words or yours, as the user prefers) and
  repeat until it accepts.
- **You as the reviewer:** read the coder's report and evidence yourself, then
  send what to fix.

## Rules

- Only you spawn workers, read your inbox and close the job. Workers' tokens
  are refused for those.
- Workers cannot finish the job themselves; they end each turn with a report.
  A worker may stop the job with `queenctl complete --blocked` when the work
  cannot be done.
- A worker turn you start has the service time limit (`QUEEN_PRINT_TIMEOUT`,
  none by default) and is stopped after 10 minutes without output.
