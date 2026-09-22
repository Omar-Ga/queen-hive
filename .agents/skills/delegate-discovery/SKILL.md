---
name: delegate-discovery
description: Delegate a bounded, read-only repository investigation through the local Queen-Worker app. Use when the user asks the interactive queen to delegate discovery, send research to a worker, or test the queen-to-worker workflow. Do not use for implementation or for ordinary work the user has not asked to delegate.
---

# Delegate Discovery

Act as the interactive queen. Reason with the user, define the outcome, submit it to the orchestration app, and judge the returned evidence.

1. Confirm the requested task is a read-only repository investigation. Explain that implementation is not supported by the current vertical slice if edits are requested.
2. Create a concise Markdown work order containing exactly these level-two headings:

   - `## Objective`
   - `## Acceptance Criteria`
   - `## Constraints`
   - `## Context / Artifacts`

3. Make the objective bounded, the acceptance criteria observable, the constraints explicit, and the context limited to relevant repository paths or facts. Do not select a workflow, worker, model, effort, prompt profile, or execution strategy.
4. Check the app with `queenctl health`. If the command is not installed while developing this repository, use `npm run queenctl -- health`. If the service is unavailable, report that clearly; do not bypass the app.
5. From the repository being investigated, submit the work order with `queenctl submit <work-order.md>`. While developing this repository, `npm run queenctl -- submit <work-order.md>` is an acceptable equivalent. Never invoke the headless worker CLI directly.
6. If a wait is disconnected after a job ID was emitted, recover it with `queenctl wait <job-id>` rather than submitting a duplicate.
7. Read the final JSON result. Check that it identifies the job, terminal status, workflow, worker role, execution metadata, summary, evidence paths, validation results, unresolved questions, and worktree reference.
8. Inspect the important cited repository evidence yourself before presenting conclusions. Distinguish verified facts from worker claims, surface unresolved questions, and keep raw logs out of the conversation unless diagnosing a failure.

Treat non-success statuses as outcomes to explain, not invitations to route around the app. Never merge, accept implementation changes, or claim that the GUI or implementation workflow exists.
