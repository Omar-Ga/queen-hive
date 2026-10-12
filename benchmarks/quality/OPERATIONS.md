# Quality benchmark operations

The benchmark is opt-in. `npm test` never invokes model CLIs. Run data defaults to a durable directory under `${XDG_STATE_HOME:-~/.local/state}/queen-quality/`; preflight prints its exact path. Reuse that path for the scored run. Preflight and the scored run make real model calls.

```sh
QUALITY_RUN_DIR=/absolute/path/printed/by/preflight npm run benchmark:quality -- preflight --confirm-paid-preflight
QUALITY_RUN_DIR=/absolute/path/printed/by/preflight npm run benchmark:quality -- run --confirm-real-runs
```

Replace the example path with the exact directory printed by preflight. To continue after interruption, use that same directory:

```sh
npm run benchmark:quality -- resume /absolute/path/printed/by/preflight --confirm-real-runs
```

Resume verifies the successful preflight, frozen inputs, manifest, and exact 18-assignment map. It skips attempts with persisted results, finalizes started attempts without replaying them, and continues assignments with no invocation marker. Partial or missing usage remains unknown, so costs remain inconclusive. A persistent runner lock blocks concurrent resumes and recovers stale locks from prior system boots. Use a new directory only for a deliberately new pilot. Preflight checks installed model catalogs, exact configuration, structured results, isolated service workflow, immediate handoff delivery, role snapshots, and a tiny read/write project probe. A failed preflight blocks the scored run. It alternates arm order by repetition and runs attempts sequentially. Every attempt has a 30-minute wall-clock deadline. The runner writes immutable implementation snapshots before running the external evaluator on a disposable copy.

After the blind artifact review, write human scores and qualitative audits to `blind/score-sheet.json`. Each of the 18 entries must contain `maintainability_points` (0–10), `tests_docs_points` (0–10), evidence, a `handoff_fidelity` audit with `omitted_requirements`, `lost_discoveries`, `unsupported_claims`, and `resulting_defects` arrays, a `reviewer_quality` audit with `true_positives`, `false_positives`, and `missed_defects` arrays, and `audit_complete: true`. Include evidence in each finding. An unreviewed array is not a zero-defect result. Once all entries are complete, generate the unblinded report:

```sh
npm run benchmark:quality -- report "$QUALITY_RUN_DIR"
```

Blind review anchors (20 points total): **maintainability, 10 points**—cohesive structure (0–3), appropriately scoped and nonredundant changes (0–3), robust primitives and resource handling (0–2), interface compatibility (0–2). **Added tests and documentation, 10 points**—meaningful new regression coverage (0–6; seeded tests alone earn zero; failed tests or unsupported claims lose points), accurate concise documentation (0–4). Score maintainability from design evidence; do not deduct twice for the same behavioral defect.

Scoring combines 60 core correctness points, 20 detailed behavior/compatibility points, and the 20 blind-review points. Every core requirement must pass and the total must reach 85 for an acceptable completion. Workflow wins are task-level pilot results only: Queen must have three acceptable completions, its median score must be no more than three points below solo, and its aggregate standard API-equivalent cost interval must be strictly below solo's interval. Overlapping or incomplete cost evidence is inconclusive. Cost per acceptable completion includes failed attempts in total spend; no successes yields no finite claim.

Pricing is frozen in `pricing.json` before scored runs. Standard API-equivalent USD is primary; Muse Contributor-equivalent and actual provider-reported charges are separate. Unknown usage is never treated as zero. OpenAI cache reads/writes are partitions of input, and reasoning tokens are not added twice when included in output. Context rates use the published threshold only when request evidence supports it. OpenCode usage is read from the exact run's exported session and interpreted only for the verified CLI version.

Benchmark-only wrappers ignore Codex user configuration, disable configured Codex MCP/web/multi-agent features, disable AGY slash-command skill expansion, and use OpenCode pure mode. Prompts prohibit external skills, web, MCP, and delegation. The runner captures sanitized invocation logs and checks project snapshots for planner/reviewer edits. These controls do not provide a universal OS-level sandbox; the limitation is retained in the preflight record. Do not place credentials in task files or project contents.

Fixture verification is separate and has no model cost: `npm run benchmark:quality -- verify` (or `node benchmarks/quality/verify-fixtures.mjs`). The fixture gate confirms seeded implementations fail intended checks and hidden references pass. Three repetitions are a pilot and do not establish broad statistical superiority.
