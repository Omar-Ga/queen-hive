import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startService(t, root, extraEnv = {}) {
  const port = await availablePort();
  const url = `http://127.0.0.1:${port}`;
  const service = spawn(process.execPath, [path.join(repoRoot, 'src/service.js'), '--dev'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      QUEEN_PORT: String(port),
      QUEEN_DATA_DIR: path.join(root, 'state'),
      QUEEN_PROJECT_ROOT: path.join(root, 'ordinary-folder'),
      QUEEN_AGY_PATH: path.join(root, 'fake-agy.mjs'),
      QUEEN_CODEX_PATH: path.join(root, 'fake-codex.mjs'),
      QUEEN_OPENCODE_PATH: path.join(root, 'fake-opencode.mjs'),
      QUEEN_CLAUDE_PATH: path.join(root, 'no-claude'),
      QUEEN_PRINT_TIMEOUT: '10s',
      CAPTURE_DIR: path.join(root, 'capture'),
      QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  service.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  service.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  const stop = async () => {
    if (service.exitCode !== null) return;
    service.kill('SIGTERM');
    await Promise.race([once(service, 'exit'), new Promise((resolve) => setTimeout(resolve, 5000))]);
  };
  t.after(stop);
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${url}/v1/health`)).ok) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.match(output, /Queen service listening/, output);
  const token = (await readFile(path.join(root, 'state', 'service.token'), 'utf8')).trim();
  const request = async (route, options = {}) => {
    const response = await fetch(`${url}${route}`, {
      ...options,
      headers: { authorization: `Bearer ${token}`, ...options.headers },
    });
    return { response, body: await response.json() };
  };
  return { service, stop, url, request };
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-after-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    mkdir(path.join(root, 'ordinary-folder'), { recursive: true }),
    mkdir(path.join(root, 'second-target'), { recursive: true }),
    mkdir(path.join(root, 'capture'), { recursive: true }),
    mkdir(path.join(root, 'state'), { recursive: true }),
  ]);
  const agy = `#!/usr/bin/env node
if (process.argv.slice(2).includes('models')) {
  console.log('gemini-3.8-flash-low\\tGemini 3.8 Flash (Low)');
  process.exit(0);
}
import { appendFileSync } from 'node:fs';
let input = '';
for await (const chunk of process.stdin) input += chunk;
const prompt = JSON.parse(input.trim()).message.content;
const execution = { cli: 'agy', prompt, args: process.argv.slice(2), cwd: process.cwd() };
appendFileSync(process.env.CAPTURE_DIR + '/executions.jsonl', JSON.stringify(execution) + '\\n');
if (process.env.AGY_FAIL) process.exit(19);
if (process.env.AGY_DELAY_MS) { await new Promise((resolve) => setTimeout(resolve, Number(process.env.AGY_DELAY_MS))); }
const result = { status: 'completed', result: 'AGY task verified.', handoff: 'AGY-HANDOFF-PAYLOAD' };
console.log(JSON.stringify({ event: 'result', result: { result: { status: 'SUCCESS', denied_actions: [], structured_output: result } } }));
`;
  const codex = `#!/usr/bin/env node
if (process.argv.includes('debug') && process.argv.includes('models')) {
  console.log(JSON.stringify({ models: [ { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'medium' }] } ] }));
  process.exit(0);
}
import { appendFileSync } from 'node:fs';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const execution = { cli: 'codex', prompt, args: process.argv.slice(2), cwd: process.cwd() };
appendFileSync(process.env.CAPTURE_DIR + '/executions.jsonl', JSON.stringify(execution) + '\\n');
const result = { status: 'completed', result: 'Codex task verified.', handoff: 'CODEX-HANDOFF-PAYLOAD' };
// Real codex exec --json shapes: the result is the last agent_message.
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-' + (process.env.QUEEN_EXECUTION_ID || 'one') }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: JSON.stringify(result) } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`;
  const opencode = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
if (process.argv[2] === 'api' && process.argv[3] === 'model.list') {
  console.log(JSON.stringify({ location: { directory: process.cwd() }, data: [{ id: 'gpt-6-luna', modelID: 'gpt-6-luna', providerID: 'openai', name: 'GPT-6 Luna', enabled: true, status: 'active', variants: [] }] }));
  process.exit(0);
}
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const execution = { cli: 'opencode', prompt, args: process.argv.slice(2), cwd: process.cwd() };
appendFileSync(process.env.CAPTURE_DIR + '/executions.jsonl', JSON.stringify(execution) + '\\n');
console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: JSON.stringify({ status: 'completed', result: 'OpenCode task verified.', handoff: 'OPENCODE-HANDOFF' }), time: { end: Date.now() } } }));
`;
  await Promise.all([
    writeFile(path.join(root, 'fake-agy.mjs'), agy, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-codex.mjs'), codex, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-opencode.mjs'), opencode, { mode: 0o755 }),
  ]);
  const workerEnv = { QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js') };
  if (options.agyFails) workerEnv.AGY_FAIL = '1';
  if (options.agyDelayMs) workerEnv.AGY_DELAY_MS = String(options.agyDelayMs);
  if (options.maxActiveJobs !== undefined) workerEnv.QUEEN_MAX_ACTIVE_JOBS = String(options.maxActiveJobs);
  return { root, ...(await startService(t, root, workerEnv)) };
}

const TERMINAL = ['succeeded', 'failed', 'canceled', 'interrupted'];

async function waitJob(request, id) {
  for (let i = 0; i < 300; i += 1) {
    const { body } = await request(`/v1/jobs/${id}`);
    if (TERMINAL.includes(body.status)) return body;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Job did not complete.');
}

async function getDefaultWorkflowId(request) {
  const { body } = await request('/v1/workflows');
  assert.ok(body.default_id);
  return body.default_id;
}

async function saveWorkflow(request, workflowId, { nodes, edges = [], after_run = [], name = 'Test Workflow' }) {
  const { response, body } = await request(`/v1/workflows/${encodeURIComponent(workflowId)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, nodes, edges, after_run }),
  });
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.workflow;
}

