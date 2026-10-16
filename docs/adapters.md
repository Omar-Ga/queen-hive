# Adapter contract — adding a CLI runtime

Each CLI runtime has one integration boundary: an adapter module plus one
registration entry. The core service owns everything else.

## Contract (per adapter module in `src/adapters/`)

Export an object with:

- `id` — stable stored `type` value (`/^[a-zA-Z0-9_-]+$/`, ≤100 chars).
- `metadata()` — `{ id, label, cli, origin, install, signIn, defaultModel, modelFormat: 'any'|'provider/model', supportsEffort, effortLevels, defaultEffort, supportsResume, supportsVariant, modelPicker: 'list+custom'|'provider-search' }`. Drives `GET /v1/adapters`, the canvas (labels, picker text from `origin`, thinking controls) and `queenctl doctor` (`install`, `signIn`).
- `normalizeEffort(value)` — only for adapters with `supportsEffort`: the stored thinking level in the adapter's own terms, or null. The service stores levels through `normalizeWorkerEffort(type, value)`, which uses it.
- `getCommand()` — CLI binary path (read `QUEEN_<NAME>_PATH` or `PATH` fallback).
- `listModels({ command, timeoutMs, maxBuffer, cwd, env })` — run the CLI's model-listing command and parse it. Throw an adapter-local error on failure; the service isolates it per adapter and keeps manual model entry working.
- `validate({ model, effort, variant }, workerName)` — return an error string or `null`. Reject unsupported options with actionable text (naming the worker, the option, and the correct adapter). Do not silently drop.
- `run({ command, cwd, model, effort, variant, prompt, schemaPath, getRecordedResult, timeoutMs, timeoutLabel, onActivity, onDiagnostic, onUsage, onSession, resumeSessionId, onSpawn, env })` — spawn with `detached: true`, stream kind-only activity/diagnostics, report usage when reliable, and resolve the normalized worker result `{ status: 'completed'|'blocked', result: non-empty, handoff }`. Keep CLI flags, output parsing, and runtime-specific error text here.

See `src/adapters/agy.js`, `codex.js`, `opencode.js`, and `claude.js` for the four reference implementations. AGY normalizes its `SUCCESS`/`structured_output`/`denied_actions` envelope inside its adapter; Codex resolves `model_reasoning_effort`; OpenCode parses `provider/model` IDs and `--variant`; Claude Code reads its `result` event and passes the schema text (not a path) to `--json-schema`.

For workflow executions, `getRecordedResult()` reads validated, execution-bound CLI controls. After native process, protocol, provider, and session checks pass, use `resolveWorkerCompletion` from `completion.js` to select that report over assistant text. Explicit blocked results and contradictory structured loop decisions remain failures; duplicated acceptance with differently worded evidence uses the CLI evidence. Ordinary prose and fenced text need no JSON extraction. Without a CLI control, validate the legacy structured result. With this callback supplied, AGY, Codex and Claude Code omit assistant-output schema flags; transport stream JSON remains required. After-run workers currently omit the callback and retain schema output.

## Registration

Add the adapter to `src/adapters/registry.js` (`ADAPTERS` map). No dynamic plugin loading. That one entry wires validation (`validateWorkerConfig`), stored thinking levels (`normalizeWorkerEffort`), discovery (`listAdapterModels`, cached per registered ID), health (`GET /v1/health` iterates the registry), metadata (`GET /v1/adapters`), the doctor, and execution (`runAdapterWorker`) with no new service branch. Startup errors must begin `Could not start <label>`; that phrase alone classifies them. Beyond the entry, a new adapter needs only its `FALLBACK_ADAPTERS` row in `ui/src/state/adapters.ts`, an optional `.node-pill.<id>-pill` colour in `ui/src/styles/theme.css`, its row in `scripts/check-clis.mjs`, and docs.

## Core stays in the service

Scheduling, cancellation, process-tree cleanup, snapshots (`jobs/<id>/snapshot/`), handoffs (predecessor-only), auth, persisted run events, `normalizeUsage` (unknown stays `null`), and `classifyError` categories remain in `src/service.js`. A new runtime must work through `runAdapterWorker` without another adapter-name branch.

## UI

The UI reads `GET /v1/adapters` once through `useAdapters()` (`ui/src/state/adapters.ts`, fallback: built-in four) for labels, the adapter picker and thinking controls, shown only when `supportsEffort`/`supportsVariant` is true. Components never branch on an adapter ID. OpenCode's provider search stays a specialized `provider-search` picker; do not build a general form framework. Unsupported combos are rejected server-side on save — surface the message, do not strip.

## Compatibility

Stored `type` values, worker manifests (`workers/<id>/manifest.json`), snapshots, `/v1/models` and `/v1/health` shapes, and historical jobs (including legacy discovery/coder rows) must keep working. No database migration for adapter changes.

## Verification for a new runtime

1. `PUT /v1/gui/workflow` rejects unsupported options with actionable errors; valid options save/reload across a restart.
2. `GET /v1/models` isolates the new runtime's discovery failure from the others.
3. A mixed chain containing the new runtime runs in order with predecessor-only handoffs.
4. `npm test` and `npm run build` pass.

## Native continuation and accounting

All four adapters advertise `supportsResume`. The runner supplies only the same
worker's native session ID from this job as `resumeSessionId`. `onSession({
sessionId })` reports native transport identity independently of usage. Every
observed ID must agree, including on resumed calls; changed IDs throw
`session_mismatch`, and resumed calls that never confirm identity throw
`session_unavailable`. Fresh ID-less calls remain compatible; the loop runner
requires an identity before repeating a worker. No adapter selects the most
recent session, forks a repair session, or retries a failed resume as fresh work.

Codex uses `exec --sandbox danger-full-access resume ... <id> -`; AGY replaces
`--new-project` with `--conversation <id>`; OpenCode adds `--session <id>` to
`run --standalone`; Claude Code adds `--resume <id>` to `-p`. AGY selects its thinking level through the model ID; Queen never passes
a separate AGY effort override. Legacy AGY effort fields are ignored on load
and execution. Other adapter flags remain adapter-local.

Usage carries `accounting_scope: execution|session|unknown` independently of
`scope: per-request|cumulative|unknown` (which describes sample aggregation).
Only execution-qualified usage may contribute to execution billing. Codex
`turn.completed` usage, AGY verified current-step totals and the Claude Code
`result` usage (each this invocation only, also when resumed) are execution
usage. OpenCode exports the
exact resumed session before execution and excludes those assistant message
IDs from its post-run export. Missing baseline, message IDs, or a verified
export version leaves accounting unknown. Missing token categories remain
absent; no session-total snapshots are summed across executions. The runner
retains prior execution usage and persists late cancellation usage without
changing terminal job status.
