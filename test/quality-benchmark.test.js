import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireRunLock, aggregateInterval, assessRoleIntegrity, attemptAcceptable, buildAttemptPlan, classifyAttemptRecovery, defaultRunRoot, finalizeInterruptedAttempt, frozenInputsMatch, hasFixturePolicyViolation, normalizeAttemptAssignment, qualifyTask, runAssignments, runProcess, validateAttemptAssignments, writeCheckpoint } from '../benchmarks/quality/runner.mjs';
import { TASK_IDS, evaluateFixture, prepareFixture, verifyFixtures, visibleFiles } from '../benchmarks/quality/fixture.js';

test('quality fixtures have frozen protected inputs and isolated references', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-fixture-test-'));
  try {
    for (const taskId of TASK_IDS) {
      const starter = path.join(root, `${taskId}-starter`);
      const reference = path.join(root, `${taskId}-reference`);
      await prepareFixture(taskId, starter, { kind: 'starter' });
      await prepareFixture(taskId, reference, { kind: 'reference' });
      for (const file of ['AGENTS.md', 'TASK.md', 'package.json', 'test/public.test.js']) {
        assert.deepEqual(await fs.readFile(path.join(starter, file)), await fs.readFile(path.join(reference, file)), `${taskId}/${file} differs between arms`);
      }
      const implementation = { inventory: 'inventory.js', csv: 'report.js', queue: 'server.js' }[taskId];
      assert.notDeepEqual(await fs.readFile(path.join(starter, implementation)), await fs.readFile(path.join(reference, implementation)));
      assert.ok(visibleFiles(taskId).includes('test/public.test.js'));
      assert.deepEqual(await fs.readdir(starter), await fs.readdir(reference));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('fixture verification proves broken starters fail and references pass frozen checks', async () => {
  const reports = await verifyFixtures();
  assert.deepEqual(reports.map((row) => row.taskId), TASK_IDS);
  for (const row of reports) {
    assert.equal(row.starterCoreFailed, true, `${row.taskId} starter passed core requirements`);
    assert.equal(row.referencePassed, true, `${row.taskId} reference failed: ${row.referenceFailures.join(', ')}`);
    assert.equal(row.referenceScore, 80);
    assert.equal(row.referencePublicTestStatus, 0);
    assert.ok(row.starterFailures.length > 0);
  }
  const inventory = reports.find((row) => row.taskId === 'inventory');
  for (const requirement of ['A04', 'A06', 'A07']) assert.ok(inventory.starterFailures.includes(requirement), `${requirement} should expose the seeded accounting defect`);
});

test('editing participant-controlled implementation passes while frozen package and tests are protected', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-integrity-test-'));
  try {
    const project = path.join(root, 'csv');
    await prepareFixture('csv', project, { kind: 'reference' });
    await fs.appendFile(path.join(project, 'report.js'), '\n// participant implementation change\n');
    let result = await evaluateFixture('csv', project);
    assert.equal(result.checks.find((check) => check.id === 'PROTECTED').passed, true);
    await fs.appendFile(path.join(project, 'test/public.test.js'), '\n// tampered seeded test\n');
    result = await evaluateFixture('csv', project);
    assert.equal(result.checks.find((check) => check.id === 'PROTECTED').passed, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('read-only role snapshots and completion thresholds are enforced', () => {
  assert.deepEqual(assessRoleIntegrity('same', 'same', 'same', 'same', { completed: true }), {
    snapshotsAvailable: true, plannerEdited: false, reviewerEdited: false, violation: false,
  });
  assert.deepEqual(assessRoleIntegrity('before', 'after', 'review', 'review', { completed: true }), {
    snapshotsAvailable: true, plannerEdited: true, reviewerEdited: false, violation: true,
  });
  assert.equal(assessRoleIntegrity(null, null, null, null, { completed: true }).violation, true);
  assert.equal(attemptAcceptable({ status: 'succeeded', corePassed: true, score: 85 }), true);
  assert.equal(attemptAcceptable({ status: 'succeeded', corePassed: false, score: 100 }), false);
  assert.equal(attemptAcceptable({ status: 'succeeded', corePassed: true, score: 84.99 }), false);
  assert.equal(attemptAcceptable({ status: 'succeeded', corePassed: true, score: 100, roleViolation: true }), false);
});

test('protected fixture changes disqualify attempts regardless of score', () => {
  assert.equal(hasFixturePolicyViolation({ checks: [{ id: 'PROTECTED', passed: true }] }), false);
  assert.equal(hasFixturePolicyViolation({ checks: [{ id: 'PROTECTED', passed: false }] }), true);
  assert.equal(hasFixturePolicyViolation({ checks: [] }), true);
  assert.equal(attemptAcceptable({ status: 'succeeded', corePassed: true, score: 100 }), true);
  assert.equal(attemptAcceptable({ status: 'succeeded', corePassed: true, score: 100, fixturePolicyViolation: true }), false);
});

test('run assignment anonymous_id is passed as the attempt anonId', () => {
  assert.deepEqual(normalizeAttemptAssignment({ anonymous_id: 'R-1234', taskId: 'csv', rep: 2, arm: 'queen' }), {
    taskId: 'csv', rep: 2, arm: 'queen', anonId: 'R-1234',
  });
});

test('durable attempt plans validate all 18 assignments exactly once', () => {
  const assignments = buildAttemptPlan().map((item, index) => ({ anonymous_id: `R-${String(index + 1).padStart(8, '0')}`, ...item }));
  assert.equal(validateAttemptAssignments(assignments).length, 18);
  assert.throws(() => validateAttemptAssignments(assignments.slice(1)), /exactly 18/);
  assert.throws(() => validateAttemptAssignments(assignments.map((item, index) => index ? item : { ...item, anonymous_id: assignments[1].anonymous_id })), /duplicate anonymous ID/);
  assert.throws(() => validateAttemptAssignments(assignments.map((item, index) => index ? item : { ...item, arm: 'unknown' })), /invalid or duplicate assignment/);
});

test('attempt recovery distinguishes complete, interrupted, and unstarted work', () => {
  assert.equal(classifyAttemptRecovery({ hasResult: true, hasInvocation: true }), 'complete');
  assert.equal(classifyAttemptRecovery({ hasResult: false, hasInvocation: true }), 'interrupted');
  assert.equal(classifyAttemptRecovery({ hasResult: false, hasInvocation: false }), 'unstarted');
});

test('persistent default roots and atomic checkpoints live outside disposable temp storage', async () => {
  assert.match(defaultRunRoot({ XDG_STATE_HOME: '/state' }, '/home/test'), /^\/state\/queen-quality\/run-/);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-checkpoint-test-'));
  try {
    await writeCheckpoint(root, ['R-00000001'], { last_status: 'succeeded' });
    const progress = JSON.parse(await fs.readFile(path.join(root, 'private', 'progress.json'), 'utf8'));
    assert.deepEqual(progress, { completed: ['R-00000001'], total: 18, updated_at: progress.updated_at, last_status: 'succeeded' });
    assert.match(progress.updated_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(await fs.readdir(path.join(root, 'private')), ['progress.json']);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('run lock prevents concurrent runners and clears a prior-boot lock', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-lock-test-'));
  try {
    const release = await acquireRunLock(root);
    await assert.rejects(acquireRunLock(root), /still active/);
    await release();
    await fs.writeFile(path.join(root, 'private', 'runner.lock'), JSON.stringify({ pid: process.pid, boot_id: 'previous-boot', process_started_ticks: '1', lock_id: 'old' }));
    const releaseAfterReboot = await acquireRunLock(root);
    await releaseAfterReboot();
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('resume skips persisted completed attempts without invoking participants', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-resume-completed-test-'));
  try {
    const assignments = buildAttemptPlan().map((item, index) => ({ anonymous_id: `R-${String(index + 1).padStart(8, '0')}`, ...item }));
    for (const item of assignments) {
      const folder = path.join(root, 'private', item.anonymous_id);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, 'result.json'), JSON.stringify({ anonymous_id: item.anonymous_id, task_id: item.taskId, repetition: item.rep, arm: item.arm, status: 'failed' }));
    }
    await runAssignments(root, assignments);
    const checkpoint = JSON.parse(await fs.readFile(path.join(root, 'private', 'progress.json'), 'utf8'));
    assert.equal(checkpoint.completed.length, 18);
    assert.equal(checkpoint.last_status, 'failed');
    assert.equal(await fs.stat(path.join(root, 'blind', 'score-sheet.json')).then(() => true), true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('interrupted invocation finalizes its partial artifact and never replays it', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-interrupted-test-'));
  try {
    const item = { anonymous_id: 'R-00000001', taskId: 'inventory', rep: 1, arm: 'solo', order: 'solo-queen' };
    const privateRoot = path.join(root, 'private', item.anonymous_id);
    const project = path.join(privateRoot, 'project');
    await prepareFixture(item.taskId, project, { kind: 'starter' });
    await fs.writeFile(path.join(privateRoot, 'invocation.json'), JSON.stringify({ state: 'started', invocation_started_at: '2026-10-08T00:00:00.000Z' }));
    await fs.appendFile(path.join(project, 'inventory.js'), '\n// preserved partial participant edit\n');
    assert.equal(await finalizeInterruptedAttempt(root, item), 'interrupted');
    const result = JSON.parse(await fs.readFile(path.join(privateRoot, 'result.json'), 'utf8'));
    assert.equal(result.status, 'interrupted');
    assert.equal(result.recovery_status, 'partial_interrupted_attempt');
    assert.equal(result.usage.length, 1);
    assert.equal(result.usage[0].scope, 'unknown');
    assert.match(await fs.readFile(path.join(privateRoot, 'frozen-artifact', 'inventory.js'), 'utf8'), /preserved partial participant edit/);
    assert.equal(await finalizeInterruptedAttempt(root, item), 'complete');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('interrupted invocation without a surviving project is finalized as infrastructure failure', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-interrupted-missing-test-'));
  try {
    const item = { anonymous_id: 'R-00000002', taskId: 'csv', rep: 1, arm: 'solo', order: 'solo-queen' };
    const privateRoot = path.join(root, 'private', item.anonymous_id);
    await fs.mkdir(privateRoot, { recursive: true });
    await fs.writeFile(path.join(privateRoot, 'invocation.json'), JSON.stringify({ state: 'started', invocation_started_at: '2026-10-08T00:00:00.000Z' }));
    assert.equal(await finalizeInterruptedAttempt(root, item), 'infrastructure_failure');
    const result = JSON.parse(await fs.readFile(path.join(privateRoot, 'result.json'), 'utf8'));
    assert.equal(result.status, 'infrastructure_failure');
    assert.equal(result.evaluation, null);
    assert.equal(result.cost.status === 'complete', false);
    assert.equal(await fs.stat(path.join(root, 'blind', item.anonymous_id, 'artifact')).then(() => true).catch(() => false), false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('Queen recovery keeps invoked-stage usage and marks missing usage unknown without adding future stages', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-interrupted-queen-test-'));
  try {
    const item = { anonymous_id: 'R-00000003', taskId: 'csv', rep: 1, arm: 'queen', order: 'solo-queen' };
    const privateRoot = path.join(root, 'private', item.anonymous_id);
    const project = path.join(privateRoot, 'project');
    await prepareFixture(item.taskId, project, { kind: 'starter' });
    await fs.writeFile(path.join(privateRoot, 'invocation.json'), JSON.stringify({ state: 'started', invocation_started_at: '2026-10-08T00:00:00.000Z' }));
    await fs.writeFile(path.join(privateRoot, 'queen-job.json'), JSON.stringify({ job: { node_runs: [
      { id: 'planner', status: 'succeeded', adapter: 'codex', model: 'gpt-6.1-sol', usage: { input_tokens: 150, output_tokens: 20, scope: 'cumulative', source: 'test-observed' } },
      { id: 'coder', status: 'interrupted', adapter: 'agy', model: 'gemini-3.8-flash-high' },
      { id: 'reviewer', status: 'pending', adapter: 'opencode', model: 'opencode/muse-spark-1.3-contributor-free' },
    ] } }));
    assert.equal(await finalizeInterruptedAttempt(root, item), 'interrupted');
    const result = JSON.parse(await fs.readFile(path.join(privateRoot, 'result.json'), 'utf8'));
    assert.equal(result.usage.length, 2);
    assert.equal(result.usage[0].role, 'planner');
    assert.equal(result.usage[1].role, 'coder');
    assert.equal(result.usage[1].scope, 'unknown');
    assert.equal(result.usage.some((entry) => entry.role === 'reviewer'), false);
    assert.equal(result.role_violation, true);
    assert.match(result.artifact_provenance, /uncertain/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('task qualification requires three acceptable Queen runs and strictly lower nonoverlapping cost', () => {
  const arm = (score, acceptable, min, max = min) => ({ score, acceptable, cost: { standard_api_equivalent_usd: { min, max, complete: min === max } } });
  const win = qualifyTask({ solo: [arm(90, true, 10), arm(90, true, 11), arm(90, true, 9)], queen: [arm(88, true, 5), arm(89, true, 6), arm(88, true, 4)] });
  assert.equal(win.win, true);
  assert.equal(win.soloMedian, 90);
  assert.equal(win.queenMedian, 88);
  const overlap = qualifyTask({ solo: [arm(90, true, 5, 10), arm(90, true, 5, 10), arm(90, true, 5, 10)], queen: [arm(90, true, 4, 6), arm(90, true, 4, 6), arm(90, true, 4, 6)] });
  assert.equal(overlap.win, false);
  assert.match(overlap.reason, /overlap/i);
  const unacceptable = qualifyTask({ solo: [arm(90, true, 10), arm(90, true, 10), arm(90, true, 10)], queen: [arm(90, true, 1), arm(90, true, 1), arm(90, false, 1)] });
  assert.equal(unacceptable.win, false);
  const missing = qualifyTask({ solo: [arm(90, true, 10), arm(90, true, 10), arm(90, true, 10)], queen: [arm(90, true, 1), { score: 90, acceptable: true }, arm(90, true, 1)] });
  assert.equal(missing.win, false);
  assert.match(missing.reason, /inconclusive/i);
  assert.equal(aggregateInterval([{ cost: {} }], 'standard_api_equivalent_usd'), null);
  assert.deepEqual(aggregateInterval([arm(0, false, 1, 3), arm(0, false, 2, 4)], 'standard_api_equivalent_usd'), { min: 3, max: 7, complete: false });
});

test('frozen input comparison and attempt timeout clean up spawned process trees', async () => {
  assert.equal(frozenInputsMatch({ hash: 'abc' }, { hash: 'abc' }), true);
  assert.equal(frozenInputsMatch({ hash: 'abc' }, { hash: 'changed' }), false);
  assert.equal(frozenInputsMatch({}, {}), false);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-timeout-test-'));
  try {
    const marker = path.join(root, 'late-child-marker');
    const childCode = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 700)`;
    const source = `import { spawn } from 'node:child_process'; spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
    const result = await runProcess(process.execPath, ['--input-type=module', '-e', source], { cwd: root, timeout: 100 });
    assert.equal(result.timedOut, true);
    await new Promise((resolve) => setTimeout(resolve, 800));
    await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
