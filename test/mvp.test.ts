import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { validateWorkOrder } from '../src/core.ts';

const repository = resolve(import.meta.dirname, '..');
const children: ChildProcess[] = [];
const temporaryDirectories: string[] = [];

after(() => {
  for (const child of children) child.kill('SIGTERM');
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
});

const validWorkOrder = `## Objective

Find the boundary definition.

## Acceptance Criteria

- Return the relevant file with evidence.

## Constraints

- Read only.

## Context / Artifacts

- None
`;

test('work-order validation accepts the contract and rejects malformed input', () => {
  assert.doesNotThrow(() => validateWorkOrder(validWorkOrder));
  assert.throws(() => validateWorkOrder('## Objective\n\nMissing the other sections.'));
  assert.throws(() => validateWorkOrder(validWorkOrder.replace('## Constraints', '## Extra\n\nNo.\n\n## Constraints')));
});

function fixture(): { root: string; workOrder: string } {
  const root = mkdtempSync(join(tmpdir(), 'queenctl-project-'));
  temporaryDirectories.push(root);
  mkdirSync(join(root, '.queenctl'));
  writeFileSync(join(root, '.queenctl', 'workflow.json'), JSON.stringify({
    id: 'discovery-v1',
    name: 'Discovery v1',
    version: 1,
    active: true,
    nodes: [{ id: 'discover', type: 'agy', profile: 'discovery' }],
  }));
  writeFileSync(join(root, 'boundary.txt'), 'queen -> app -> worker\n');
  const workOrder = join(root, 'work-order.md');
  writeFileSync(workOrder, validWorkOrder);
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  return { root, workOrder };
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      readFileSync(path);
      return;
    } catch {
      await delay(50);
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function startService(state: string, agyPath: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<ChildProcess> {
  const child = spawn(process.execPath, [join(repository, 'src', 'service.ts')], {
    cwd: repository,
    env: { ...process.env, ...extraEnv, QUEENCTL_STATE_DIR: state, QUEENCTL_PORT: '0', QUEENCTL_AGY_PATH: agyPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  await waitForFile(join(state, 'connection.json'));
  return child;
}

test('queenctl submits a durable discovery job through the service', async () => {
  const project = fixture();
  const state = mkdtempSync(join(tmpdir(), 'queenctl-state-'));
  temporaryDirectories.push(state);
  const fakeLog = join(state, 'fake-agy-args.json');
  const fakeAgy = join(state, 'fake-agy');
  writeFileSync(fakeAgy, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.QUEENCTL_FAKE_LOG, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({
  conversation_id: 'fresh-fake-session',
  status: 'SUCCESS',
  structured_output: {
    status: 'succeeded',
    summary: 'Found the synthetic boundary.',
    relevant_files: [{ path: 'boundary.txt', reason: 'Defines the boundary.' }],
    relationships: ['queen delegates through app'],
    evidence: [{ path: 'boundary.txt', line: 1, claim: 'Defines queen to app to worker.' }],
    validation: [],
    unresolved_questions: []
  }
}));
`);
  chmodSync(fakeAgy, 0o700);
  await startService(state, fakeAgy, { QUEENCTL_FAKE_LOG: fakeLog });

  const rejected = spawnSync(process.execPath, [join(repository, 'src', 'cli.ts'), 'submit', 'missing.md'], {
    cwd: project.root,
    env: { ...process.env, QUEENCTL_STATE_DIR: state },
    encoding: 'utf8',
  });
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /work order is not readable/);

  const submitted = spawnSync(process.execPath, [join(repository, 'src', 'cli.ts'), 'submit', project.workOrder], {
    cwd: project.root,
    env: { ...process.env, QUEENCTL_STATE_DIR: state },
    encoding: 'utf8',
  });
  assert.equal(submitted.status, 0, submitted.stderr);
  assert.match(submitted.stderr, /^queenctl: job [0-9a-f-]+ accepted\n$/);
  const result = JSON.parse(submitted.stdout);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.workflow.id, 'discovery-v1');
  assert.equal(result.worker_runs[0].model, 'gemini-3.8-flash-low');
  assert.equal(result.worker_runs[0].session_id, 'fresh-fake-session');

  const args = JSON.parse(readFileSync(fakeLog, 'utf8')) as string[];
  assert.ok(args.includes('--new-project'));
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 4), ['--model', 'gemini-3.8-flash-low', '--effort', 'low']);
  assert.ok(args.includes('--sandbox'));
  assert.ok(args.includes('--json-schema'));
  assert.ok(!args.includes('--continue'));
  assert.ok(!args.includes('--conversation'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));

  const id = result.job_id;
  const waited = spawnSync(process.execPath, [join(repository, 'src', 'cli.ts'), 'wait', id], {
    cwd: project.root,
    env: { ...process.env, QUEENCTL_STATE_DIR: state },
    encoding: 'utf8',
  });
  assert.equal(waited.status, 0, waited.stderr);
  assert.deepEqual(JSON.parse(waited.stdout), result);
  assert.ok(result.artifacts.every((path: string) => path.startsWith(state)));

  const connection = JSON.parse(readFileSync(join(state, 'connection.json'), 'utf8')) as { url: string; gui_url: string };
  const unauthorized = await fetch(connection.url);
  assert.equal(unauthorized.status, 401);

  const setup = await fetch(connection.gui_url, { redirect: 'manual' });
  assert.equal(setup.status, 303);
  assert.equal(setup.headers.get('location'), '/');
  const cookie = setup.headers.get('set-cookie')?.split(';', 1)[0];
  assert.match(cookie || '', /^queenctl_session=/);
  assert.equal((await fetch(connection.gui_url, { redirect: 'manual' })).status, 401, 'GUI bootstrap link is one-time');

  const page = await fetch(connection.url, { headers: { cookie: cookie || '' } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Queen.Worker Discovery/);
  const contextResponse = await fetch(`${connection.url}/v1/gui/context`, { headers: { cookie: cookie || '' } });
  assert.equal(contextResponse.status, 200);
  const context = await contextResponse.json();
  assert.equal(context.workflow.id, 'discovery-v1');
  assert.equal(context.workflow.nodes.length, 1);

  const malformedGuiSubmission = await fetch(`${connection.url}/v1/gui/jobs`, {
    method: 'POST',
    headers: { cookie: cookie || '', 'content-type': 'application/json', origin: connection.url },
    body: JSON.stringify({ work_order: '## Objective\n\nIncomplete' }),
  });
  assert.equal(malformedGuiSubmission.status, 400);

  const guiSubmission = await fetch(`${connection.url}/v1/gui/jobs`, {
    method: 'POST',
    headers: { cookie: cookie || '', 'content-type': 'application/json', origin: connection.url },
    body: JSON.stringify({ work_order: validWorkOrder }),
  });
  assert.equal(guiSubmission.status, 202);
  const guiJob = await guiSubmission.json() as { job_id: string };
  let guiResult: any;
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await fetch(`${connection.url}/v1/jobs/${guiJob.job_id}`, { headers: { cookie: cookie || '' } });
    guiResult = await response.json();
    if (guiResult.status === 'succeeded') break;
    await delay(25);
  }
  assert.equal(guiResult.status, 'succeeded');
});

test('live agy discovery remains opt-in and synthetic', { skip: process.env.QUEENCTL_LIVE_AGY !== '1' }, async () => {
  const project = fixture();
  const state = mkdtempSync(join(tmpdir(), 'queenctl-live-state-'));
  temporaryDirectories.push(state);
  await startService(state, 'agy');
  const submitted = spawnSync(process.execPath, [join(repository, 'src', 'cli.ts'), 'submit', project.workOrder], {
    cwd: project.root,
    env: { ...process.env, QUEENCTL_STATE_DIR: state },
    encoding: 'utf8',
    timeout: 180_000,
  });
  assert.equal(submitted.status, 0, submitted.stderr);
  assert.equal(JSON.parse(submitted.stdout).status, 'succeeded');
});