function mainCodex(id = 'main', name = 'Main') {
  return { id, name, type: 'codex', model: 'gpt-6-luna', instructions: 'Do the main task.', position: { x: 100, y: 100 } };
}

function afterAgy(id, name, interval, instructions = 'Do after-run work.') {
  return { id, name, type: 'agy', model: 'gemini-3.8-flash-low', instructions, interval, position: { x: 100, y: 400 } };
}

async function submit(request, workOrder, submissionId, projectRoot = undefined) {
  const payload = { work_order: workOrder, submission_id: submissionId };
  if (projectRoot) payload.project_root = projectRoot;
  const { response, body } = await request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 202, JSON.stringify(body));
  return body;
}

async function readExecutions(root) {
  try {
    const text = (await readFile(path.join(root, 'capture', 'executions.jsonl'), 'utf8')).trim();
    if (!text) return [];
    return text.split('\n').map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

test('after-run every-3: skipped with reason, then due once with no handoff', async (t) => {
  const fx = await fixture(t);
  const wfId = await getDefaultWorkflowId(fx.request);
  await saveWorkflow(fx.request, wfId, { nodes: [mainCodex()], edges: [], after_run: [afterAgy('memo', 'Memo', 3)] });

  const job1 = await waitJob(fx.request, (await submit(fx.request, 'work order A', 'ar-every3-1')).job_id);
  assert.equal(job1.status, 'succeeded');
  assert.ok(Array.isArray(job1.after_run_runs) && job1.after_run_runs.length === 1);
  assert.equal(job1.after_run_runs[0].status, 'skipped');
  assert.match(job1.after_run_runs[0].reason, /1\/3/);
  assert.equal(job1.after_run_runs[0].interval, 3);

  const job2 = await waitJob(fx.request, (await submit(fx.request, 'work order A', 'ar-every3-2')).job_id);
  assert.equal(job2.after_run_runs[0].status, 'skipped');
  assert.match(job2.after_run_runs[0].reason, /2\/3/);

  const job3 = await waitJob(fx.request, (await submit(fx.request, 'work order A', 'ar-every3-3')).job_id);
  assert.equal(job3.status, 'succeeded');
  assert.equal(job3.after_run_runs[0].status, 'succeeded');
  assert.match(job3.after_run_runs[0].reason, /due after 3/);

  const executions = await readExecutions(fx.root);
  // 3 main (codex) + 1 after-run (agy)
  assert.equal(executions.filter((e) => e.cli === 'codex').length, 3);
  assert.equal(executions.filter((e) => e.cli === 'agy').length, 1);
  const afterExec = executions.find((e) => e.cli === 'agy');
  assert.ok(afterExec.prompt.includes('work order A'));
  assert.equal(afterExec.prompt.includes('## Predecessor handoff'), false);
  assert.equal(afterExec.prompt.includes('## Handoff instructions'), false);
  assert.equal(afterExec.prompt.includes('AGY-HANDOFF-PAYLOAD'), false);
  assert.equal(afterExec.prompt.includes('CODEX-HANDOFF-PAYLOAD'), false);
});

test('after-run counts are isolated per project and per workflow', async (t) => {
  const fx = await fixture(t);
  const wfId = await getDefaultWorkflowId(fx.request);
  await saveWorkflow(fx.request, wfId, { nodes: [mainCodex()], edges: [], after_run: [afterAgy('memo', 'Memo', 2)] });
  const secondRoot = path.join(fx.root, 'second-target');

  const a1 = await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-iso-a1')).job_id);
  assert.equal(a1.after_run_runs[0].status, 'skipped');
  const b1 = await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-iso-b1', secondRoot)).job_id);
  assert.equal(b1.after_run_runs[0].status, 'skipped');
  const a2 = await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-iso-a2')).job_id);
  assert.equal(a2.after_run_runs[0].status, 'succeeded');
  const b2 = await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-iso-b2', secondRoot)).job_id);
  assert.equal(b2.after_run_runs[0].status, 'succeeded');

  // Second workflow has an independent count on the same target.
  const { body: created } = await fx.request('/v1/workflows', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Second Flow', nodes: [mainCodex('m2', 'Main2')], edges: [], after_run: [afterAgy('memo', 'Memo', 2)] }),
  });
  assert.equal(created.workflow.after_run[0].interval, 2);
  const { response: selResp, body: selBody } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'wo', submission_id: 'ar-iso-w2-1', workflow: created.workflow.id }),
  });
  assert.equal(selResp.status, 202, JSON.stringify(selBody));
  const w2job = await waitJob(fx.request, selBody.job_id);
  assert.equal(w2job.after_run_runs[0].status, 'skipped');
});

