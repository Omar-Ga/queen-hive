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

test('CLI manages workflows through JSON files and preserves update versions', async (t) => {
  const workflow = { id: 'workflow-1', name: 'Code and Review', version: 7, nodes: [], edges: [] };
  const fx = await fixture(t, (request) => {
    if (request.route === '/v1/workflows' && request.method === 'GET') return { body: { workflows: [workflow] } };
    if (request.method === 'PUT') return { body: { workflow: { ...request.body.workflow, version: 8 } } };
    return { body: { workflow } };
  });
  const createFile = path.join(fx.root, 'workflow.json');
  const updateFile = path.join(fx.root, 'update.json');
  await writeFile(createFile, JSON.stringify(workflow));
  await writeFile(updateFile, JSON.stringify({ workflow, expected_version: 7 }));
  assert.equal((await fx.run(['workflow', 'create', createFile])).code, 0);
  assert.equal((await fx.run(['workflow', 'show', 'code and review'])).code, 0);
  const updated = await fx.run(['workflow', 'update', 'workflow-1', updateFile]);
  assert.equal(updated.code, 0, updated.stderr);
  assert.equal(JSON.parse(updated.stdout).workflow.version, 8);
  assert.equal(fx.requests.find((request) => request.method === 'PUT').body.expected_version, 7);
});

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

test('CLI handoff and loop completion bind receipts to the injected execution', async (t) => {
  const fx = await fixture(t, (request) => ({ body: { ok: true, job_id: 'job-1', node_id: 'reviewer', ...request.body } }));
  const env = { QUEEN_JOB_ID: 'job-1', QUEEN_NODE_ID: 'reviewer', QUEEN_EXECUTION_ID: 'execution-3' };
  const handoff = await fx.run(['handoff', 'Fix the boundary case', '--submission-id', 'control-repeat'], env);
  assert.equal(handoff.code, 0, handoff.stderr);
  assert.equal(JSON.parse(handoff.stdout).execution_id, 'execution-3');
  const evidenceFile = path.join(fx.root, 'evidence.md');
  await writeFile(evidenceFile, 'All specifications verified.');
  const completed = await fx.run(['loop', 'complete', '-f', evidenceFile, '--submission-id', 'control-complete'], env);
  assert.equal(completed.code, 0, completed.stderr);
  assert.deepEqual(fx.requests.map((request) => request.body), [
    { submission_id: 'control-repeat', execution_id: 'execution-3', handoff: 'Fix the boundary case' },
    { submission_id: 'control-complete', execution_id: 'execution-3', evidence: 'All specifications verified.' },
  ]);
});

test('CLI before-run decisions bind inline/file reports and enforce execution scope', async t => {
  const fx = await fixture(t, request => ({ body: { ok: true, job_id: 'job-1', node_id: 'gate', ...request.body } }));
  const env = { QUEEN_JOB_ID: 'job-1', QUEEN_NODE_ID: 'gate', QUEEN_EXECUTION_ID: 'gate-execution' };
  const continued = await fx.run(['before-run', 'continue', 'CUSTOM REPORT', '--submission-id', 'continue-id'], env);
  assert.equal(continued.code, 0, continued.stderr);
  const report = path.join(fx.root, 'stop.md'); await writeFile(report, 'CUSTOM STOP REPORT');
  const stopped = await fx.run(['before-run', 'stop', '-f', report, '--submission-id', 'stop-id'], env);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.deepEqual(fx.requests.map(r => r.body), [
    { submission_id: 'continue-id', execution_id: 'gate-execution', report: 'CUSTOM REPORT', decision: 'continue' },
    { submission_id: 'stop-id', execution_id: 'gate-execution', report: 'CUSTOM STOP REPORT', decision: 'stop' },
  ]);
  assert.ok(fx.requests.every(r => r.route === '/v1/jobs/job-1/nodes/gate/before-run-decision'));
  assert.equal((await fx.run(['before-run', 'continue', 'Report'], { ...env, QUEEN_EXECUTION_ID: '' })).code, 1);
  assert.equal((await fx.run(['before-run', 'yes', 'Report'], env)).code, 2);
  assert.equal((await fx.run(['before-run', 'continue', ' '], env)).code, 1);
  assert.equal((await fx.run(['before-run', 'stop', 'x'.repeat(20001)], env)).code, 1);
  assert.equal(fx.requests.length, 2);
});

