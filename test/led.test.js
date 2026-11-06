import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchService, repoRoot } from '../test-support/service-harness.js';

const run = promisify(execFile);

// A Codex-shaped fake that plays Queen-led roles by QUEEN_NODE_ID. LED_FAKE picks behaviour.
// The coder starts: it reports; if the Queen writes to it, it answers. The reviewer answers.
const fakeCodex = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(2);
const id = process.env.QUEEN_NODE_ID;
appendFileSync(process.env.CAPTURE_DIR + '/turns.jsonl', JSON.stringify({ id, args, prompt }) + '\\n');
const thread = args.includes('resume') ? args[args.length - 2] : 'thread-' + id;
const emit = (event) => console.log(JSON.stringify(event));
const say = (text) => emit({ type: 'item.completed', item: { id: 'i' + Math.random(), type: 'agent_message', text } });
const q = (...a) => execFileSync(process.execPath, [process.env.QUEENCTL_PATH, ...a], { env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
emit({ type: 'thread.started', thread_id: thread });
emit({ type: 'turn.started' });
const mode = process.env.LED_FAKE || 'hub';
const fromQueen = prompt.includes('[Message from the Queen]');
const queenText = (prompt.split('[Message from the Queen]: ')[1] || '').split('\\n')[0];
if (id === 'coder' && !fromQueen) {
  let extra = '';
  if (mode === 'direct') extra = ' | reviewer said: ' + q('ask', 'reviewer', 'Is the plan ok?');
  if (mode === 'hub') { try { q('ask', 'reviewer', 'Is the plan ok?'); extra = ' | ask allowed?!'; } catch (error) { extra = ' | ask refused: ' + /Queen relays/.test(String(error.stderr)); } }
  if (mode === 'complete') { try { q('complete', 'done by me'); extra = ' | complete allowed?!'; } catch (error) { extra = ' | complete refused: ' + /Queen decides/.test(String(error.stderr)); } }
  say('Coder report: built the thing' + extra);
} else if (id === 'coder') {
  say('Coder reply to "' + queenText + '": yes, that is done now.');
} else if (id === 'reviewer') {
  if (fromQueen) say('Reviewer finding for "' + queenText + '": one bug in parse().');
  else say('Plan is fine.');
}
emit({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 } });
`;

async function setup(t, env = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'queen-led-'));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  const bin = path.join(root, 'bin'), capture = path.join(root, 'capture'), project = path.join(root, 'project');
  await mkdir(bin); await mkdir(capture); await mkdir(project);
  await writeFile(path.join(bin, 'codex'), fakeCodex); await chmod(path.join(bin, 'codex'), 0o755);
  const dataDir = path.join(root, 'state');
  const fx = await launchService(t, { env: { QUEEN_DATA_DIR: dataDir, QUEEN_PROJECT_ROOT: project,
    QUEEN_CODEX_PATH: path.join(bin, 'codex'), QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'), CAPTURE_DIR: capture, ...env } });
  const cli = async (...args) => (await run(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...args], { env: { ...process.env, QUEEN_URL: fx.url, QUEEN_DATA_DIR: dataDir } })).stdout.trim();
  const turns = async () => (await readFile(path.join(capture, 'turns.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  return { ...fx, root, project, cli, turns };
}
const worker = (id, x) => ({ id, name: id[0].toUpperCase() + id.slice(1), type: 'codex', model: 'gpt-6-luna', instructions: `You are the ${id}.`, position: { x, y: 100 } });
const workflow = (mode) => ({ name: `Led ${mode}`, mode, nodes: [worker('coder', 100), worker('reviewer', 400)], edges: [{ id: 'e1', source: 'coder', target: 'reviewer' }] });
async function submit(fx, mode) {
  const created = await fx.request('/v1/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(workflow(mode)) });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.workflow.mode, mode);
  const submitted = await fx.request('/v1/gui/jobs', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Build the thing.', project_root: fx.project, workflow_id: created.body.workflow.id }) });
  assert.equal(submitted.response.status, 202, JSON.stringify(submitted.body));
  return submitted.body.job_id;
}
async function until(fx, jobId, done) {
  let job;
  for (let i = 0; i < 400; i++) { job = (await fx.request(`/v1/jobs/${jobId}`)).body; if (done(job)) return job; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(`timed out: ${JSON.stringify({ status: job?.status, error: job?.error })}`);
}

test('Queen-led: the report reaches the Queen, she replies like a user, relays to the reviewer, then closes', async (t) => {
  const fx = await setup(t);
  const jobId = await submit(fx, 'led');
  const held = await until(fx, jobId, (job) => job.awaiting_queen || ['failed', 'succeeded'].includes(job.status));
  assert.equal(held.status, 'running', JSON.stringify(held.error));
  assert.equal(held.awaiting_queen.worker, 'coder');
  assert.match(held.awaiting_queen.report, /Coder report: built the thing \| ask refused: true/, 'in a hub job a worker cannot ask a teammate');
  // wait returns once the first worker has reported
  const waited = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.equal(waited.status, 'running'); assert.match(waited.awaiting_queen.report, /Coder report/);
  // the Queen follows up with the coder in its own session
  const answer = await fx.cli('reply', jobId, 'coder', 'did you do Y?');
  assert.equal(answer, 'Coder reply to "did you do Y?": yes, that is done now.');
  // and starts the reviewer with what to look for, which it answers; she relays findings back
  const finding = await fx.cli('reply', jobId, 'reviewer', 'check parse() for edge cases');
  assert.match(finding, /Reviewer finding for "check parse\(\) for edge cases": one bug/);
  assert.match(await fx.cli('reply', jobId, 'coder', 'reviewer found a bug in parse(), please fix'), /yes, that is done now/);
  const turns = await fx.turns();
  assert.deepEqual(turns.map((x) => x.id), ['coder', 'coder', 'reviewer', 'coder']);
  assert.match(turns[0].prompt, /Working for the Queen/); assert.match(turns[0].prompt, /do not contact teammates yourself/i);
  assert.ok(turns[1].args.includes('resume'), 'a reply continues the coder\'s own session');
  assert.doesNotMatch(turns[1].prompt, /Working for the Queen/, 'the brief is only sent on a first turn');
  assert.match(turns[2].prompt, /Working for the Queen/, 'a worker started by a reply gets the brief');
  assert.match(turns[2].prompt, /\[Message from the Queen\]: check parse\(\)/);
  const open = (await fx.request(`/v1/jobs/${jobId}`)).body;
  assert.equal(open.status, 'running'); assert.match(open.awaiting_queen.report, /one bug|yes, that is done/, 'the latest answer is the report');
  const closed = JSON.parse(await fx.cli('close', jobId, '--result', 'All good, shipped.'));
  assert.equal(closed.closing, true);
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
  assert.equal(job.result, 'All good, shipped.');
  assert.equal(job.usage.turns, 4);
  assert.ok(job.executions.every((e) => e.placement === 'room'));
});

test('Queen-led direct: workers may also ask each other', async (t) => {
  const fx = await setup(t, { LED_FAKE: 'direct' });
  const jobId = await submit(fx, 'led-direct');
  const held = await until(fx, jobId, (job) => job.awaiting_queen || ['failed', 'succeeded'].includes(job.status));
  assert.match(held.awaiting_queen.report, /reviewer said: Plan is fine\./);
  await fx.cli('close', jobId);
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'succeeded'); assert.match(job.result, /Coder report/, 'closing without a result keeps the last report');
});

test('Queen-led: workers cannot complete the job, and a forgotten job closes itself after the hold timeout', async (t) => {
  const fx = await setup(t, { LED_FAKE: 'complete', QUEEN_LED_HOLD_TIMEOUT_MS: '1500' });
  const jobId = await submit(fx, 'led');
  const held = await until(fx, jobId, (job) => job.awaiting_queen || ['failed', 'succeeded'].includes(job.status));
  assert.match(held.awaiting_queen.report, /complete refused: true/);
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'succeeded'); assert.match(job.result, /Coder report/);
});

test('Queen-led: closing as blocked fails the job; a loop edge is refused', async (t) => {
  const fx = await setup(t);
  const jobId = await submit(fx, 'led');
  await until(fx, jobId, (job) => job.awaiting_queen);
  await fx.cli('close', jobId, '--blocked', '--result', 'Not what I asked for.');
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'failed'); assert.match(job.error, /Queen closed the job as not done: Not what I asked for\./);
  const loop = { ...workflow('led'), name: 'Loop led', edges: [...workflow('led').edges, { id: 'l', source: 'reviewer', target: 'coder', kind: 'loop', criteria: 'ok' }] };
  const refused = await fx.request('/v1/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(loop) });
  assert.equal(refused.response.status, 400); assert.match(refused.body.error, /no repair loop/);
});
