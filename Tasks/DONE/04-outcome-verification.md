# 04 — Separate completion from acceptance

## Goal

Tell the user whether a worker returned successfully and whether the work order's objective was independently verified. A worker's own “PASS” statement must not be the only evidence.

## Current gap

The runner checks each worker's result contract and handoff, then marks the job `succeeded`. The recent connectivity job proved the required token appeared in the final answer, but it did not independently prove that no target files changed or that the provider received the exact prompt.

## Plan

1. Add optional, explicit acceptance checks to a submission without changing the plain-text work order contract. Start with deterministic checks: required final text, expected or forbidden files, allowed changed paths, Git diff state where available, and a specified verification command in a disposable or authorized target.
2. Snapshot check definitions at submission alongside the worker chain. Record each check's expected condition, actual observation, timestamp, and pass/fail/unknown result in the run timeline. Never infer “pass” from a worker's prose.
3. Keep execution status and acceptance status separate. A chain can complete while checks fail; a check can be unknown if the necessary baseline was not captured. Explain both in the UI, CLI, and API.
4. Capture a pre-run target baseline only for checks that need it, using a bounded approach appropriate to the target. Do not silently scan or copy an entire large project. Report when the chosen baseline cannot prove a claim, including untracked or external files.
5. Start with user-specified checks and simple rules. Consider an LLM evaluator only after deterministic checks reveal a concrete need and its limitations are visible.

## Acceptance criteria

- A worker saying “PASS” does not change a failing or unknown acceptance check into a pass.
- A read-only check catches a modified target file in a disposable test project; no baseline yields “unknown,” not “pass.”
- The final run detail shows execution outcome, acceptance outcome, and direct evidence for every check.
- Existing submissions without checks continue to work and show acceptance as “not configured.”

## Verification

- Add tests for a successful check, false worker claim, changed file, missing baseline, and a verification command that fails.
- Run `npm test` and `npm run build`; exercise one disposable end-to-end run with a deliberately failing criterion.