test('multiple after-run workers with different intervals run once each when jointly due', async (t) => {
  const fx = await fixture(t);
  const wfId = await getDefaultWorkflowId(fx.request);
  await saveWorkflow(fx.request, wfId, {
    nodes: [mainCodex()],
    edges: [],
    after_run: [afterAgy('w2', 'EveryTwo', 2), afterAgy('w3', 'EveryThree', 3)],
  });
  await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-multi-1')).job_id);
  const job2 = await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-multi-2')).job_id);
  assert.equal(job2.after_run_runs.find((r) => r.id === 'w2').status, 'succeeded');
  assert.equal(job2.after_run_runs.find((r) => r.id === 'w3').status, 'skipped');
  const job3 = await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-multi-3')).job_id);
  assert.equal(job3.after_run_runs.find((r) => r.id === 'w2').status, 'skipped');
  assert.equal(job3.after_run_runs.find((r) => r.id === 'w3').status, 'succeeded');
  // 6th success: both due.
  await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-multi-4')).job_id);
  await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-multi-5')).job_id);
  const job6 = await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-multi-6')).job_id);
  const r2 = job6.after_run_runs.find((r) => r.id === 'w2');
  const r3 = job6.after_run_runs.find((r) => r.id === 'w3');
  assert.equal(r2.status, 'succeeded');
  assert.equal(r3.status, 'succeeded');
  // Display order preserved.
  assert.deepEqual(job6.after_run_runs.map((r) => r.id), ['w2', 'w3']);
  const executions = await readExecutions(fx.root);
  const agyPrompts = executions.filter((e) => e.cli === 'agy').map((e) => e.prompt);
  for (const prompt of agyPrompts) {
    assert.equal(prompt.includes('## Predecessor handoff'), false);
  }
});

