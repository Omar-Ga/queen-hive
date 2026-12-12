import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function fixture(t, handler) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-cli-controls-'));
  const project = path.join(root, 'project');
  await mkdir(project);
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const request = { route: req.url, method: req.method, raw, body: raw ? JSON.parse(raw) : null };
      requests.push(request);
      const outcome = await handler(request, res, requests);
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(outcome?.status || 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(outcome?.body ?? {}));
    } catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: error.message })); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  const run = (args, env = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: project, env: { ...process.env, QUEEN_URL: url, QUEEN_TOKEN: 'fake-cli-token', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { root, project, requests, run, url };
}

test('CLI exposes discovery and exact execution inspection', async (t) => {
  const fx = await fixture(t, (request) => ({ body: { route: request.route } }));
  for (const args of [['adapters'], ['models', '--adapter', 'agy', '--refresh'], ['executions', 'job-1'], ['execution', 'job-1', 'execution-2']]) {
    const outcome = await fx.run(args);
    assert.equal(outcome.code, 0, outcome.stderr);
  }
  assert.deepEqual(fx.requests.map((request) => request.route), [
    '/v1/adapters', '/v1/models?type=agy&refresh=1', '/v1/jobs/job-1/executions', '/v1/jobs/job-1/executions/execution-2',
  ]);
});

test('CLI never reports acceptance or control delivery for an invalid successful receipt', async (t) => {
  const fx = await fixture(t, () => ({ body: {} }));
  const work = path.join(fx.root, 'work-order.md');
  await writeFile(work, 'Implement the agreed task.');
  const submitted = await fx.run(['submit', work, '--submission-id', 'uncertain-submission']);
  assert.equal(submitted.code, 1);
  assert.equal(submitted.stdout, '');
  assert.match(submitted.stderr, /Submission ID uncertain-submission/);
  assert.match(submitted.stderr, /invalid receipt.*delivery is uncertain/);
  const completed = await fx.run(['complete', '--blocked', 'The API it needs does not exist.', '--submission-id', 'uncertain-control'], {
    QUEEN_JOB_ID: 'job-1', QUEEN_NODE_ID: 'coder', QUEEN_EXECUTION_ID: 'execution-3',
  });
  assert.equal(completed.code, 1);
  assert.equal(completed.stdout, '');
  assert.match(completed.stderr, /invalid receipt/);
  assert.equal(fx.requests.length, 8);
});

test('CLI submission recovers a dropped receipt without creating another job', async (t) => {
  const deliveries = [];
  const acceptedIds = new Set();
  const fx = await fixture(t, (request, res) => {
    deliveries.push(request.raw);
    acceptedIds.add(request.body.submission_id);
    if (deliveries.length === 1) { res.destroy(); return; }
    return { body: { job_id: 'job-accepted', submission_id: request.body.submission_id, project_root: request.body.project_root, status: 'queued', idempotent_replay: true } };
  });
  const work = path.join(fx.root, 'work-order.md');
  await writeFile(work, 'Implement the agreed task.\nKeep compatibility.');
  const result = await fx.run(['submit', work, '--submission-id', 'submission-stable']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).job_id, 'job-accepted');
  assert.equal(acceptedIds.size, 1);
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0], deliveries[1]);
});

test('CLI quiet wait suppresses progress and returns the final result', async (t) => {
  let polls = 0;
  const fx = await fixture(t, () => {
    polls += 1;
    return { body: { job_id: 'job-quiet', status: polls === 1 ? 'queued' : polls === 2 ? 'running' : 'succeeded', activity: `activity-${polls}`, result: polls >= 3 ? 'done' : null } };
  });
  const completed = await fx.run(['wait', 'job-quiet', '--quiet']);
  assert.equal(completed.code, 0);
  assert.equal(completed.stderr, '');
  assert.equal(polls, 3);
  assert.equal(completed.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(completed.stdout).status, 'succeeded');
  assert.equal(JSON.parse(completed.stdout).result, 'done');
});

test('CLI quiet wait preserves failed results and validates arguments', async (t) => {
  const fx = await fixture(t, () => ({ body: { job_id: 'job-failed', status: 'failed', error: 'Worker failed.' } }));
  const failed = await fx.run(['wait', '--quiet', 'job-failed']);
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr, '');
  assert.equal(JSON.parse(failed.stdout).error, 'Worker failed.');
  const requests = fx.requests.length;
  for (const args of [['wait', '--quiet'], ['wait', 'job-failed', '--quiet', '--quiet'], ['wait', 'job-failed', '--unknown']]) {
    const invalid = await fx.run(args);
    assert.equal(invalid.code, 2);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /Usage:/);
  }
  assert.equal(fx.requests.length, requests);
});

test('CLI wait survives transient polling and exhausted monitoring leaves work running', async (t) => {
  let polls = 0, exhausted = false;
  const fx = await fixture(t, (request) => {
    if (request.route === '/v1/health') return { body: { status: 'ok' } };
    polls += 1;
    if (exhausted || polls < 3) return { status: 503, body: { error: 'temporarily unavailable' } };
    return { body: { job_id: 'job-1', status: 'succeeded', result: 'done', executions: [{ execution_id: 'execution-1' }] } };
  });
  const completed = await fx.run(['wait', 'job-1']);
  assert.equal(completed.code, 0, completed.stderr);
  assert.match(completed.stderr, /Job job-1: succeeded/);
  assert.equal(JSON.parse(completed.stdout).executions[0].execution_id, 'execution-1');
  exhausted = true;
  const failed = await fx.run(['wait', 'job-1', '--quiet']);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /Monitoring job job-1 stopped.*Work may still be running/);
  assert.equal((await fetch(`${fx.url}/v1/health`)).status, 200);
  assert.equal(fx.requests.some((request) => request.method !== 'GET'), false);
});
