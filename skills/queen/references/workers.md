# Your workers and their skills

## Saved workers

Every worker you spawn is kept in your saved workers, with its model,
instructions, skills and record: `used` (jobs it was spawned in) and `ok` (of
those, jobs you closed as done), plus `avg_work_tokens` (what one job's turns
cost on average, uncached input + output). Between two that do the job well,
prefer the cheaper one. Workers with the same setup share one entry.
The list lives in the service, so it survives your own memory loss: when you
lose track of your team, list it again instead of rebuilding workers.

```sh
queenctl workers                                   # your saved workers (unnamed ones show unnamed: true)
queenctl workers show <id>                         # one worker, with its full instructions
queenctl workers save <job> <worker> --as <id> --description "<what it is good for>" [--name <name>] [--replace]
queenctl spawn <job> <worker> --from <id> ["<message>"]          # a worker from a saved one
```

- **Reuse before you build.** Before spawning, run `queenctl workers` and take
  a saved worker whose description and record fit. Spawning `--from` a saved
  worker gives the same setup every time; flags given with it (`--model`,
  `--instructions-file`, `--skills`) change only this spawn, never the saved
  worker.
- **Name the good ones.** When a worker did good work, save it with a short
  description that says what it is for ("Flash coder for small slices, test
  first"). Naming an unnamed entry keeps its record. An existing name is
  replaced only with `--replace`, which changes the setup every later spawn
  gets: do that deliberately, not as a side effect.
- **Keep the list short.** Name a worker only when you expect to use it again.
  Unnamed entries are archived after 7 days without use, named ones after 30.
  Archived workers do not appear in `queenctl workers`.

## Skills for a worker

Warehouse skills are task knowledge a worker reads. You choose which worker
gets which skill, for each task. `queenctl skills` lists them with their
descriptions; you do not need them installed yourself.

```sh
queenctl skills                                           # id, name, description
queenctl spawn <job> <worker> ... --skills <id>,<id>        # replaces a saved worker's skills
queenctl spawn <job> <worker> --from <saved> --skills +<id>  # adds to the saved worker's skills
```

- A worker's skills are fixed when it starts. When a worker turns out to need
  another skill, spawn a new worker with it.
- Before starting workers, match the skills' descriptions against each
  worker's part of the task and give each worker only what fits that part. A
  skill that does not apply costs the worker time and attention.
- What the user says wins: "always give the reviewer code-review" or "never
  use ponytail" holds for every worker you start, until they say otherwise.
- Short skills are written into the worker's prompt in full; longer ones are
  listed with their path and the worker reads them. When only part of a long
  skill matters, say which part in your message.

## Models

The user chooses models; when they have not, suggest and ask. Model syntax is
`<adapter>:<model>[@<level>]`, for example `agy:gemini-3.8-flash-medium`,
`codex:gpt-6-luna@high`, `claude:sonnet@high` or `opencode:provider/model@high`;
the level is the adapter's thinking level and may be omitted. `queenctl models`
lists what each CLI offers.

- The point is cheap workers: a fast model does most work well when its
  message and the work order are complete. Save the strong models for
  reviewing, and for work a fast model already got wrong.
- A reviewer is the last line of defence: give it a higher thinking level than
  the coder. A wrong acceptance costs more than a slow one.
- A reviewer from a different model family than the coder shares fewer blind
  spots, at the price of a second CLI being installed and signed in.
- Each turn's tokens show in `queenctl room <job>`; a worker that burns many
  turns on one task usually needs a clearer message, not a bigger model.

## Long runs

For work in several slices (an overnight run, say), keep the plan in a file
outside the target: the slices, each one's status, its job ID and the saved
workers it used. Update it after each slice. If you lose track, read that
file and run `queenctl resume` (open jobs, their workers, unread reports)
and `queenctl workers` before doing anything else.

If the user asks about archived or old workers, read `references/archive.md`.
