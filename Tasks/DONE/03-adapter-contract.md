# 03 — Make another CLI adapter easy to add

## Goal

Give each CLI runtime one clear integration boundary so adding a fourth runtime does not require scattered special cases across service, model discovery, and UI. Distinguish a CLI adapter from the model providers that OpenCode already exposes.

## Current gap

AGY, Codex, and OpenCode execution live in `src/adapters/`, but `src/service.js` still branches on adapter names for discovery, validation, and execution. `ui/src/state/store.ts` and `ui/src/components/canvas/WorkflowCanvas.tsx` also encode the same three names and adapter-specific fields.

The current code repeats adapter IDs in worker manifest normalization, workflow validation, model discovery/cache, health reporting, job execution, and the canvas editor. OpenCode's provider selector is a model-catalog view within its CLI adapter; it is not a separate runtime.

## Plan

1. Define a small contract for each runtime's identity, label, default model, model discovery, configuration validation, and execution. Keep CLI flags, output parsing, and runtime-specific error interpretation in its adapter. Keep scheduling, cancellation, snapshots, handoffs, and persisted events in the core service.
2. Register AGY, Codex, and OpenCode in one explicit in-repository registry. Route service validation, model discovery, health reporting, and execution through it while preserving saved `type` values, worker manifests, API response shapes, and historical jobs. Do not add dynamic plugin loading.
3. Expose enough capability metadata for the existing canvas editor to build its adapter picker and common model/options controls. Preserve OpenCode's provider search and manual `provider/model` entry as a specialized model picker; avoid a general form framework for three runtimes. Reject unsupported options at save time with clear messages instead of silently dropping them.
4. Add shared adapter conformance checks for the existing runtimes: successful result, blocked result, malformed output, timeout, missing executable, activity, and usage being present or explicitly unknown. Reuse the existing fake CLI fixtures and add only cases that protect the new shared boundary. Add a fourth adapter only after a real CLI is selected.
5. Document the extension checklist and which behaviors remain core responsibilities: snapshots, scheduling, auth, handoffs, and run events.

## Planning decisions for review

- Keep the stored `type` field and current API paths for compatibility. A registry lookup replaces repeated service branching; no database migration is needed for this iteration.
- Keep capability metadata small and factual. Thinking level, variant, and model ID rules can be exposed per adapter, but the UI may retain a tailored picker where the interaction truly differs.
- A newly registered runtime should work through the service execution path without another adapter-name branch. A tailored UI picker is acceptable only for a genuinely different model-selection experience.
- Missing model discovery must remain an adapter-local error; it must not hide other runtimes or block a saved worker with a valid manually entered model.
- Preserve the Task 2 process tracking and terminal states through the shared execution boundary. Conformance must exercise cancellation/timeout cleanup for each adapter where the process behavior is shared.

## Acceptance criteria

- Existing workflows and snapshots run unchanged on all three adapters.
- A new CLI runtime needs one registration entry and an adapter module for core execution and discovery, with no new service execution branch or duplicated model-validation rule.
- OpenCode model providers remain model IDs within OpenCode unless a provider needs a distinct CLI runtime.
- Unsupported options are rejected with actionable errors; missing usage or capabilities are explicit rather than guessed.
- Existing `type` values, model choices, effort/variant selections, and saved manifests survive a service restart and UI save/reload.

## Verification

- Run existing mixed-chain and model-discovery tests plus the new adapter conformance checks.
- Run `npm test` and `npm run build`; manually save, reload, and run a workflow containing each current adapter.
