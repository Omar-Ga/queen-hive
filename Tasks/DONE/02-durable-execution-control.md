# 02 — Bound and recover execution

## Goal

Prevent simultaneous jobs from colliding in one target directory, make queued work survive a service restart, and give users an explicit way to stop work.

## Current gap

Every accepted job starts through `setImmediate` in `src/service.js`; there is no bounded dispatcher or target-level lock. Startup currently marks both queued and running jobs failed. Child process lifetime is not tracked as a first-class job resource.

## Plan

1. Replace immediate dispatch with a small in-process dispatcher backed by the existing SQLite queue. Set a conservative global active-job limit and allow only one active job per canonical `project_root`. Keep one service process and SQLite; add external queue infrastructure only if measured demand requires it.
2. Claim queued jobs durably before starting them. Resume jobs that never started after restart. Mark interrupted worker attempts distinctly and do not silently rerun a worker that may already have edited files. Show the safe next action to the user.
3. Track active child processes by job and node. Add job cancellation through API, CLI, and UI. Cancellation should stop the active process and its descendants, persist the reason, release the target slot, and leave later nodes unstarted.
4. Define shutdown behavior: stop accepting new starts, signal active children, wait a bounded time, persist interruption state, and close SQLite cleanly. Avoid orphaned workers that continue editing after the parent service exits.
5. Classify transient provider failures separately from contract or task failures. Any automatic retry must be opt-in, bounded, and restricted to failures that are safe to replay; never automatically repeat an uncertain coding action.

## Planning decisions for review

- Treat `cancel` as stopping future work, not undoing edits already made in the target. A canceled or interrupted job must say that partial file changes may remain.
- Keep accepted jobs and their submission-time snapshots durable. Queued jobs may start after a restart; running jobs must be marked interrupted with an explicit uncertainty reason and must not resume automatically.
- Admit jobs in submission order when capacity and the target lock allow it. One canonical target may have only one active job. A global limit should be conservative and configurable without adding a separate queue service.
- Give queued jobs a visible wait reason and position. Give active jobs a cancel action in the CLI and UI; the API should return a terminal outcome that existing clients can distinguish from ordinary provider failure.
- Graceful shutdown should stop dispatching, terminate active worker process trees, and persist the result. A forced crash cannot guarantee cleanup; startup must report any uncertain prior execution rather than claiming it was safely canceled.
- Do not add automatic retries or rollback in this iteration. A user may inspect partial changes and submit a new work order with a new submission ID.

## Dependency and compatibility checks

- Update every terminal-status consumer together: `queenctl wait` and `status`, API summaries and SSE, run history, canvas status, and tests. Otherwise a canceled job could appear to run forever in one client.
- Preserve the existing `job_id`, `submission_id`, `project_root`, work order, worker snapshot, and event history for queued jobs across restarts.
- Test the race between cancellation and natural worker completion, plus a provider process that spawns a child. A terminal job must have one coherent final state and no later node may start.

## Acceptance criteria

- Two jobs targeting the same realpath never run workers concurrently; jobs targeting different directories may run up to the global limit.
- A queued job survives restart and starts once. An interrupted running job is clearly marked and is never silently replayed.
- Canceling a queued or active job reaches a terminal state, stops its worker process tree, and does not start later nodes.
- Capacity, queue position, active target locks, and interruption/cancellation reasons are visible through the observability work in plan 01.
- Submission idempotency and submission-time worker/skill snapshots still behave as before.

## Verification

- Use fake CLIs that hold, spawn a child, and write sentinel files to test same-target serialization, cross-target capacity, cancellation, restart, and uncertain completion.
- Run `npm test` and `npm run build`; perform one manual kill/restart check against disposable target and state directories.