test('failed after-run warns, keeps main success, and retries after next success', async (t) => {
  const fx = await fixture(t, { agyFails: true });
  const wfId = await getDefaultWorkflowId(fx.request);
  await saveWorkflow(fx.request, wfId, {
    nodes: [mainCodex()],
    edges: [],
    after_run: [afterAgy('fragile', 'Fragile', 1), afterAgy('steady', 'Steady', 1)],
  });
  const job1 = await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-fail-1')).job_id);
  assert.equal(job1.status, 'succeeded');
  assert.equal(job1.after_run_runs.find((r) => r.id === 'fragile').status, 'failed');
  assert.equal(job1.after_run_runs.find((r) => r.id === 'steady').status, 'failed');
  assert.ok((job1.after_run_warnings || []).length >= 1);

  // Restart without the failure flag; counters and retry state survive.
  await fx.stop();
  const restarted = await startService(t, fx.root, { QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js') });
  const job2 = await waitJob(restarted.request, (await (async () => {
    const { response, body } = await restarted.request('/v1/gui/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ work_order: 'wo', submission_id: 'ar-fail-2' }),
    });
    assert.equal(response.status, 202, JSON.stringify(body));
    return body;
  })()).job_id);
  assert.equal(job2.status, 'succeeded');
  assert.equal(job2.after_run_runs.find((r) => r.id === 'fragile').status, 'succeeded');
  assert.equal(job2.after_run_runs.find((r) => r.id === 'steady').status, 'succeeded');
  assert.deepEqual(job2.after_run_warnings || [], []);
});

test('queued jobs honor frozen after-run snapshot across live workflow edits', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 1200 });
  const wfId = await getDefaultWorkflowId(fx.request);
  // Main chain is AGY so the delay holds the target lock; after-run is also AGY.
  await saveWorkflow(fx.request, wfId, {
    nodes: [{ id: 'main', name: 'Main', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Main instructions ORIGINAL.', position: { x: 100, y: 100 } }],
    edges: [],
    after_run: [{ id: 'memo', name: 'Memo', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'After instructions ORIGINAL.', interval: 1, position: { x: 100, y: 400 } }],
  });
  const { body: accepted1 } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'frozen wo', submission_id: 'ar-frozen-1' }),
  });
  const { body: accepted2 } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'frozen wo', submission_id: 'ar-frozen-2' }),
  });
  // Mutate live workflow while job2 is queued behind job1's target lock.
  await saveWorkflow(fx.request, wfId, {
    nodes: [{ id: 'main', name: 'Main', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Main instructions MUTATED.', position: { x: 100, y: 100 } }],
    edges: [],
    after_run: [{ id: 'memo', name: 'Memo Renamed', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'After instructions MUTATED.', interval: 5, position: { x: 100, y: 400 } }],
    name: 'Test Workflow',
  });
  const job1 = await waitJob(fx.request, accepted1.job_id);
  const job2 = await waitJob(fx.request, accepted2.job_id);
  for (const job of [job1, job2]) {
    assert.equal(job.status, 'succeeded');
    assert.equal(job.after_run_runs[0].interval, 1);
  }
  const executions = await readExecutions(fx.root);
  const afterPrompts = executions.filter((e) => e.cli === 'agy' && e.prompt.includes('After instructions')).map((e) => e.prompt);
  assert.ok(afterPrompts.length >= 2);
  for (const prompt of afterPrompts) {
    assert.ok(prompt.includes('ORIGINAL'));
    assert.equal(prompt.includes('MUTATED'), false);
  }
});

test('restart during after-run preserves count and reports uncertain without replay', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 2500 });
  const wfId = await getDefaultWorkflowId(fx.request);
  await saveWorkflow(fx.request, wfId, { nodes: [mainCodex()], edges: [], after_run: [afterAgy('memo', 'Memo', 1)] });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'restart wo', submission_id: 'ar-restart-1' }),
  });
  // Wait until the after-run worker is actually running, then kill the service.
  let sawRunning = false;
  for (let i = 0; i < 200; i += 1) {
    const { body } = await fx.request(`/v1/jobs/${accepted.job_id}`);
    const runs = body.after_run_runs || [];
    if (runs.some((r) => r.status === 'running')) { sawRunning = true; break; }
    if (body.status === 'succeeded' && runs.length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(sawRunning, true);
  await fx.stop();
  const restarted = await startService(t, fx.root, { QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js') });
  const { body: recovered } = await restarted.request(`/v1/jobs/${accepted.job_id}`);
  assert.equal(recovered.status, 'succeeded');
  assert.equal(recovered.after_run_runs[0].status, 'uncertain');
  assert.ok((recovered.after_run_warnings || []).length >= 1);

  // Count was preserved exactly once: the next success retries (does not skip).
  const { response, body } = await restarted.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'restart wo', submission_id: 'ar-restart-2' }),
  });
  assert.equal(response.status, 202, JSON.stringify(body));
  const next = await waitJob(restarted.request, body.job_id);
  assert.equal(next.status, 'succeeded');
  assert.equal(next.after_run_runs[0].status, 'succeeded');
});

