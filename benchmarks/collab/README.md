# Collaboration benchmark

Real Queen jobs on real CLIs (never part of `npm test`; costs quota). One task × one arm × one repetition per job, scored against a hidden differential suite: an oracle implementation answers 160-305 generated cases per task and a solution must match every answer exactly. The stub scores near 0 (regex has a floor of about 47% because many cases expect `null` or a throw).

```sh
node benchmarks/collab/verify.mjs                       # oracles pass their own suites
node benchmarks/collab/run.mjs --out <dir> --tasks regex,sheet --arms solo-luna,flash-room-report --reps 2 --parallel 4 [--budget <tokens>]
node benchmarks/collab/summary.mjs <dir>/results.jsonl [baseline-arm]
```

Tasks: `pricing` (integer money rules), `cron` (cron next-run with `L`, `#`, macros), `sheet` (spreadsheet formulas, errors, cycles, lazy `IF`), `regex` (backtracking regex engine without native regex; oracle is the platform engine, a source scan rejects native regex use).

Arms (same work order, same weak models; Claude Code and Codex stand in for the heavy tier, Gemini Flash for the cheap tier):
`solo-haiku`, `solo-luna`, `solo-flash` (baselines: one worker does everything), `chain` / `room` (Haiku coder, Luna reviewer, Flash prober), `*-lean` (Haiku coder + Luna reviewer), `flash-chain` / `flash-room` (Flash coder + Luna reviewer that edits), `flash-room-report` (Flash coder + Luna reviewer that only reports mismatches).

Tokens come from each CLI's own usage report, kept per execution (`executions[].usage`, `job.usage`). "Smart tokens" = uncached input + output of Claude Code and Codex workers; cached input is excluded.

## Results (2026-11-04/05, two repetitions per cell unless noted)

Scores are the mean share of hidden cases passed.

| task | arm | score | smart tok | cheap tok |
|---|---|---|---|---|
| regex | solo-luna (baseline) | 89.0% | 61k | 0 |
| regex | solo-haiku | 100% | 98k | 0 |
| regex | solo-flash | 100% | 0 | 561k |
| regex | flash-chain | 100% scored, both jobs marked failed by Gemini 503 / interrupted-stream errors | 0 | 529k |
| regex | flash-room (reviewer edits) | 89.2% | 70k | 431k |
| regex | flash-room-report | 99.7% | 144k | 426k |
| regex | room-lean (Haiku + Luna) | 94.8% | 111k | 0 |
| sheet | solo-luna / solo-haiku | 96.0% / 97.0% (3 runs) | 44k / 123k | 0 |
| sheet | solo-flash | 98.3% | 0 | 429k |
| sheet | flash-room-report | 98.9% | 68k | 533k |
| sheet | room / chain (3 workers) | 98.6% / 98.9% | 135k / 168k | 364k / 452k |
| cron | all arms | 99-100% | | |
| pricing | solo-haiku | 100% (single smoke run) | | |

## What this says

- A cheap solo worker already solves these tasks (Flash 100% on regex, 98% on sheet, Haiku the same). Adding a reviewing team gains at most about one point, within the noise of two runs, and costs 2-5x the total tokens and 4-5x the time.
- A reviewer that edits the code can lose: Luna rewrote correct behaviour to its own stricter reading of the spec (`flash-room` and Luna solo fail the same cases). A reviewer that only reports mismatches (`flash-room-report`) keeps the coder's quality, but still spends 68-144k heavy tokens for no measured gain on these tasks.
- Token placement works as intended when the cheap model codes: in `flash-room-report` 75-89% of all tokens are Flash's. But heavy-tier tokens only fall below the all-heavy baseline when the reviewer is cheap to run (sheet: 68k vs Luna solo 44k is still higher).
- Reliability: Gemini returned 503 / "stream interrupted" errors that failed two otherwise-perfect jobs; Codex at high effort twice paused over 600 s and was stopped as stalled.

## Hidden-spec test (coder never sees the spec; the Owner does)

Solo workers solved every task when they had the full spec, so teams cannot beat them on quality there. The case where a team matters is when the cheap coder lacks knowledge the smart agent holds (requirements held by the Queen or the user). Arms: `blind-flash` (Gemini Flash, no spec: the floor), `flash-owner-room-h` (Flash coder starts and asks a Claude Haiku Owner that holds the spec), `flash-owner-chain-h` (the Owner writes a handoff, then Flash codes). Haiku stands in for the heavy tier. Isolated runs (see below), 3 repetitions per cell, audited for peeking, sql and sheet, all 18 jobs succeeded:

| arm | sql | sheet | all (worst run) | heavy tokens / job | cheap tokens / job |
|---|---|---|---|---|---|
| blind-flash | 94.3% | 57.4% | 75.9% (39%) | 0 | 471k |
| flash-owner-chain-h | 89.9% | 96.4% | 93.2% (72%) | 75k | 380k |
| **flash-owner-room-h** | **98.5%** | **99.1%** | **98.8% (97%)** | **42k** | 347k |

For reference, the heavy model doing the whole job itself with the full spec (solo Haiku, earlier non-isolated runs): sql about 150k heavy tokens at 99.8%, sheet 123k at 97%. So the room gives the same quality for roughly 3x fewer heavy-model tokens, with 89% of all tokens spent on the cheap model.

What this says:
- The room beats the chain handoff on both axes: +5.6 points, a much better worst case (97% vs 72%) and 44% fewer heavy tokens. The Owner's handoff is a lossy summary the coder cannot query; in a room the coder asks about exactly the rules it is unsure of (6-13 turns on the hardest runs).
- The floor matters: blind Flash varies from 39% to 98% depending on how much the visible examples reveal.
- This is the one place the benchmark favours a team. With the full spec in hand, a cheap solo worker matches it (above), so use a room for knowledge that only a teammate has.

Caveats: two tasks, three repetitions each, one model pairing (Gemini Flash + Haiku), and the Owner prompt tells the coder to ask for the full rule list first, which is a cheap way to move the spec; an Owner that withholds or a spec that does not fit a prompt would change the picture. Gemini and Codex quotas ran out during the series, so some jobs were rerun after the reset (`--retry-from`); only infrastructure failures were rerun.

## Isolation flaw found and fixed

The first hidden-spec run was contaminated: a blind worker walked up from its job record, read the benchmark's `results.jsonl` and a sibling run's `solution.js`, and adapted it (176/176 with no spec). `audit-peeking.mjs` scans Antigravity transcripts for such reads. The runner now gives every run its own random temp root, keeps Queen's data dir apart, writes finished solutions out of reach and keeps results out of any worker-visible tree. Results produced before this fix (all of m1-m7 above) were not isolated: the audit flagged probable sibling reads in a few Flash runs (blind sql and sheet runs; some solo-Flash runs are ambiguous), so treat the Flash rows in the earlier tables as upper bounds. The audit covers Antigravity only; Claude Code and Codex runs were not audited.

## Limits of this evidence

Two repetitions per cell; the tasks are solvable by a single weak model, so they cannot show a quality gain from review. Spec wording was tightened twice after early runs (sheet `""` vs empty, `IF` shape checks; cron whitespace), so the first sheet and cron runs are not comparable and are not in the table (sheet rows are from the final spec). The raw result files live in the session scratch space, not in the repo.
