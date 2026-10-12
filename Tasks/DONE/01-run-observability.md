# 01 — Explain every run

## Goal

Make a job answer: what is running now, what happened in each worker, how long it took, why it stopped, and what evidence is available. Start here because the later plans need trustworthy execution data.

## Current gap

`src/service.js` persists the current job status, one replaceable `activity` string, and final node results. SSE broadcasts updates while clients are connected, but there is no durable event history or per-node timing. `ui/src/components/runs/WorkOrderView.tsx` cannot reconstruct a missed or completed run's timeline. The current `/v1/health` checks AGY availability only.

## Plan

1. Add an append-only, job-scoped event store in SQLite with ordered event ID, timestamp, job ID, optional node ID, event type, and a small structured payload. Persist transitions for accepted, queued, started, worker started, activity, handoff recorded, worker completed, blocked, failed, interrupted, and job finished. Preserve existing job IDs, job API fields, and snapshots.
2. Record worker start and finish times and derive elapsed time from those timestamps. Keep queue time separate from execution time. Record adapter name, model, exit outcome, and a normalized error category. Capture token/usage data only when the CLI emits reliable values; display “unavailable” otherwise.
3. Give adapters a bounded diagnostic-event callback. Retain useful process and tool activity without storing full prompts, credentials, unbounded stdout/stderr, or entire provider transcripts. Define redaction and retention limits before persisting diagnostics.
4. Expose paginated job events and a concise run summary through the API and `queenctl`. Keep SSE for live updates, but let a reconnecting UI fetch missed persisted events. Add a timeline to Run history showing the active node, elapsed time, handoffs, errors, and available usage.
5. Extend health reporting to distinguish service readiness from each configured adapter's executable/model-discovery readiness. Do not claim provider account or quota health from executable presence alone.

## Acceptance criteria

- A completed job can be inspected later and shows ordered per-worker start/end times, durations, results, handoffs, and failure reasons.
- A live job shows its current worker and last meaningful activity; reconnecting after missed SSE messages restores the full recorded timeline.
- A provider failure and a blocked worker are visibly different. Missing usage is explicitly unknown, never zero.
- Frequent activity cannot grow the database or SSE buffers without bound, and secret-bearing output is not saved by default.
- Existing jobs remain readable after migration, with unavailable historical details labeled as such.

## Verification

- Extend the fake-CLI service tests for successful, blocked, timeout, malformed-output, and reconnect cases; assert event order, timestamps, and bounded diagnostics.
- Run `npm test` and `npm run build`.
- Run one real, low-cost chain and confirm the UI and CLI agree on its timeline. Do not run `npm run benchmark:skills` as a default check.

