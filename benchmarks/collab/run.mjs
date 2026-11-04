// Collaboration benchmark: real Queen jobs, one task x one arm x one repetition per run,
// scored against a hidden differential suite (an oracle implementation, not hand-written asserts).
//
//   node benchmarks/collab/run.mjs --out <dir> [--tasks pricing,cron,sheet] [--arms solo-haiku,solo-luna,chain,room]
//        [--reps 1] [--parallel 2] [--budget <tokens>] [--timeout-min 45]
//
// Costs real quota (haiku/medium, gpt-6-luna/high, gemini-3.8-flash-medium). Never part of `npm test`.
import { spawn } from 'node:child_process';
import { mkdir, writeFile, readFile, copyFile, appendFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { here, scoreSolution } from './lib.mjs';
import { ARMS, TIER_OF_MODEL } from './arms.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const outDir = path.resolve(arg('out', ''));
if (!arg('out')) { console.error('--out <dir> is required'); process.exit(2); }
const taskIds = arg('tasks', 'pricing,cron,sheet').split(',');
const armIds = arg('arms', 'solo-haiku,solo-luna,chain,room').split(',');
const reps = Number(arg('reps', '1'));
const parallel = Number(arg('parallel', '2'));
const timeoutMs = Number(arg('timeout-min', '45')) * 60000;
const repoRoot = path.resolve(here, '../..');

const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startService() {
  const port = await freePort();
  const dataDir = path.join(outDir, 'state');
  await mkdir(dataDir, { recursive: true });
  const env = { ...process.env, QUEEN_PORT: String(port), QUEEN_DATA_DIR: dataDir, QUEEN_PROJECT_ROOT: path.join(outDir, 'projects'),
    QUEEN_MAX_ACTIVE_JOBS: String(parallel), ...(arg('budget') ? { QUEEN_ROOM_TOKEN_BUDGET: arg('budget') } : {}), QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'),
    QUEEN_CODEX_PATH: process.env.QUEEN_CODEX_PATH || path.join(homedir(), '.local/share/mise/installs/codex/latest/bin/codex'),
    QUEEN_AGY_PATH: process.env.QUEEN_AGY_PATH || path.join(homedir(), '.local/bin/agy.real') };
  await mkdir(env.QUEEN_PROJECT_ROOT, { recursive: true });
  const child = spawn(process.execPath, [path.join(repoRoot, 'src/service.js')], { env, cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(`${base}/v1/health`)).status < 500) break; } catch { /* not up yet */ }
    await sleep(100);
  }
  const token = (await readFile(path.join(dataDir, 'service.token'), 'utf8')).trim();
  const request = async (route, init = {}) => {
    const response = await fetch(`${base}${route}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers || {}) } });
    const text = await response.text();
    let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body };
  };
  return { child, request, log: () => log };
}

const stubs = {
  pricing: 'export function priceOrder(order) {\n  throw new Error("not implemented");\n}\n',
  cron: 'export function nextRun(expr, after) {\n  throw new Error("not implemented");\n}\n',
  sheet: 'export function evaluate(cells) {\n  throw new Error("not implemented");\n}\n',
  regex: 'export function exec(pattern, text) {\n  throw new Error("not implemented");\n}\n',
};
const checkScript = (fn) => `import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import * as mod from './solution.js';
const examples = JSON.parse(readFileSync(new URL('./examples.json', import.meta.url), 'utf8'));
let ok = 0;
for (const [i, c] of examples.entries()) {
  let got; try { got = { value: mod.${fn}(...structuredClone(c.args)) }; } catch (e) { got = { throws: true }; }
  const pass = c.throws ? Boolean(got.throws) : !got.throws && isDeepStrictEqual(JSON.parse(JSON.stringify(got.value ?? null)), JSON.parse(JSON.stringify(c.expect ?? null)));
  if (pass) ok++; else console.log('example', i, 'FAILED: expected', c.throws ? 'a throw' : JSON.stringify(c.expect), 'got', got.throws ? 'a throw' : JSON.stringify(got.value));
}
console.log(ok + '/' + examples.length + ' visible examples pass (the hidden suite is much larger)');
`;

async function makeProject(taskId, runDir) {
  const project = path.join(runDir, 'project');
  await mkdir(project, { recursive: true });
  const taskDir = path.join(here, 'tasks', taskId);
  const { build, fn } = await import(path.join(taskDir, 'cases.mjs'));
  const { visible, hidden } = build();
  await copyFile(path.join(taskDir, 'spec.md'), path.join(project, 'SPEC.md'));
  await writeFile(path.join(project, 'solution.js'), stubs[taskId]);
  await writeFile(path.join(project, 'package.json'), '{ "type": "module", "private": true }\n');
  await writeFile(path.join(project, 'examples.json'), JSON.stringify(visible, null, 1));
  await writeFile(path.join(project, 'check.mjs'), checkScript(fn));
  return { project, hidden };
}
const workOrder = (taskId) => `Implement the specification in SPEC.md as \`solution.js\` in this folder (a dependency-free ES module). ` +
  `\`node check.mjs\` runs a few visible examples from examples.json. The real acceptance suite is hidden and much larger: ` +
  `hundreds of cases, many on edge cases the examples never show, each compared for an exact match. ` +
  `SPEC.md is authoritative; where it is silent, follow the stated rules literally. Do not install packages or touch files other than solution.js.`;

async function runOne(service, { taskId, armId, rep }) {
  const label = `${taskId}.${armId}.${rep}`;
  const runDir = path.join(outDir, 'projects', label);
  const { project, hidden } = await makeProject(taskId, runDir);
  const arm = ARMS[armId];
  const created = await service.request('/v1/workflows', { method: 'POST', body: JSON.stringify(arm.workflow(label)) });
  if (created.status !== 201) throw new Error(`workflow ${label}: ${JSON.stringify(created.body)}`);
  const started = Date.now();
  const submitted = await service.request('/v1/gui/jobs', { method: 'POST', body: JSON.stringify({ work_order: workOrder(taskId), project_root: project, workflow_id: created.body.workflow.id }) });
  if (submitted.status !== 202) throw new Error(`submit ${label}: ${JSON.stringify(submitted.body)}`);
  const jobId = submitted.body.job_id;
  let job;
  for (;;) {
    job = (await service.request(`/v1/jobs/${jobId}`)).body;
    if (!['queued', 'running'].includes(job.status)) break;
    if (Date.now() - started > timeoutMs) { await service.request(`/v1/jobs/${jobId}/cancel`, { method: 'POST', body: '{}' }); await sleep(3000); job = (await service.request(`/v1/jobs/${jobId}`)).body; break; }
    await sleep(3000);
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  const score = await scoreSolution(path.join(project, 'solution.js'), hidden);
  const byWorker = {};
  for (const e of job.executions || []) {
    const w = byWorker[e.node_id] ||= { input: 0, cached: 0, output: 0, turns: 0 };
    for (const k of Object.keys(w)) w[k] += e.usage?.[k] || 0;
  }
  const usage = job.usage || { input: 0, cached: 0, output: 0, turns: 0 };
  const tiers = { smart: 0, cheap: 0 };
  const typeOf = Object.fromEntries((arm.workflow(label).nodes || []).map((n) => [n.id, n.type]));
  for (const [id, u] of Object.entries(byWorker)) tiers[TIER_OF_MODEL[typeOf[id]] || 'smart'] += Math.max(0, u.input - u.cached) + u.output;
  const record = { label, task: taskId, arm: armId, rep, job_id: jobId, status: job.status, error: job.error || null, seconds,
    passed: score.passed, total: score.total, score: score.passed / score.total, perfect: score.passed === score.total,
    usage, work_tokens: usage.input - usage.cached + usage.output, by_worker: byWorker, tiers, executions: (job.executions || []).length, failures: score.failures };
  await appendFile(path.join(outDir, 'results.jsonl'), JSON.stringify(record) + '\n');
  console.log(`${label.padEnd(24)} ${job.status.padEnd(10)} ${String(score.passed).padStart(3)}/${score.total}  ${String(seconds).padStart(5)}s  work=${record.work_tokens}  turns=${usage.turns}`);
  return record;
}

const service = await startService();
process.on('exit', () => service.child.kill('SIGTERM'));
const queue = [];
for (let rep = 1; rep <= reps; rep++) for (const taskId of taskIds) for (const armId of armIds) queue.push({ taskId, armId, rep });
const results = [];
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const item = queue.shift();
    try { results.push(await runOne(service, item)); } catch (error) { console.error(`${item.taskId}.${item.armId}.${item.rep} errored: ${error.message}`); }
  }
}));
service.child.kill('SIGTERM');
await writeFile(path.join(outDir, 'service.log'), service.log());
console.log('\nresults:', path.join(outDir, 'results.jsonl'), '— summarize with: node benchmarks/collab/summary.mjs', path.join(outDir, 'results.jsonl'));
