import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { queenJob, releaseQueen, finalizeInterruptedAttempt, handoffWasDelivered } from '../benchmarks/quality/runner.mjs';

async function folder(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-benchmark-monitor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('benchmark polling failure preserves the accepted job and does not stop its service', async (t) => {
  const root = await folder(t);
  const child = new EventEmitter();
  let killed = false, detached = false;
  Object.assign(child, { pid: process.pid, exitCode: null, kill: () => { killed = true; }, unref: () => { detached = true; } });
  const nodes = [{ id: 'coder', type: 'agy', model: 'fake', instructions: 'implement' }];
  const service = {
    child, base: 'http://127.0.0.1:9999', state: path.join(root, 'state'),
    request: async (route, options) => {
      if (route === '/v1/gui/workflow') return { workflow: { ...JSON.parse(options.body).workflow, after_run: [] } };
      if (route === '/v1/gui/jobs') return { job_id: 'job-preserved', status: 'queued' };
      throw new Error('fetch failed');
    },
  };
  await assert.rejects(queenJob(service, { name: 'test', nodes, edges: [], workOrder: 'work', projectRoot: root, attemptRoot: root }), (error) => error.monitoringUncertain && /job-preserved/.test(error.message));
  await releaseQueen(service, root);
  const saved = JSON.parse(await readFile(path.join(root, 'monitoring-uncertainty.json'), 'utf8'));
  assert.equal(saved.job_id, 'job-preserved');
  assert.equal(saved.service_identity.pid, process.pid);
  assert.equal(killed, false);
  assert.equal(detached, true);
});

test('benchmark cleanup stops the owned service after confirmed terminal completion', async (t) => {
  const root = await folder(t);
  const child = new EventEmitter();
  let killed = false;
  Object.assign(child, {
    exitCode: null,
    kill: () => { killed = true; queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0); }); },
  });
  await releaseQueen({ child }, root);
  assert.equal(killed, true);
});

test('benchmark recovery refuses to score an invocation while its retained service may run', async (t) => {
  const root = await folder(t);
  const attemptRoot = path.join(root, 'private', 'R-00000001');
  await mkdir(attemptRoot, { recursive: true });
  await writeFile(path.join(attemptRoot, 'invocation.json'), JSON.stringify({ state: 'started' }));
  const child = { pid: process.pid, unref() {} };
  await releaseQueen({ child, activeJobId: 'job-live', base: 'http://127.0.0.1:9999', state: root }, attemptRoot);
  await assert.rejects(finalizeInterruptedAttempt(root, { anonymous_id: 'R-00000001', taskId: 'csv', rep: 1, arm: 'queen' }), /job-live.*may still be running/);
});

test('benchmark handoff audit recognizes exact file context and rejects stale or unlisted files', async (t) => {
  const root = await folder(t);
  const handoff = 'Planner specification.\n'.repeat(150);
  const file = path.join(root, 'handoff.md');
  await writeFile(file, handoff);
  const execution = { input_refs: [{ node_id: 'planner', path: file }] };
  const prompt = `Handoff excerpt:\n${handoff.slice(0, 2000)}\nRead the complete file: ${file}`;
  assert.equal(await handoffWasDelivered(prompt, handoff, execution, 'planner'), true);
  assert.equal(await handoffWasDelivered('No planner input', handoff, execution, 'planner'), false);
  assert.equal(await handoffWasDelivered(prompt, handoff, execution, 'other-worker'), false);
  await writeFile(file, 'stale planner specification');
  assert.equal(await handoffWasDelivered(prompt, handoff, execution, 'planner'), false);
});
