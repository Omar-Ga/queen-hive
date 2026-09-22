# Queen-Worker MVP Project Rules

## Start here

- Read `coding-agent-orchestration-concept.md` before making product or architecture decisions.
- Treat `docs/orchestration-contract.md` as the authoritative bootstrap contract.
- Read `ROADMAP.md` for completed milestones, the ordered backlog, and open decisions before choosing the next task.
- This repository contains a discovery-only executable vertical slice: a local Node service with a lightweight browser GUI, `queenctl`, one active discovery workflow, and the `agy` adapter. The implementation workflow and workflow editor do not exist yet; never claim or imply that they do.

## The queen

- The queen is the interactive subscription app the user is operating. ChatGPT is the first test queen; Antigravity is planned later.
- The user chooses the queen product and model in that app's UI. This repository must not select, pin, or recommend a queen model as a runtime invariant.
- The queen reasons with the user, produces a structured work order, submits it through `queenctl`, and judges the returned evidence.
- The queen must not invoke `agy` directly. It must not substitute native subagents for workers managed by the orchestration app.
- A work order must contain the headings `Objective`, `Acceptance Criteria`, `Constraints`, and `Context / Artifacts` defined by the orchestration contract.

## The orchestration boundary

- The user activates one workflow for the project in the GUI. The queen submits a work order without selecting or reconstructing that workflow.
- The app owns durable jobs, node execution, worker prompt assembly, permissions, Git worktrees, logs, results, and cleanup.
- Only the user may accept an implementation worktree in the MVP. Do not design automatic merging or queen-initiated acceptance into the bootstrap behavior.
- Full worker transcripts remain app-side. The queen receives a concise JSON result with evidence and artifact references.

## Locked worker test configuration

- Every headless worker run uses `agy` with model `gemini-3.8-flash-low` and reasoning effort `low`.
- Never silently fall back to another worker model or effort. Report unavailability as a failed job.
- Start a fresh `agy` conversation and project association for every workflow node by passing `--new-project`. Do not use `--continue` or `--conversation`.
- Never use `--dangerously-skip-permissions`.
- Discovery is read-only. Implementation runs in a dedicated Git worktree created from `HEAD`, with at most one implementation worker active at a time.
- Worker instructions live in `worker-profiles/` and are loaded explicitly by the future app. Do not load or advertise them to the queen as general instructions.

## Current development commands

- Use the repo-local `delegate-discovery` skill when the user asks the queen to delegate a read-only repository investigation through the app.
- Start the local service with `npm run service`.
- Open the one-time GUI URL printed by the service. The GUI targets the Git project from which the service was launched.
- Submit from a target repository with `queenctl submit <work-order.md>` after linking the package, or use `npm run queenctl -- submit <work-order.md>` from this repository during development.
- Run dependency-free tests with `npm test`. The live `agy` test is opt-in through `npm run test:live` because it consumes external model quota.

## Change discipline

- Keep the concept, this file, the orchestration contract, and affected worker profiles consistent when an invariant changes.
- Prefer the smallest implementation that proves the current milestone. Do not add deferred GUI, routing, session-continuation, merge, or model-selection behavior early.
