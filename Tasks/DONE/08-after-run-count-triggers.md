# 08 — Run independent workers after every N successful runs

## Goal

Let each workflow configure several after-run workers, each due after its own number of successful main-chain executions against a project directory.

## Dependencies

Requires slice 06's stable workflow IDs and job binding. Slice 07 supplies the tabbed canvas where after-run workers are configured.

## Plan

1. Add an after-run area to each workflow, separate from its required linear chain. Reuse worker configuration controls and allow each after-run worker to set a positive integer interval. These workers have no incoming or outgoing handoff and cannot be used as links in the main chain.
2. Snapshot after-run configurations with each submitted job. Track successful main-chain counts per workflow ID and canonical project directory; failed, canceled, and interrupted main chains do not advance the count. A newly added worker, or one whose interval changes, starts a fresh interval from that point for each project.
3. After the main chain succeeds, advance its count once and run due workers independently in display order. Each receives the original work order and target directory, without a predecessor handoff or a handoff requirement. Skipped workers and the reason for skipping are visible in the run record.
4. Track each worker's last successful after-run execution. A failed worker leaves the main job successful with a warning, does not block other due workers, and remains due for retry after the next successful main run. Persist count and due-state transitions so a restart never double-counts a main-chain success or silently replays a worker that might have edited files.
5. Show each worker's interval, due/skipped/running/result status, and warnings in the UI and job/CLI output. Keep a hypothetical memory system outside this slice; a memory worker may inspect commits and diffs using its existing CLI tools.

## Acceptance criteria

- An every-3 worker runs after the third successful main execution for one workflow/project pair, and other workflow/project pairs have independent counts.
- Several after-run workers with different intervals can be due on the same run. Each runs once, receives no handoff, and does not pass one to another.
- A failed after-run worker produces a visible warning without changing the successful main outcome; it retries after the next successful main run, while other due workers still execute.
- Accepted jobs use their snapped intervals and worker settings even if the workflow changes while queued or running.
- Restart after main-chain success or during an after-run attempt preserves the count and reports an uncertain attempt without automatically replaying it.

## Verification

- Add fake-CLI tests for intervals, per-project and per-workflow isolation, multiple due workers, skipped status, no-handoff prompts, failure/retry, snapshots, and restart behavior.
- Run `npm test` and `npm run build`; exercise the canvas with a disposable target directory.
