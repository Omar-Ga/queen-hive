# Building and editing workflows

A workflow is a linear chain of workers, an optional repair loop, and optional
after-run workers. Saved workflows are listed by `queenctl workflows`.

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
