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

Solo workers solved every task when they had the full spec, so teams cannot beat them on quality there. The case where a team matters is when the cheap coder lacks knowledge the smart agent holds (requirements held by the Queen or the user). Arms: `blind-flash` (Gemini Flash, no spec: the floor), `flash-owner-room-h` (Flash coder starts and asks a Claude Haiku Owner that holds the spec), `flash-owner-chain-h` (the Owner writes a handoff, then Flash codes), and the reference `solo-haiku` (Haiku does everything with the full spec). Haiku stands in for the heavy tier. All runs isolated (see below), 3 repetitions per cell, audited for peeking, every job succeeded. Score = share of hidden cases passed; "heavy tokens" = uncached input + output of the Haiku worker(s).

| arm | sql | sheet | regex | mean | worst run | heavy tokens / job |
|---|---|---|---|---|---|---|
| blind-flash (floor) | 94.3% | 57.4% | 33.3% | 61.7% | 0% | 0 |
| flash-owner-chain-h | 89.9% | 96.4% | 99.5% | 95.3% | 72% | 64k (68k / 82k / 42k) |
| **flash-owner-room-h** | **98.5%** | **99.1%** | **99.8%** | **99.1%** | **97%** | **38k** (35k / 48k / 30k) |
| solo-haiku with full spec (reference) | 99.7% | 97.5% | 99.5% | 98.9% | 97% | 151k (189k / 149k / 117k) |

What this says:
- The room matches the heavy model working alone (99.1% vs 98.9%) with **4x fewer heavy-model tokens** (38k vs 151k per job); about 90% of all tokens run on the cheap model. Flash alone with no spec scores 62%.
- The room beats the chain handoff on both axes: +3.8 points on average, a much better worst case (97% vs 72%) and 41% fewer heavy tokens. The Owner's handoff is a lossy summary the coder cannot question; in a room the coder asks about exactly the rules it is unsure of.
- Regex is near the ceiling for both teams (the task is mostly known ECMAScript semantics); blind Flash's zeros there are the forbidden-native-regex rule, which only the spec states.
- The reference (Haiku, full spec) is the case where a team has nothing to add on quality: use a room for knowledge only a teammate holds.

