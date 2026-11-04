// Shared by the collaboration benchmark: seeded randomness and the scorer.
import { spawn } from 'node:child_process';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = path.dirname(fileURLToPath(import.meta.url));
export function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export const pick = (r, list) => list[Math.floor(r() * list.length)];
export const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));

// Runs every case against the solution in a child process (hard time limit) and
// returns { passed, total, failures: [first few] }.
export async function scoreSolution(solutionFile, cases, { limitMs = 60000 } = {}) {
  if (cases.forbid) {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(solutionFile, 'utf8').catch(() => '');
    if (new RegExp(cases.forbid).test(source)) return { passed: 0, total: cases.list.length, failures: [['forbidden construct in source']] };
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'collab-score-'));
  const casesFile = path.join(dir, 'cases.json');
  const runner = path.join(dir, 'run.mjs');
  await writeFile(casesFile, JSON.stringify(cases));
  await writeFile(runner, `
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
const cases = JSON.parse(readFileSync(${JSON.stringify(casesFile)}, 'utf8'));
const mod = await import(${JSON.stringify('file://' + solutionFile)});
const fn = mod[cases.fn] ?? mod.default;
const norm = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const out = [];
for (const c of cases.list) {
  let got;
  try { got = { value: fn(...JSON.parse(JSON.stringify(c.args))) }; } catch (e) { got = { throws: true }; }
  const ok = c.throws ? Boolean(got.throws) : !got.throws && isDeepStrictEqual(norm(got.value), norm(c.expect));
  out.push(ok ? 1 : [JSON.stringify(c.args).slice(0, 200), c.throws ? 'throws' : JSON.stringify(c.expect).slice(0, 200), got.throws ? 'throws' : JSON.stringify(got.value).slice(0, 200)]);
}
console.log(JSON.stringify(out));
`);
  try {
    const raw = await new Promise((resolve) => {
      const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', () => {});
      const timer = setTimeout(() => child.kill('SIGKILL'), limitMs);
      child.on('close', () => { clearTimeout(timer); resolve(stdout.trim().split('\n').at(-1)); });
    });
    let results; try { results = JSON.parse(raw); } catch { return { passed: 0, total: cases.list.length, failures: [['load error or timeout']] }; }
    return { passed: results.filter((x) => x === 1).length, total: results.length, failures: results.filter((x) => x !== 1).slice(0, 5) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
