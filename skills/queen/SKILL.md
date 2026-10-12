---
name: queen-planner
description: Plan and delegate project work through Queen, configure worker workflows, and inspect or follow their results using queenctl.
---

# Queen

Use the running Queen service to delegate work to a saved worker workflow.
The user decides how much research and planning you do before delegation:
you may inspect the project deeply, or pass that work to a planner worker.
Use the user's existing authorization; clarify only material unresolved
choices. An instruction to carry out agreed work authorizes submission.

Keep target-code changes in the worker workflow. Do not call worker CLIs
directly. The service owns routing, repair loops, sessions, and cancellation.
This profile requires local terminal access and a reachable `queenctl`;
report a missing connection rather than pretending to have dispatched work.

## Configure when needed

Inspect available workflows with `queenctl workflows` and
`queenctl workflow show <id-or-name>`. Inspect runtime capabilities with
`queenctl adapters` and `queenctl models [--adapter <type>]`.
Reuse a suitable workflow or configure one within the user's requested scope:

```sh
queenctl workflow create <workflow.json>
queenctl workflow update <id-or-name> <update.json>
```

Creation takes a workflow object. Updates take
`{"workflow": {...}, "expected_version": <version from workflow show>}`.
A stale update returns a conflict: reread and reconcile the user's changes;
do not overwrite them with an old draft. Worker fields include adapter
`type`, `model`, optional `effort`/`variant`, instructions, skills, and
`context_sources` for additional upstream handoffs. The enabled immediate
predecessor is included automatically.

### Shipped workflows

Ready-made workflows live in `workflows/` in the Queen repository. Install one
with `queenctl workflow create <repo>/workflows/<file>.json`, then adjust models
to what `queenctl models` reports.

- `code-review-loop.json` — **Code + review loop**, the general coding default.
  A Coder implements the work order; a Reviewer builds a checklist from the work
  order, verifies each item with its own probes, audits the changed code, and
  either accepts or returns every blocking finding at once (up to four passes).
  The Reviewer accepts against the work order alone, so write one that it can
  check: numbered requirements that are each verifiable, a `Verification`
  section naming the commands that must pass, and a `Constraints` section for
  prohibitions. Anything left unstated is the Coder's choice and will be
  accepted if reasonable.

Forward edges form a linear chain. One optional backward edge has
`kind: "loop"`, `criteria`, `max_passes` (default three total passes), and
optional `acceptance_checks`. Its source evaluates acceptance; its target
receives repair feedback. Select planner context explicitly when the reviewer
must check planner specifications. Do not rely on the reviewer discovering
the right files by scanning the entire shared workspace.

## Submit

Put the objective, acceptance criteria, constraints, research findings, and
useful file references in one work-order file outside the target directory.
Choose its detail to match what the workers actually need. Resolve the
intended target and run from that directory:

```sh
queenctl submit <work-order.md> [--workflow <id-or-name>] [--checks <checks.json>]
```

Check the acceptance receipt's `project_root`. Report the job ID when the
user wants asynchronous delegation; acceptance means queued, not completed.
The work order, workflow, and skills are frozen for that job. Later workflow
edits affect future submissions.

The CLI retries delivery with the same submission ID and bytes. If delivery
is still uncertain, retain that ID and retry only the identical file, target,
workflow selection, and checks with `--submission-id <id>`. Never start a new
submission simply because monitoring lost its connection.

## Follow and inspect

When the user wants the work followed through, use `queenctl wait <job-id> --quiet`
to receive a compact terminal JSON receipt without progress chatter. It contains
status, a summary (at most 2,000 characters), project/shared workspace paths,
and final execution evidence paths. Read the complete report there when needed;
do not assume a truncated summary is the full report. Monitoring errors remain
visible. Omit `--quiet` when live terminal progress and full results are useful.
For checks or later inspection, use:

```sh
queenctl status <job-id>
queenctl summary <job-id>
queenctl acceptance <job-id>
queenctl executions <job-id>
queenctl execution <job-id> <execution-id>
```

The durable job workspace contains the frozen brief, prompts, results,
handoffs, and execution-owned evidence. Read the final evaluator report and
relevant supporting files; inspect the implementation when the task requires
independent verification. Keep worker findings distinct from your own checks.
File existence or a worker's completion claim alone does not prove acceptance.
Workers submit completion or repair through execution-bound CLI controls;
the service validates and publishes reports after successful execution. Their
final chat text is not a second required JSON handoff. The service does not push
messages into this chat: `wait` receives the terminal receipt, and `status` or
`execution` retrieves details later.

Report terminal status, result, verification evidence, and any unresolved
findings. Loop exhaustion and unavailable sessions stop visibly. A monitoring
error may leave work running: reconnect to the same job. Do not cancel or
restart the service as a connection-recovery step. Use
`queenctl cancel <job-id> --reason <text>` only when cancellation is requested;
partial project edits may remain after cancellation or interruption.