The shipped `owner-and-coder` catalog template, used exactly as a user would get it (`queenctl workflow create --from owner-and-coder`, Flash on the Coder, Haiku on the Spec Owner, the requirements appended to the Owner's instructions), 3 tasks x 3 runs, all isolated, all 9 jobs succeeded: sql 99.7%, sheet 96.6%, regex 99.5%, mean **98.6%** (worst run 93%) at **43k heavy tokens per job** (sql 48k, sheet 53k, regex 29k), 9% of all tokens heavy. Same quality as the hand-written Owner prompt above (99.1% at 38k) and 3.5x fewer heavy tokens than Haiku alone (151k). The Owner wording written after the regex failure (list every constraint, including forbidden approaches) did not regress anything: the regex runs scored 305, 305 and 300 of 305.

Two more tasks (pricing rules and cron next-run; these are the easier ones, kept to widen the coverage), the shipped template with the Flash coder and Haiku Owner, 3 runs each, isolated and audited:

| task | blind Flash (floor) | room (shipped template) | Haiku alone with the spec | room heavy tokens / Haiku alone |
|---|---|---|---|---|
| pricing | 77.5% (worst 33%) | **100%** | 100% | 18k / 51k |
| cron | 92.1% (worst 76%) | **100%** | 100% | 19k / 70k |

On these easier tasks the room again matches the heavy model alone, at 2.8-3.6x fewer heavy tokens. Together with the sql, sheet and regex results the template has now been measured on five tasks (one blind Flash job stalled on a Gemini timeout and is infrastructure noise).

Third cheap coder, Claude Haiku at **low** effort with a Codex Luna (high) Owner, and a flaw this exposed. With the plain `coder` agent in the template the room scored only **58.0%** (alone with the spec: 99.5%, alone blind: 45.4%): in 5 of 9 runs the cheap coder never asked the Owner anything (1 turn), so it coded blind. The template now uses a `consulting-coder` agent that asks the Spec Owner for the complete requirements before writing anything and re-reads them against its code before finishing. Variants measured (3 tasks x 3 runs each, Haiku-low + Luna Owner / Flash + Haiku Owner):

| coder agent in the template | Haiku-low coder: score (worst) / heavy tokens | Flash coder: score (worst) / heavy tokens |
|---|---|---|
| plain `coder` | 58.0% (0%) / 19k | 98.6% (93%) / 43k |
| consulting, mandatory Owner check at the end | 95.1% (89%) / 114k | 97.6% (84%) / 94k |
| **consulting, check only when unsure (shipped)** | **92.6% (63%) / 35k** | **98.3% (90%) / 31k** |
| reference: coder alone with the spec | 99.5% / 0 | 99.0% (Flash, earlier) / 0 |

The mandatory end-of-job check doubles the Owner's tokens without raising the strong coder's score, so the shipped agent asks for the full requirements first and consults again only when unsure. Failure mode to remember: the room only helps if the coder consults.

A different cheap coder, Codex `gpt-6-luna` at **low** effort instead of Gemini Flash (3 tasks x 3 runs, 27 jobs, all succeeded; same Haiku Spec Owner):

| arm | sql | sheet | regex | mean | worst run | heavy tokens / job | coder tokens / job |
|---|---|---|---|---|---|---|---|
| luna-low alone, no spec (floor) | 36.6% | 13.6% | 0% | 16.7% | 0% | 0 | 35k |
| luna-low alone, full spec | 85.2% | 72.9% | 92.7% | 83.6% | 68% | 0 | 66k |
| luna-low + Haiku Owner (shipped template, room) | 98.7% | 70.6% | 87.4% | 85.6% | 48% | 19k | 67k |

With this coder the room does **not** lift quality over simply giving the coder the spec (+2 points, within noise; sheet and regex are slightly lower, sql is much higher), and its worst run is weaker (48%). Against the heavy model alone (Haiku with the full spec, 98.9% at 151k tokens) it is about 13 points lower for 8x fewer heavy tokens. So the team's quality is bounded by the coder: Gemini Flash reached 98.6% in the same template, Codex at low effort 85.6%. A room moves requirements to a cheap coder; it does not make the coder better at the task. Use a coder that solves the task when it has the spec. (The audit flagged four luna-low runs for reading a shared `/tmp/solution-edge-check.mjs` scratch file that concurrent runs of the same task wrote; it held edge-case tests, not specs or solutions.)

Can the room be made to help a weaker coder? Telling the luna-low Coder to have the Owner check the finished work against the requirements before it finishes (the Owner reads the file and reports concrete mismatches; `lunalow-checked-room`, 3 tasks x 3 runs): mean **92.0%** (worst run 81%, up from 85.6% and 48%) at **76k heavy tokens per job** (4x the unchecked room's 19k, half of Haiku alone at 151k for 98.9%). It is a tradeoff, not a free fix: verification spends the heavy model's tokens, and the coder still caps the result. For a strong coder (Flash) the unchecked template already reaches 98.6%, so add the check step only for a weaker coder.

Second pairing, a Codex (`gpt-6-luna`, high) Owner instead of Haiku, same Gemini Flash coder, 2 runs per cell (12 jobs, all isolated; one chain job was marked failed by a Gemini error after its code scored 305/305 and is counted at that score):

| arm | sql | sheet | regex | mean | worst run | heavy tokens / job |
|---|---|---|---|---|---|---|
| flash-owner-chain (Luna) | 99.5% | 91.5% | 94.8% | 95.2% | 85% | 24k |
| flash-owner-room (Luna) | 99.5% | 92.0% | 99.5% | 97.0% | 85% | 41k |
| solo-luna with full spec (reference, isolated, 3 runs) | 99.5% | 92.2% | 88.5% | 93.4% | 82% | 80k (94k / 84k / 61k) |

Both teams beat the heavy model working alone on score (Luna solo 93.4%; room 97.0%, chain 95.2%) for 1.9x (room) to 3.3x (chain) fewer heavy tokens. The pairing matters: Luna writes a compact brief, so the chain is the cheapest in heavy tokens here and the room only edges it on quality (+1.8 points, within noise at two runs). With Haiku as the Owner the room clearly won on both axes. Neither pairing shows a team losing to the heavy model on quality; which handoff style is cheapest depends on the heavy model.

Token budget under real load (`flash-owner-room-h`, `QUEEN_ROOM_TOKEN_BUDGET=20000` on teammate spend, 2-3 runs per task): the Owner's spend fell to 20-27k per job (unbudgeted: 35k sql, 48k sheet, 30k regex), at a cost that grows with the cut: sql held its score (305, 289, 303 of 305: 98% against 98.5%), sheet fell slightly (156 and 173 of 176: 93% against 99%), and one of two regex runs scored 0 because the coder was cut off before it learned the rule that native regex is forbidden (the other scored 305). A first version counted all workers' spend and never triggered, because usage lands when a turn ends and the cheap coder works in one long turn; the budget now counts what the teammates spend answering the starter. A budget this tight trades quality for tokens. Set at about 1.5x the typical Owner spend it does not: the shipped template with `QUEEN_ROOM_TOKEN_BUDGET=60000`, 3 tasks x 3 runs, scored 99.0% mean (worst run 95%, unbudgeted 98.6%) while heavy tokens per job fell from 43k to 32k (sql 28k, sheet 46k, regex 22k). Measure the Owner's spend on a few jobs (`queenctl room <job>`) and cap at roughly 1.5x it.

Caveats: three tasks, three repetitions each, one model pairing (Gemini Flash coder + Haiku Owner), and the Owner prompt invites the coder to ask for the full rule list first, an easy way to move a spec across; a spec that does not fit in an Owner prompt, or an Owner that must be interviewed, would change the picture. Gemini and Codex quotas ran out during the series, so some jobs were rerun after the reset (`--retry-from`); only infrastructure failures were rerun. Peeking is audited two ways: `audit-peeking.mjs` reads Antigravity's own logs and `audit-queen.mjs` reads Queen's transcript records (tool arguments of Claude Code and Codex); 88 jobs audited, none peeked (one false positive on a worker's own `edge-cases.mjs`).

## Isolation flaw found and fixed

The first hidden-spec run was contaminated: a blind worker walked up from its job record, read the benchmark's `results.jsonl` and a sibling run's `solution.js`, and adapted it (176/176 with no spec). `audit-peeking.mjs` scans Antigravity transcripts for such reads. The runner now gives every run its own random temp root, keeps Queen's data dir apart, writes finished solutions out of reach and keeps results out of any worker-visible tree. Results produced before this fix (the first tables above: solo, reviewer and chain/room arms) were not isolated: the audit flagged probable sibling reads in a few Flash runs (blind sql and sheet runs; some solo-Flash runs are ambiguous), so treat the Flash rows in the earlier tables as upper bounds. The audit covers Antigravity only; Claude Code and Codex runs were not audited.

## Limits of this evidence

Two repetitions per cell; the tasks are solvable by a single weak model, so they cannot show a quality gain from review. Spec wording was tightened twice after early runs (sheet `""` vs empty, `IF` shape checks; cron whitespace), so the first sheet and cron runs are not comparable and are not in the table (sheet rows are from the final spec). The raw result files live in the session scratch space, not in the repo.

## Queen-led jobs (`led`, `led-direct`)

The Queen is an automated Claude Haiku (medium) that holds the spec, writes the work order, submits, waits for the coder's report, follows up with `queenctl reply`, and closes the job. It may only use `queenctl` (never reads the project). Coder: Gemini Flash medium. Reviewer (hub/direct arms): Luna high.

- `queen-base`: Queen -> coder, no follow-up, close.
- `queen-hub`: Queen questions the coder, briefs the reviewer, relays findings to the coder (reviewer never talks to the coder).
- `queen-direct`: Queen briefs the reviewer, which sends findings straight to the coder.

One run per task and arm (the planned 3 reps were cut for time), pricing, sql, sheet and regex:

| arm | avg score | perfect | smart tokens (Queen + reviewer) |
|---|---|---|---|
| queen-base | 98.5% | 2/3 on sql/sheet/regex | ~17k |
| queen-hub | 98.9% | 1/3 | ~51k |
| queen-direct | 99.6% | 2/3 | ~95k |

Pricing: all three 160/160. All 12 runs: the Queen made zero code peeks and closed every job itself. The one "failed" run (sql queen-base, 305/305) hit an AGY output-token-limit error after delivering the work.

Reading: the Queen-led flow works end to end with real CLIs and keeps the Queen's own spend small (~4-30k tokens), reaching Owner-room quality (98.5-99.6%) without her reading code. Follow-up and review add at most ~1 point (sheet: 95.5% -> 98-99%) at 3-5x the heavy tokens; the sample is one run per cell, so differences under ~2 points are noise. Hub vs direct routing is a preference, not a quality difference here; hub is cheaper in heavy tokens, direct used more coder turns.
