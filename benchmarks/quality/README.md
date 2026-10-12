# Queen quality benchmark fixtures

This directory contains three standalone Node.js benchmark projects. `fixture.js` materializes either a buggy starter or a hidden reference project; participants receive only the starter project. External acceptance checks and reference sources stay here, outside participant targets.

Run the fixture gate with `node benchmarks/quality/verify-fixtures.mjs`. Runner API: import `prepareFixture`, `evaluateFixture`, `visibleFiles`, and `TASK_IDS` from `fixture.js`. `prepareFixture(id, destination, {kind: 'starter'|'reference'})` creates a fresh target. `evaluateFixture(id, projectDir)` returns requirement-level checks and frozen weighted scores; it never writes into the evaluated project.

Scoring has 60 points of core checks and 20 points of detailed checks. Every core requirement is a completion gate. The remaining 20 points are reserved for blinded human review of maintainability, scoped changes, added tests, and documentation. The evaluator reports deterministic component scores plus evidence. Fixture verification checks that the starter fails expected checks, the reference passes all machine checks, and seeded public test/spec files have stable hashes.

Never copy `references/` or hidden evaluator files into a participant project. Real model runs are deliberately not launched by this fixture package.

## Long-running suites

Runner state defaults to a durable directory under `${XDG_STATE_HOME:-~/.local/state}/queen-quality/`. Preflight prints the exact directory; keep using it for the suite:

```sh
node benchmarks/quality/runner.mjs preflight --confirm-paid-preflight
export QUALITY_RUN_DIR="$HOME/.local/state/queen-quality/run-…"
node benchmarks/quality/runner.mjs run --confirm-real-runs
```

To continue after interruption, pass the printed run directory to `resume`:

```sh
node benchmarks/quality/runner.mjs resume "$QUALITY_RUN_DIR" --confirm-real-runs
```

Resume verifies the successful preflight, frozen input hashes, run manifest, and all 18 persisted assignments. It skips results already written, finalizes a started invocation without replaying it, then continues assignments with no invocation marker. Interrupted results retain whatever project and usage evidence survived; missing usage remains unknown and incomplete costs stay inconclusive. A Queen recovery without the coder's pre-review snapshot is marked as a role violation and an uncertain artifact. A runner lock blocks concurrent resumes and treats a lock from an earlier system boot as stale. Keep the run directory and `blind/` folder intact; runs without the resumable manifest and assignment map cannot be resumed. No recovery command starts models unless passed `--confirm-real-runs`.
