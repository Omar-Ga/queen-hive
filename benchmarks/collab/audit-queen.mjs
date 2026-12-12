// Peek audit from Queen's own transcript records, so it covers every CLI (Claude Code and Codex tool
// calls carry their arguments; Antigravity's do not, use audit-peeking.mjs for those).
// node benchmarks/collab/audit-queen.mjs [state-dir ...]   (default: every /tmp/qb-state-*)
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

const dirs = process.argv.length > 2 ? process.argv.slice(2) : readdirSync(tmpdir()).filter((d) => d.startsWith('qb-state-')).map((d) => path.join(tmpdir(), d));
const peek = /results\.jsonl|\/solutions\/|collab\/tasks|reference\.js|cases\.mjs/;
let flagged = 0, total = 0;
for (const dir of dirs) {
  let db;
  try { db = new DatabaseSync(path.join(dir, 'queen.sqlite'), { readOnly: true }); } catch { continue; }
  const jobs = db.prepare('SELECT job_id, project_root FROM jobs').all();
  for (const job of jobs) {
    total++;
    const own = /qb-[0-9a-f]{10}/.exec(job.project_root || '')?.[0];
    const rows = db.prepare("SELECT node_id, event_json FROM node_transcripts WHERE job_id = ? AND event_json LIKE '%\"kind\":\"tool\"%'").all(job.job_id);
    const hits = [];
    for (const row of rows) {
      const text = JSON.parse(row.event_json).content || '';
      const other = [...text.matchAll(/qb-[0-9a-f]{10}/g)].some((m) => m[0] !== own);
      if (other || peek.test(text)) hits.push(`${row.node_id}: ${text.replace(/\s+/g, ' ').slice(0, 110)}`);
    }
    if (hits.length) { flagged++; console.log(`${path.basename(dir)} ${job.job_id.slice(0, 8)} PEEK x${hits.length}: ${hits[0]}`); }
  }
}
console.log(`${flagged} of ${total} jobs flagged`);
