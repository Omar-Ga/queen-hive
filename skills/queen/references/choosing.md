# Choosing a workflow, agents and models

Everything here is discoverable live:

```sh
queenctl templates                 # workflow templates: summary, when to use, workers
queenctl template show <template>  # the full workflow a template would create
queenctl agents                    # template agents: summary, placement, model hint
queenctl agent show <agent>        # one agent's full instructions
queenctl adapters                  # installed worker CLIs
queenctl models [--adapter <type>] # models each CLI offers
```

## Workflow templates

| Template | Shape | Use it for |
|---|---|---|
| `code-review` | Coder ⇄ Reviewer | The general default: a well-specified change |
| `scout-code-review` | Scout → Coder ⇄ Reviewer | A large or unfamiliar codebase; you know what, not where |
| `bug-fix` | Bug reproducer → Coder ⇄ Reviewer | A bug report: failing test first, then the fix |
| `test-first` | Test writer → Coder ⇄ Reviewer | Precise rules, where independent tests are worth a step |
| `investigate` | Scout | A question about the code. Nothing is changed |
| `audit` | Auditor | Reviewing an existing diff, branch or risky area. Nothing is changed |

`⇄` is a repair loop: the Reviewer sends work back to the Coder until it
accepts or the pass limit is reached.

Choosing:

- Start with `code-review`. Add a Scout only when you would otherwise have to
  read a lot of the project yourself to write the work order.
- Use `investigate` before planning when you do not know the code. Its brief
  costs you a few hundred words to read instead of the files themselves.
- A single Coder with no Reviewer is a legitimate cheap option for trivial
  changes you will check yourself: build it with `workflow create` and one
  `workflow add <workflow> coder`.

## Template agents

An agent is a ready-made role: instructions plus a handoff prompt. Using one
copies its text into the workflow; the copy is then the user's to edit.

| Agent | Placement | Changes | Notes |
|---|---|---|---|
| `coder` | Chain | Code and tests | Smallest change that satisfies the work order |
| `reviewer` | Chain; can evaluate a loop | Nothing | Verifies with its own probes; accepts or sends back |
| `scout` | Chain (first) or alone | Nothing | Writes a referenced brief |
| `bug-reproducer` | Chain, before the Coder | Tests only | Failing test plus the cause |
| `test-writer` | Chain, before the Coder | Tests only | Tests from the work order, not from code |
| `auditor` | Alone or in a chain | Nothing | Ranked, confirmed findings |
| `reporter` | Chain, last | Nothing | Short checked summary for you |
| `memory-keeper` | After-run | `QUEEN_NOTES.md` only | Durable project notes, every N successful jobs |

Only an agent marked as an evaluator should be the source of a loop.
A Reporter as the last worker is worth adding on long chains: you read its
300 words instead of every handoff.

## Models

Templates carry no model. The user chooses; when asked for a suggestion:

- Read each agent's `model_hint` from `queenctl agents`.
- The Reviewer or Auditor is the last line of defence: give it a higher
  thinking level than the Coder. A wrong acceptance costs more than a slow one.
- Scouts, Reporters and Memory keepers work well on the fastest model available.
- A Reviewer from a different model family than the Coder shares fewer blind
  spots, at the price of a second CLI being installed and signed in.
- Every worker inside a loop needs an adapter that can resume sessions; all
  shipped adapters can.

Model syntax on the command line is `<adapter>:<model>[@<level>]`, for example
`agy:gemini-3.8-flash-medium`, `codex:gpt-6-luna@high`, `claude:sonnet@high` or `opencode:provider/model@high`. The
level is the adapter's thinking level and may be omitted.

## What a run costs

Review costs about as much as coding, sometimes more. Each repair pass repeats
both. A complete work order is the cheapest way to save passes: in trials, fast
models implemented complete work orders correctly on the first pass.