test('CLI wait and status return stopped reports with a nonzero exit', async t => {
  const fx = await fixture(t, () => ({ body: { job_id: 'job-1', status: 'stopped', result: 'USER REPORT', error: null,
    before_run: { status: 'succeeded', decision: 'stop', result: 'USER REPORT', paths: { result: '/report.md' } } } }));
  for (const args of [['wait', 'job-1'], ['wait', 'job-1', '--quiet'], ['status', 'job-1']]) {
    const r = await fx.run(args); assert.equal(r.code, 1); const job = JSON.parse(r.stdout);
    assert.equal(job.status, 'stopped'); assert.equal(job.result, 'USER REPORT'); assert.equal(job.before_run.decision, 'stop');
  }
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
  const completed = await fx.run(['loop', 'complete', 'Verified', '--submission-id', 'uncertain-control'], {
    QUEEN_JOB_ID: 'job-1', QUEEN_NODE_ID: 'reviewer', QUEEN_EXECUTION_ID: 'execution-3',
  });
  assert.equal(completed.code, 1);
  assert.equal(completed.stdout, '');
  assert.match(completed.stderr, /Control submission ID uncertain-control/);
  assert.match(completed.stderr, /invalid receipt/);
  assert.equal(fx.requests.length, 8);
});

test('CLI complete serializes summaries, file reports and blocked status with execution scope', async (t) => {
  const fx = await fixture(t, (request) => ({ body: { ok: true, job_id: 'job-1', node_id: 'final', ...request.body } }));
  const env = { QUEEN_JOB_ID: 'job-1', QUEEN_NODE_ID: 'final', QUEEN_EXECUTION_ID: 'execution-final' };
  const report = path.join(fx.root, 'report.md');
  await writeFile(report, 'Verified details. See output/evidence.md.');
  assert.equal((await fx.run(['complete', '-f', report, '--submission-id', 'done'], env)).code, 0);
  assert.equal((await fx.run(['complete', '--blocked', 'Cannot verify.', '--submission-id', 'blocked'], env)).code, 0);
  assert.deepEqual(fx.requests.map(r => r.body), [
    { submission_id: 'done', execution_id: 'execution-final', result: 'Verified details. See output/evidence.md.', status: 'completed' },
    { submission_id: 'blocked', execution_id: 'execution-final', result: 'Cannot verify.', status: 'blocked' },
  ]);
  assert.equal(fx.requests.every(r => r.route.endsWith('/complete')), true);
  const missing = await fx.run(['complete', 'Done.'], { ...env, QUEEN_EXECUTION_ID: '' });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /requires QUEEN_EXECUTION_ID/);
  assert.equal((await fx.run(['complete', '--blocked', '--blocked', 'No.'], env)).code, 2);
  assert.equal(fx.requests.length, 2);
});

test('CLI quiet completion receipt omits history and points to durable evidence', async (t) => {
  const final = { execution_id: 'execution-final', node_id: 'final', status: 'succeeded', paths: { result: '/job/executions/final/result.md', output: '/job/executions/final/output' } };
  const fx = await fixture(t, () => ({ body: { job_id: 'job-1', status: 'succeeded', result: 'x'.repeat(4000), error: null,
    before_run: { status: 'succeeded', decision: 'continue', result: 'Ready to proceed.' },
    project_root: '/app', workspace_path: '/job', work_order: 'large brief', executions: [final], node_runs: [final] } }));
  const outcome = await fx.run(['wait', 'job-1', '--quiet']);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stderr, '');
  const receipt = JSON.parse(outcome.stdout);
  assert.equal(receipt.result.length, 600);
  assert.equal(receipt.result_truncated, true);
  assert.deepEqual(receipt.final_execution, final);
  assert.equal(receipt.project_root, '/app');
  assert.equal(receipt.workspace_path, '/job');
  assert.equal('before_run' in receipt, false);
  assert.ok(!('work_order' in receipt) && !('executions' in receipt) && !('node_runs' in receipt));
});

test('CLI rejects non-array checks before submitting', async (t) => {
  const fx = await fixture(t, () => ({ body: {} }));
  const work = path.join(fx.root, 'work-order.md');
  const checks = path.join(fx.root, 'checks.json');
  await writeFile(work, 'Implement the agreed task.');
  await writeFile(checks, 'false');
  const outcome = await fx.run(['submit', work, '--checks', checks]);
  assert.equal(outcome.code, 1);
  assert.match(outcome.stderr, /must be an array/);
  assert.equal(fx.requests.length, 0);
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
