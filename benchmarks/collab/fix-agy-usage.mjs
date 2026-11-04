// One-off: results recorded before the AGY usage fix counted its cache reads outside `input`.
// node benchmarks/collab/fix-agy-usage.mjs <results.jsonl>   (idempotent)
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2];
const rows = readFileSync(file, 'utf8').trim().split('\n').map((line) => {
  const r = JSON.parse(line);
  const agy = r.by_worker.prober;
  if (agy && !r.agy_fixed) {
    agy.input += agy.cached; r.usage.input += agy.cached;
    r.work_tokens = r.usage.input - r.usage.cached + r.usage.output;
    r.agy_fixed = true;
  }
  return JSON.stringify(r);
});
writeFileSync(file, rows.join('\n') + '\n');
