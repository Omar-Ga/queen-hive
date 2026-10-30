import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildBeforeRunPrompt, buildWorkerPrompt, executionPaths, prepareExecutionContext, publishExecutionOutputs } from '../src/context.js';

const worker = { id: 'coder', name: 'Coder', instructions: 'Follow the requested change.', handoff_enabled: true,
  ending_prompt: 'CUSTOM ENDING', skills: [{ id: 'a', name: 'Reader', description: 'Skill guidance', snapshotPath: '/skills/a/SKILL.md' }] };

test('before-run injection provides only position, command contract and execution context', () => {
  const configured = { id: 'gate', name: 'Custom agent', instructions: 'USER PURPOSE', skills: ['user-skill'] };
  const prompt = buildBeforeRunPrompt({ worker: configured, workOrder: 'ORIGINAL QUESTION', projectRoot: '/target', workflowPath: '/snapshot/workflow.json' });
  assert.match(prompt, /USER PURPOSE/); assert.match(prompt, /ORIGINAL QUESTION/);
  assert.match(prompt, /before-run/); assert.match(prompt, /Working directory: \/target/);
  assert.match(prompt, /Frozen workflow configuration: \/snapshot\/workflow.json/);
  assert.match(prompt, /queenctl before-run continue -f <report-file>/);
  assert.match(prompt, /queenctl before-run stop -f <report-file>/);
  assert.match(prompt, /QUEEN_JOB_ID, QUEEN_NODE_ID, and QUEEN_EXECUTION_ID/);
  assert.match(prompt, /user-skill\/SKILL.md/); assert.doesNotMatch(prompt, /undefined/);
  assert.doesNotMatch(prompt, /inspect|readiness|verify|verified|read every|Before starting the task|read the SKILL|what you changed|supporting evidence|do not modify|write supporting/i);
  const custom = buildBeforeRunPrompt({ worker: { ...configured, ending_prompt: 'USER ENDING', handoff_prompt: 'USER REPORT FORMAT' } });
  assert.match(custom, /USER ENDING/); assert.match(custom, /USER REPORT FORMAT/);
});

test('effective prompts pin required handoff paths and bound inline text', () => {
  const prompt = buildWorkerPrompt({ worker, workOrder: 'Original brief', inputs: [
    { execution_id: 'plan1', name: 'Planner', purpose: 'additional upstream context', path: '/jobs/plan1/handoff.md', handoff: 'Short summary' },
    { execution_id: 'review1', name: 'Reviewer', purpose: 'repair', path: '/jobs/review1/handoff.md', handoff: 'X'.repeat(2_000) + 'EXCLUDED-TAIL' },
  ], loop: { pass: 2, max_passes: 3, criteria: 'All acceptance criteria', is_evaluator: true, guidance: 'EXACT LOOP CONTROL' } });
  assert.match(prompt, /Original brief/);
  assert.match(prompt, /read the SKILL.md file of every skill assigned/);
  assert.match(prompt, /\/skills\/a\/SKILL.md/);
  assert.match(prompt, /Handoff file: \/jobs\/plan1\/handoff.md/);
  assert.match(prompt, /first 2,000 characters/);
  assert.match(prompt, /Required file: \/jobs\/review1\/handoff.md/);
  assert.ok(!prompt.includes('EXCLUDED-TAIL'));
  assert.ok(prompt.indexOf('CUSTOM ENDING') < prompt.indexOf('EXACT LOOP CONTROL'));
  assert.match(prompt, /handoff ONLY to repeat/);
  assert.match(prompt, /loop complete ONLY to accept/);
  assert.match(prompt, /Use the complete inline handoffs below without rereading/);
});

test('resumed prompts supply new context with authoritative references rather than full history', () => {
  const prompt = buildWorkerPrompt({ worker, workOrder: 'DO NOT INLINE OLD BRIEF', resumed: true,
    workOrderPath: '/snapshot/work-order.md', workerManifestPath: '/snapshot/manifest.json',
    inputs: [{ name: 'Reviewer', purpose: 'repair', path: '/review2/handoff.md', handoff: 'Fix this current finding' }] });
  assert.match(prompt, /\/snapshot\/work-order.md/);
  assert.match(prompt, /\/snapshot\/manifest.json/);
  assert.match(prompt, /Fix this current finding/);
  assert.ok(!prompt.includes('DO NOT INLINE OLD BRIEF'));
  assert.ok(!prompt.includes('Follow the requested change.'));
  assert.ok(!prompt.includes('## Assigned skills'));
});

test('execution files are durable, owned separately and publish fixed outputs', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'queen-context-'));
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'queen-context-project-'));
  t.after(() => Promise.all([rm(dataDir, { recursive: true, force: true }), rm(projectRoot, { recursive: true, force: true })]));
  const first = await prepareExecutionContext({ dataDir, projectRoot, jobId: 'job1', executionId: 'run1', worker, workOrder: 'Unchanged brief',
    inputs: [{ execution_id: 'plan1', path: '/plan/handoff.md', handoff: 'Only in prompt' }] });
  const second = await prepareExecutionContext({ dataDir, projectRoot, jobId: 'job1', executionId: 'run2', worker, workOrder: 'Different provided text', resumed: true });
  assert.equal(await readFile(first.paths.work_order, 'utf8'), 'Unchanged brief');
  assert.notEqual(first.paths.output, second.paths.output);
  assert.equal(first.env.QUEEN_EXECUTION_ID, 'run1');
  assert.equal(await readFile(first.paths.prompt, 'utf8'), first.prompt);
  const context = JSON.parse(await readFile(first.paths.context, 'utf8'));
  assert.equal(context.inputs[0].execution_id, 'plan1');
  assert.equal(context.inputs[0].handoff, undefined);
  assert.equal((await stat(first.paths.output)).mode & 0o777, 0o700);
  assert.equal((await stat(first.paths.prompt)).mode & 0o777, 0o600);
  await publishExecutionOutputs({ dataDir, projectRoot, jobId: 'job1', executionId: 'run1', result: 'Verified result', handoff: 'Published handoff' });
  assert.equal(await readFile(first.paths.result, 'utf8'), 'Verified result');
  assert.equal(await readFile(first.paths.handoff, 'utf8'), 'Published handoff');
  await assert.rejects(readFile(second.paths.result), /ENOENT/);
  assert.throws(() => executionPaths({ dataDir, projectRoot, jobId: '../bad', executionId: 'run1' }), /Invalid/);
});
