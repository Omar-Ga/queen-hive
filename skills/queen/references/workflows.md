# Building and editing workflows

A workflow is a linear chain of workers, an optional before-run agent, an
optional repair loop, and optional after-run workers. In `room` mode the same
workers talk to each other instead of passing handoffs (see Team room); in
`talkback` mode they run as a chain, loop included, but pass messages and can
talk to each other (see Chain with talk-back). Saved workflows are listed by `queenctl workflows`.

## Commands

Edit with the small commands. Each changes one thing, is checked by the
service, and prints a compact summary (`chain`, `loop`, `after_run`,
`missing_models`, `runnable`, and `unknown_models` when a worker's model is not
in its CLI's model list: usually a typo, which would only fail at run time). `<workflow>` is a name or ID.

```sh
# create
queenctl workflow create --from <template> [--name <name>] [--model [<worker>=]<adapter>:<model>[@<level>]]...
queenctl workflow create <workflow.json> [--name <name>]

# look
queenctl workflow show <workflow> --brief     # structure and settings, no prompt text
queenctl workflow show <workflow>             # everything, including prompts
queenctl workflow preview <workflow> <worker> # the exact prompt that worker will receive

# workers
queenctl workflow add <workflow> <agent> [--id <id>] [--name <name>] [--after <worker> | --first] [--model <adapter>:<model>[@<level>]] [--interval <n>]
queenctl workflow remove <workflow> <worker>
queenctl workflow move <workflow> <worker> (--after <worker> | --first)
queenctl workflow set <workflow> <worker> [key=value]... [--agent <agent>] [--instructions-file <f>] [--handoff-file <f>] [--ending-file <f>]

# loop
queenctl workflow loop <workflow> --from <evaluator> --to <worker> --criteria <text> [--max-passes <n>] [--checks <checks.json>]
queenctl workflow loop <workflow> --max-passes <n>   # change one setting of the existing loop
queenctl workflow loop <workflow> --remove

# mode
queenctl workflow mode <workflow> chain|room|talkback  # see Team room and Chain with talk-back below

# housekeeping
queenctl workflow rename <workflow> <name>
queenctl workflow default <workflow>          # used when submit has no --workflow
queenctl workflow delete <workflow>           # not the default, not the last one
```

`--model` without a worker name applies to every worker; `coder=...` targets
one. Repeat the flag to mix: `--model agy:fast-model --model reviewer=codex:strong-model@high`.

`workflow add` appends to the end of the chain unless `--after` or `--first`
is given. An after-run agent goes to the after-run list instead and takes
`--interval`. Adding a second worker from the same agent gets the ID `<agent>-2`.

`workflow set` keys:

| Key | Meaning |
|---|---|
| `model=<adapter>:<model>[@<level>]` | Adapter, model and thinking level together |
| `model=<id>` | Model only; adapter unchanged |
| `adapter=<type>` | Switch CLI. Clears the model, so set one next |
| `effort=<level>` / `variant=<level>` | Thinking level (Codex and Claude Code use effort, OpenCode uses variant; AGY sets it through the model ID) |
| `name=<text>` | Display name |
| `handoff=on\|off` | Whether this worker passes a handoff to the next |
| `context=<id>,<id>` | Extra earlier workers whose handoffs this worker also receives. Empty clears |
| `skills=<id>,<id>` | Assigned warehouse skills. Empty clears |
| `interval=<n>` | After-run workers: run every n successful jobs |

`--agent <agent>` replaces a worker's instructions and handoff prompt with a
template agent's. Use it to restore the original text after experiments, or to
turn a worker into another role without rebuilding the chain.

For custom prompt text, write it to a file and pass `--instructions-file`.
Never paste long prompts on the command line.

For a change the small commands cannot express, round-trip the file:

```sh
queenctl workflow show <workflow> > wf.json   # edit wf.json
queenctl workflow validate wf.json            # dry run; exit code 1 when invalid
queenctl workflow update <workflow> wf.json   # show output is accepted as is
```

Every save checks the version it was based on. `version changed` means someone
else (often the user in the UI) saved in between: look again and reapply your
change; never force an old copy over theirs.

## Rules the service enforces

- Workers form one straight chain. No branches, joins or disconnected workers.
- At most one loop, pointing backward from an evaluator to an earlier worker.
  The workers from the target to the evaluator repeat; workers before them run
  once; workers after them run only after acceptance.
- A new loop needs criteria: one or two sentences stating what the evaluator
  accepts against. `max_passes` counts total passes (default 3).
- `context` may only name workers earlier in the chain with handoffs enabled.
  A worker always receives its immediate predecessor's handoff; `context` adds
  others. Give the Reviewer the Scout's or Test writer's handoff this way when
  it needs it.
- Worker IDs: letters, digits, `_`, `-`. Prompts are capped at 20,000 characters.
- After-run workers sit outside the chain, exchange no handoffs, receive only
  the work order, and run after a successful job every `interval` successes
  per target directory. Their failure does not fail the job.
- A worker with no model keeps the workflow a draft: it saves and can be
  edited, but `submit` refuses and names the workers that still need a model.

## Team room

A workflow in `room` mode does not pass handoffs down the chain. Queen starts
the first worker with the work order; any worker can then prompt a teammate
and get its answer (`queenctl ask`), leave it a note (`queenctl tell`), or read
its last message (`queenctl read`). Each teammate keeps its own native session,
so a second question to it builds on the first. The job ends when a worker runs
`queenctl complete`. Queen adds the commands and the team list to every
worker's prompt; you never write them into instructions.

- Ready-made: `queenctl workflow create --from owner-and-coder` makes a room with a Coder (starts the job) and a Spec Owner. Give the Spec Owner the requirements and constraints in its instructions (or in the work order), put a cheap model on the Coder and a stronger one on the Owner, then choose models with `workflow set`. In benchmarks this matched the strong model working alone with several times fewer of its tokens. With a weaker coder the quality caps at what that coder can do; adding a line to the Coder's instructions to have the Owner check the finished work against the requirements raised one weak coder from 86% to 92% for about 4x the Owner's tokens (`benchmarks/collab/README.md`).
- Choose a room when the workers need to consult each other while they work: a
  coder that must ask the owner of a spec, a reviewer whose findings should go
  straight back to the coder, several rounds of question and answer. Choose a
  chain when you want a fixed order, a repair loop, or a handoff record per step.
- First on the canvas is the worker that starts and normally finishes the job;
  the canvas order is shown to workers as the usual flow, not enforced.
- Write each worker's instructions as its role and what it owns ("you own the
  API contract; answer questions about it"). Say who to consult before guessing:
  in trials, a reviewer that resolved an ambiguous rule on its own introduced a
  regression, and one line telling it to ask the rule's owner fixed it.
- A room has no repair loop (the canvas and the service refuse one); before-run,
  after-run and acceptance checks work as in a chain. Handoff settings are ignored.
- Only one worker works at a time: the one asked works while the asker waits.
  An ask has a time limit (`QUEEN_ROOM_ASK_TIMEOUT_MS`, default 15 minutes), an
  identical repeat is answered from a cache, and a teammate answering an ask
  may ask one more teammate but no deeper.
- Token balance: each execution and the job report `usage` (uncached work = input - cached + output), and `queenctl room <job-id>` ends with spend per worker. Put the cheap model where tokens pile up (the coder) and the heavy model where few are needed (an owner who answers questions about requirements); a heavy reviewer that reads and tests the code costs as much as doing the work. `QUEEN_ROOM_TOKEN_BUDGET` caps a room's work tokens. In trials a cheap solo worker with the full spec matched teams, so use a room for knowledge only a teammate has, not as a quality add-on (`benchmarks/collab/README.md`).
- Notes reach a working teammate between its steps (Claude, AGY, and Codex once
  `queenctl room trust-codex` has been run; `queenctl doctor` checks it), or at
  its next turn otherwise. Follow a running room with `queenctl room <job-id>`;
  pass the user's mid-job changes to a worker with
  `queenctl room tell <job-id> <worker> "<message>"` (it arrives as a note from `queen`).

## Chain with talk-back

A workflow in `talkback` mode runs its workers one after another in canvas
order, with the repair loop, like a chain. Each step's result is its final
message, which Queen passes verbatim to the next worker; there are no handoff
files and no `.queen` workspace. While it works, any worker can `queenctl ask`,
`tell` or `read` any teammate, earlier or later in the chain, exactly as in a
team room. An earlier worker answers in its own session; a later one that has
not run yet is started with its brief to answer, and its own step continues
that session.

- Choose talk-back when you want a fixed order and a repair loop but the
  workers should also consult each other: a coder asking the reviewer what it
  will check, or asking the spec writer about a rule.
- The loop evaluator decides with `queenctl loop complete "<evidence>"`
  (accept; loop checks then run) or `queenctl loop repair "<feedback>"` (the
  loop target gets the feedback in its own session). An evaluator that ends
  without deciding is reminded once, then the job fails. A step that ends
  without a final message is reminded once too.
  A step whose process fails (crash, provider error) is rerun automatically,
  as in a chain.
- Any worker can stop the job with `queenctl complete --blocked "<reason>"`.
  `queenctl handoff` is refused; the last worker's final message is the result.
- Before-run, after-run and acceptance checks work as in a chain; handoff
  settings and context sources are ignored. Ask limits, the answer cache and
  the nesting rule are the team room's.

## Queen-led jobs

In `led` and `led-direct` mode the Queen acts as the user for the workers. The first worker starts with the work order and ends its turn with a report to you; the job then stays open. You reply as a user would, without reading the code:

```sh
queenctl wait <job>                          # returns when the first worker has reported (status running, awaiting_queen)
queenctl reply <job> <worker> "<message>"    # follow up in that worker's own session; prints its answer
queenctl close <job> [--result "<text>"] [--blocked]   # end the job (default result: the latest report)
```

A reply to a worker that has not run yet starts it (for example, send the reviewer what to look for). Use `led` when you want to be the hub (workers cannot contact each other; carry the reviewer's findings to the coder yourself) and `led-direct` when workers may also talk to each other. Workers' reports are claims: ask follow-up questions, and keep acceptance checks for what must be true regardless. Close the job when you are satisfied; an untouched job closes itself after 30 minutes (`QUEEN_LED_HOLD_TIMEOUT_MS`).

## Before-run agent

One optional `before_run` agent receives the submitted work order before any
chain worker starts. Configure its purpose entirely from the user's request;
Queen supplies the execution mechanism and explicit CONTINUE/STOP commands.
Do not assume a built-in readiness check, tools check, planner, or editing policy.

```sh
queenctl workflow add <workflow> --before-run --id gate --model codex:gpt-6-luna@medium --instructions-file <file>
queenctl workflow set <workflow> gate skills=<id>,<id>
queenctl workflow preview <workflow> gate
queenctl workflow remove <workflow> gate
queenctl workflow set <workflow> gate required=on   # the agent can never be skipped
```

It runs once per job, before the chain, and never again inside a repair loop.
`queenctl submit <file> --skip-before-run` starts a job without it; when to
skip is in `references/monitoring.md`. A `required` agent rejects that
submission (400). `required` is also the "Required — can't be skipped" box in
the UI's Before-run tab. Turn it off only when the user explicitly asks.

Use the existing model, instructions, ending and handoff-file settings. For
this agent `handoff_prompt` is optional report guidance; empty injects no default.
It has no interval, chain position, `context`, or handoff on/off setting.
`required` (`true`/`false`, default `false`) is its only extra field.
In workflow JSON, `before_run` is a worker object or `null`. Omission during an
update preserves it; `null` removes it. Agent IDs must be distinct across placements.

The agent's automatic context contains only its position, command syntax and
semantics, execution identities/paths, assigned skill metadata, and the frozen
workflow file path. It receives no automatic task instructions or instruction
to read all skills. The frozen workflow is available for context, unaffected by
later edits. The decision commands are:

```sh
queenctl before-run continue "<report>"  # start workflow with initial handoff
queenctl before-run stop -f <file>      # stop and return report to Queen/user
```

Both accept inline text or `-f <file>`, execution scope flags and
`--submission-id`. Reports are required, up to 20,000 characters. Backend-recorded
controls take effect only after successful execution; assistant prose/JSON
cannot make or override a decision. Missing decisions and execution failures
fail the job. STOP gives terminal status `stopped`; no chain, loop, acceptance
commands or after-run work starts. CONTINUE passes its handoff to the first
worker, then ordinary workflow behavior continues.

## Worker fields

`workflow show` returns each worker as:

| Field | Meaning |
|---|---|
| `id`, `name` | Identity. Other workers refer to the ID in `context_sources` and the loop |
| `type` | Adapter: `agy`, `codex`, `opencode` or `claude` |
| `model`, `effort`, `variant` | Model and thinking level |
| `instructions` | The role prompt |
| `handoff_prompt` | What to put in the handoff. Empty uses a built-in default |
| `ending_prompt` | Extra instructions placed near the end of the prompt |
| `handoff_enabled` | Whether the next worker receives this worker's handoff |
| `context_sources` | Extra earlier workers whose handoffs are included |
| `skills` | Warehouse skill IDs. The worker reads each `SKILL.md` on demand |
| `position` | Canvas position; cosmetic |
| `interval` | After-run workers only |

Loop edge: `source` (evaluator), `target`, `criteria`, `max_passes`,
`acceptance_checks` (see `checks.md`).

The service appends execution context, inputs, loop rules and the reporting
command to every prompt. Role instructions should describe the job only: no
`queenctl` commands and no assumptions about position.

## Skills for workers

```sh
queenctl skills                      # what the warehouse holds
queenctl skills import <folder>      # a folder containing SKILL.md (name + description frontmatter)
queenctl workflow set <workflow> <worker> skills=<id>,<id>
```

A skill is task knowledge a worker loads on demand, such as a project's
conventions or a framework's pitfalls. Assigning one costs nothing until the
worker reads it.