test('queued job with old interval does not clobber the reset live baseline', async (t) => {
  const fx = await fixture(t);
  const wfId = await getDefaultWorkflowId(fx.request);
  await saveWorkflow(fx.request, wfId, { nodes: [mainCodex()], edges: [], after_run: [afterAgy('memo', 'Memo', 4)] });
  // Establish count 5 with last success at 4 (job4 due under interval 4).
  for (let i = 1; i <= 5; i += 1) {
    const job = await waitJob(fx.request, (await submit(fx.request, 'wo', `ar-rebase-prior-${i}`)).job_id);
    assert.equal(job.status, 'succeeded');
  }
  // Park the dispatcher so the old-interval job stays queued across the edit.
  await fx.stop();
  const parked = await startService(t, fx.root, { QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'), QUEEN_MAX_ACTIVE_JOBS: '0' });
  const { response: qResp, body: queued } = await parked.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'wo', submission_id: 'ar-rebase-old' }),
  });
  assert.equal(qResp.status, 202, JSON.stringify(queued));
  const { body: stillQueued } = await parked.request(`/v1/jobs/${queued.job_id}`);
  assert.equal(stillQueued.status, 'queued');
  // Live interval change resets the baseline to the current count (5).
  await saveWorkflow(parked.request, wfId, { nodes: [mainCodex()], edges: [], after_run: [afterAgy('memo', 'Memo', 2)] });
  await parked.stop();
  const resumed = await startService(t, fx.root, { QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js') });
  // Old job honors its frozen interval 4: 6 - max(5, 4) = 1 < 4 → skipped.
  const oldJob = await waitJob(resumed.request, queued.job_id);
  assert.equal(oldJob.status, 'succeeded');
  assert.equal(oldJob.after_run_runs[0].interval, 4);
  assert.equal(oldJob.after_run_runs[0].status, 'skipped');
  // New job keeps the reset baseline: 7 - max(5, 4) = 2 >= 2 → due.
  const newJob = await waitJob(resumed.request, (await (async () => {
    const { response, body } = await resumed.request('/v1/gui/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ work_order: 'wo', submission_id: 'ar-rebase-new' }),
    });
    assert.equal(response.status, 202, JSON.stringify(body));
    return body;
  })()).job_id);
  assert.equal(newJob.status, 'succeeded');
  assert.equal(newJob.after_run_runs[0].interval, 2);
  assert.equal(newJob.after_run_runs[0].status, 'succeeded');
});

test('killed main phase advances no count: next job continues the sequence', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 2500 });
  const wfId = await getDefaultWorkflowId(fx.request);
  // AGY main so the delay holds the job in its main phase; interval 3.
  await saveWorkflow(fx.request, wfId, {
    nodes: [{ id: 'main', name: 'Main', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Main work.', position: { x: 100, y: 100 } }],
    edges: [],
    after_run: [afterAgy('memo', 'Memo', 3)],
  });
  const first = await waitJob(fx.request, (await submit(fx.request, 'wo', 'ar-nocount-1')).job_id);
  assert.equal(first.after_run_runs[0].status, 'skipped');
  assert.match(first.after_run_runs[0].reason, /1\/3/);
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'wo', submission_id: 'ar-nocount-2' }),
  });
  // Wait until the main worker is running (no after-run record yet), then kill.
  let sawMainRunning = false;
  for (let i = 0; i < 200; i += 1) {
    const { body } = await fx.request(`/v1/jobs/${accepted.job_id}`);
    if ((body.node_runs || []).some((n) => n.status === 'running') && !body.after_run_runs) { sawMainRunning = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(sawMainRunning, true);
  await fx.stop();
  const restarted = await startService(t, fx.root, { QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js') });
  const { body: killed } = await restarted.request(`/v1/jobs/${accepted.job_id}`);
  assert.equal(killed.status, 'interrupted');
  assert.equal(killed.after_run_runs, null);
  // The killed main advanced no count: the next success is count 2 → 2/3 skipped.
  // (A leaked count would have made it count 3 → due.)
  const { response, body } = await restarted.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'wo', submission_id: 'ar-nocount-3' }),
  });
  assert.equal(response.status, 202, JSON.stringify(body));
  const next = await waitJob(restarted.request, body.job_id);
  assert.equal(next.status, 'succeeded');
  assert.equal(next.after_run_runs[0].status, 'skipped');
  assert.match(next.after_run_runs[0].reason, /2\/3/);
});
