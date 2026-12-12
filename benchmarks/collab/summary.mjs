// node benchmarks/collab/summary.mjs <results.jsonl> — per-arm table against the baseline.
import { readFile } from 'node:fs/promises';

const rows = (await readFile(process.argv[2], 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
const baseline = process.argv[3] || 'solo-luna';
// Tier of a worker's spend: the cheap tier is Gemini Flash (prober, flash-* coders, solo-flash); the rest stands in for the expensive models.
const cheap = (arm, worker) => worker === 'prober' || ((arm.includes('flash') || arm.startsWith('lunalow') || arm.startsWith('haikulow') || arm.startsWith('queen-')) && ['coder', 'solo'].includes(worker));
const work = (u) => Math.max(0, u.input - u.cached) + u.output;
for (const r of rows) { r.smart = 0; r.cheap = 0; for (const [w, u] of Object.entries(r.by_worker)) r[cheap(r.arm, w) ? 'cheap' : 'smart'] += work(u); }
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const arms = [...new Set(rows.map((r) => r.arm))];
const pad = (v, n) => String(v).padEnd(n);
function table(title, subset) {
  console.log(`\n${title}`);
  console.log(pad('arm', 12), pad('runs', 5), pad('score', 8), pad('perfect', 8), pad('ok', 4), pad('min', 6), pad('sec', 6), pad('smart tok', 11), pad('cheap tok', 10), pad('smart %', 8), pad('turns', 6), 'score/100k smart');
  for (const arm of arms) {
    const r = subset.filter((x) => x.arm === arm);
    if (!r.length) continue;
    const score = mean(r.map((x) => x.score)), work = mean(r.map((x) => x.work_tokens));
    console.log(pad(arm, 12), pad(r.length, 5), pad((score * 100).toFixed(1) + '%', 8), pad(`${r.filter((x) => x.perfect).length}/${r.length}`, 8), pad(r.filter((x) => x.status === 'succeeded').length, 4),
      pad((Math.min(...r.map((x) => x.score)) * 100).toFixed(0) + '%', 6), pad(Math.round(mean(r.map((x) => x.seconds))), 6), pad(Math.round(mean(r.map((x) => x.smart))), 11), pad(Math.round(mean(r.map((x) => x.cheap))), 10), pad(Math.round(100 * mean(r.map((x) => x.smart)) / (work || 1)) + '%', 8),
      pad(mean(r.map((x) => x.usage.turns)).toFixed(1), 6), mean(r.map((x) => x.smart)) ? ((score * 100) / (mean(r.map((x) => x.smart)) / 100000)).toFixed(1) : '-');
  }
}
table('ALL TASKS', rows);
for (const task of [...new Set(rows.map((r) => r.task))]) table(`task: ${task}`, rows.filter((r) => r.task === task));
const base = rows.filter((r) => r.arm === baseline);
if (base.length) {
  console.log(`\nvs baseline ${baseline} (tokens = uncached input + output; smart = expensive-model stand-ins):`);
  for (const arm of arms.filter((a) => a !== baseline)) {
    const r = rows.filter((x) => x.arm === arm);
    console.log(`${pad(arm, 12)} score ${((mean(r.map((x) => x.score)) - mean(base.map((x) => x.score))) * 100).toFixed(1)} pts, smart tokens x${(mean(r.map((x) => x.smart)) / (mean(base.map((x) => x.smart)) || 1)).toFixed(2)}, total tokens x${(mean(r.map((x) => x.work_tokens)) / (mean(base.map((x) => x.work_tokens)) || 1)).toFixed(2)}, time x${(mean(r.map((x) => x.seconds)) / (mean(base.map((x) => x.seconds)) || 1)).toFixed(2)}`);
  }
}
const spend = {};
for (const r of rows.filter((x) => ['chain', 'room'].includes(x.arm))) for (const [w, u] of Object.entries(r.by_worker)) { const s = spend[`${r.arm}/${w}`] ||= { work: 0, n: 0 }; s.work += u.input - u.cached + u.output; s.n++; }
if (Object.keys(spend).length) { console.log('\nwork tokens per worker (mean per run):'); for (const [k, s] of Object.entries(spend)) console.log(`  ${pad(k, 18)} ${Math.round(s.work / s.n)}`); }
