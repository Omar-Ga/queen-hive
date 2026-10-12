// Failure-injection coverage for crashes and misbehaving workers: hard service
// kill, a second instance on the same data directory, workers that outlive
// their pipes or ignore SIGTERM at the time limit, and rejected submissions.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const TERMINAL = ['succeeded', 'failed', 'canceled', 'interrupted'];

const fakeAgy = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
let input = '';
for await (const chunk of process.stdin) input += chunk;
const mode = process.env.FAKE_MODE || '';
const seconds = Number(process.env.FAKE_SECONDS || 20);
appendFileSync(process.env.CAPTURE_DIR + '/pids.txt', process.pid + '\\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = () => console.log(JSON.stringify({ event: 'result', conversation_id: 'c-' + process.pid,
  result: { status: 'SUCCESS', structured_output: { status: 'completed', result: 'done', handoff: 'h' } } }));
if (mode === 'slow') { await sleep(seconds * 1000); emit(); }
else if (mode === 'hold-stdout') {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, ' + seconds * 1000 + ')'], { stdio: ['ignore', 'inherit', 'inherit'] });
  appendFileSync(process.env.CAPTURE_DIR + '/pids.txt', child.pid + '\\n');
  child.unref(); emit(); process.exit(0);
} else if (mode === 'ignore-term') { process.on('SIGTERM', () => {}); await sleep(seconds * 1000); emit(); }
else if (mode === 'silent') { await sleep(seconds * 1000); emit(); }
else if (mode === 'forgets-report') {
  const conversation = 'conv-fixed';
  console.log(JSON.stringify({ event: 'init', conversation_id: conversation }));
  if (process.argv.includes('--conversation')) {
    const { execFileSync } = await import('node:child_process');
    execFileSync(process.execPath, [process.env.QUEENCTL_PATH, 'complete', 'Report delivered after reminder.'], { env: process.env, stdio: 'ignore' });
  }
  console.log(JSON.stringify({ event: 'result', conversation_id: conversation, result: { status: 'SUCCESS', response: 'ACCEPT: everything checks out.' } }));
}
else if (mode === 'flaky' || mode === 'flaky-no-session') {
  const { existsSync, writeFileSync } = await import('node:fs');
  const marker = process.env.CAPTURE_DIR + '/flaky-ran';
  if (mode === 'flaky') console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-flaky' }));
  if (!existsSync(marker)) { writeFileSync(marker, process.argv.includes('--conversation') ? 'resumed' : 'fresh'); process.exit(7); }
  appendFileSync(process.env.CAPTURE_DIR + '/second.txt', (process.argv.includes('--conversation') ? 'resumed' : 'fresh') + '|' + (JSON.parse(input.trim()).message.content.includes('## Original work order') ? 'full-prompt' : 'note-only'));
  console.log(JSON.stringify({ event: 'result', conversation_id: mode === 'flaky' ? 'conv-flaky' : 'c-' + process.pid, result: { status: 'SUCCESS', structured_output: { status: 'completed', result: 'done', handoff: 'h' } } }));
}
else if (mode === 'stderr-fail') { process.stderr.write('quota exhausted for model\\n'); process.exit(7); }
else emit();
`;

async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); await new Promise((resolve) => server.close(resolve)); return port;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-robust-'));
  for (const dir of ['target', 'capture', 'state']) await mkdir(path.join(root, dir));
  await writeFile(path.join(root, 'fake-agy.mjs'), fakeAgy);
  await chmod(path.join(root, 'fake-agy.mjs'), 0o755);
  const procs = [];
  t.after(async () => {
    const pids = (await readFile(path.join(root, 'capture', 'pids.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(Number);
    for (const pid of pids) { try { process.kill(-pid, 'SIGKILL'); } catch {} try { process.kill(pid, 'SIGKILL'); } catch {} }
    for (const proc of procs) { try { proc.kill('SIGKILL'); } catch {} }
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  });
  const start = async (env = {}, port = null) => {
    port ??= await freePort();
    const url = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [path.join(repoRoot, 'src/service.js')], {
      cwd: path.join(root, 'target'),
      env: { ...process.env, QUEEN_PORT: String(port), QUEEN_DATA_DIR: path.join(root, 'state'),
        QUEEN_PROJECT_ROOT: path.join(root, 'target'), QUEEN_AGY_PATH: path.join(root, 'fake-agy.mjs'),
        CAPTURE_DIR: path.join(root, 'capture'), QUEEN_CANCEL_KILL_GRACE_MS: '500', QUEEN_WORKER_RETRY_DELAY_MS: '50',
        QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    procs.push(proc);
    let output = '';
    proc.stdout.on('data', (chunk) => { output += chunk; }); proc.stderr.on('data', (chunk) => { output += chunk; });
    const exited = new Promise((resolve) => proc.once('exit', (code) => resolve(code)));
    for (let i = 0; i < 60 && proc.exitCode === null && proc.signalCode === null; i += 1) {
      try { if ((await fetch(`${url}/v1/health`)).ok) break; } catch {}
      await sleep(100);
    }
    const request = async (route, options = {}) => {
      const token = (await readFile(path.join(root, 'state', 'service.token'), 'utf8')).trim();
      const response = await fetch(`${url}${route}`, { ...options, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    };
    const svc = { proc, port, exited, request, output: () => output };
    svc.setWorkflow = async (skills = []) => assert.equal((await request('/v1/gui/workflow', { method: 'PUT', body: JSON.stringify({ workflow: {
      id: 'workflow-v1', name: 'One', version: 1, active: true, edges: [],
      nodes: [{ id: 'w1', name: 'Solo', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do it.', skills, position: { x: 0, y: 0 } }] } }) })).status, 200);
    svc.submit = () => request('/v1/gui/jobs', { method: 'POST', body: JSON.stringify({ work_order: '## Objective\n\ntest\n' }) });
    svc.job = async (id) => (await request(`/v1/jobs/${id}`)).body;
    svc.terminal = async (id, ms) => until(async () => { const job = await svc.job(id); return TERMINAL.includes(job.status) ? job : null; }, ms);
    return svc;
  };
  const workerPids = async () => (await readFile(path.join(root, 'capture', 'pids.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(Number);
  return { root, start, workerPids };
}

async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(50); }
  return null;
}

test('restart after a hard service kill stops the surviving worker before dispatching again', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'slow', FAKE_SECONDS: '30' });
  await a.setWorkflow();
  const first = (await a.submit()).body.job_id;
  const [workerPid] = await until(async () => { const pids = await fx.workerPids(); return pids.length ? pids : null; });
  a.proc.kill('SIGKILL'); await a.exited;
  assert.equal(alive(workerPid), true, 'detached worker survives the service crash');
  const b = await fx.start({ FAKE_MODE: 'slow', FAKE_SECONDS: '30' });
  assert.equal(await until(() => !alive(workerPid), 4000), true, 'restart must stop the surviving worker');
  const job = await b.job(first);
  assert.equal(job.status, 'interrupted');
  assert.match(job.error, /surviving worker process was stopped/);
});

test('a second service on the same data directory exits without touching running jobs', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'slow', FAKE_SECONDS: '2' });
  await a.setWorkflow();
  const id = (await a.submit()).body.job_id;
  await until(async () => (await a.job(id)).status === 'running');
  for (const port of [a.port, await freePort()]) {
    const b = await fx.start({}, port);
    assert.equal(await Promise.race([b.exited, sleep(5000).then(() => 'running')]), 1);
    assert.match(b.output(), /already running on this data directory/);
  }
  assert.equal((await a.terminal(id, 8000))?.status, 'succeeded');
});

test('a worker that exits while a descendant holds its stdout still completes', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'hold-stdout', FAKE_SECONDS: '20', QUEEN_PRINT_TIMEOUT: '6s' });
  await a.setWorkflow();
  const job = await a.terminal((await a.submit()).body.job_id, 5000);
  assert.equal(job?.status, 'succeeded');
});

test('the time limit escalates to SIGKILL for a worker that ignores SIGTERM', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'ignore-term', FAKE_SECONDS: '30', QUEEN_PRINT_TIMEOUT: '1s' });
  await a.setWorkflow();
  const job = await a.terminal((await a.submit()).body.job_id, 6000);
  assert.equal(job?.status, 'failed');
  assert.match(job.error, /time limit/);
  const [workerPid] = await fx.workerPids();
  assert.equal(await until(() => !alive(workerPid), 2000), true);
});

test('worker stderr is kept in a private execution log', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'stderr-fail' });
  await a.setWorkflow();
  const id = (await a.submit()).body.job_id;
  const job = await a.terminal(id, 5000);
  assert.equal(job?.status, 'failed');
  assert.doesNotMatch(JSON.stringify(job), /quota exhausted/, 'stderr content stays out of the job payload');
  const [execution] = await readdir(path.join(fx.root, 'state', 'jobs', id, 'executions'));
  assert.match(await readFile(path.join(fx.root, 'state', 'jobs', id, 'executions', execution, 'stderr.log'), 'utf8'), /quota exhausted/);
});

test('a rejected submission leaves no job folder behind', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start();
  const skillDir = path.join(fx.root, 'state', 'warehouse', 'skills', 'ghost');
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: ghost\ndescription: test skill\n---\nbody\n');
  await a.setWorkflow(['ghost']);
  await rm(skillDir, { recursive: true, force: true });
  assert.equal((await a.submit()).status, 400);
  assert.deepEqual(await until(async () => { const dirs = await readdir(path.join(fx.root, 'state', 'jobs')).catch(() => []); return dirs.length ? null : []; }, 2000), []);
});

test('a worker that emits nothing is stopped as stalled before the time limit', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'silent', FAKE_SECONDS: '30', QUEEN_WORKER_IDLE_TIMEOUT_MS: '1000' });
  await a.setWorkflow();
  const job = await a.terminal((await a.submit()).body.job_id, 6000);
  assert.equal(job?.status, 'failed');
  assert.match(job.error, /stopped as stalled/);
});

test('a worker that forgets its report is reminded once in the same session', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'forgets-report' });
  await a.setWorkflow();
  const job = await a.terminal((await a.submit()).body.job_id, 8000);
  assert.equal(job?.status, 'succeeded', job?.error);
  assert.equal(job.node_runs[0].result, 'Report delivered after reminder.');
  assert.equal((await fx.workerPids()).length, 2);
});

test('a worker whose process fails is rerun automatically in its own session', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'flaky' });
  await a.setWorkflow();
  const job = await a.terminal((await a.submit()).body.job_id, 8000);
  assert.equal(job?.status, 'succeeded', job?.error);
  assert.equal(job.executions[0].retries, 1);
  assert.equal(await readFile(path.join(fx.root, 'capture', 'second.txt'), 'utf8'), 'resumed|note-only');
});

test('a failed worker with no session yet is rerun from the original prompt', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'flaky-no-session' });
  await a.setWorkflow();
  const job = await a.terminal((await a.submit()).body.job_id, 8000);
  assert.equal(job?.status, 'succeeded', job?.error);
  assert.equal(await readFile(path.join(fx.root, 'capture', 'second.txt'), 'utf8'), 'fresh|full-prompt');
});

test('automatic reruns are bounded', async (t) => {
  const fx = await fixture(t);
  const a = await fx.start({ FAKE_MODE: 'stderr-fail' });
  await a.setWorkflow();
  const job = await a.terminal((await a.submit()).body.job_id, 8000);
  assert.equal(job?.status, 'failed');
  assert.equal((await fx.workerPids()).length, 2, 'one original attempt plus one rerun');
});
