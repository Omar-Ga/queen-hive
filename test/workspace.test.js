import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { launchService } from '../test-support/service-harness.js';
import { ensureWorkspace, formatListing, refreshWorkspaceIndex, removeWorkspace, workspacePath } from '../src/workspace.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const post = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const tmp = async t => { const dir = await mkdtemp(path.join(os.tmpdir(), 'queen-workspace-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const gitAvailable = spawnSync('git', ['--version']).status === 0;
const worker = { id: 'coder', name: 'Coder', instructions: 'Do it.', handoff_enabled: true };

test('the workspace lives inside the project and hides itself from git', { skip: !gitAvailable }, async t => {
  const project = await tmp(t);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: project }).status, 0);
  const { dir, output } = await ensureWorkspace(project, 'job1', 'run1');
  assert.equal(dir, path.join(project, '.queen', 'jobs', 'job1'));
  assert.equal(output, path.join(dir, 'outputs', 'run1'));
  assert.equal(await readFile(path.join(project, '.queen', '.gitignore'), 'utf8'), '*\n');
  await writeFile(path.join(dir, 'notes.md'), 'scratch');
  assert.equal(spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: project, encoding: 'utf8' }).stdout, '');
  // An existing .gitignore is left alone, and IDs cannot escape the folder.
  await ensureWorkspace(project, 'job2', 'run2');
  assert.equal(await readFile(path.join(project, '.queen', '.gitignore'), 'utf8'), '*\n');
  assert.throws(() => workspacePath(project, '../escape'), /Invalid/);
});

test('files are attributed to the execution that ran since the previous look', async t => {
  const project = await tmp(t); const dataDir = await tmp(t);
  const { dir } = await ensureWorkspace(project, 'job1', 'run1');
  assert.deepEqual((await refreshWorkspaceIndex({ dataDir, projectRoot: project, jobId: 'job1', current: { executionId: 'run1', workerName: 'Planner' } })).files, {});
  await writeFile(path.join(dir, 'plan.md'), 'the plan');
  const second = (await refreshWorkspaceIndex({ dataDir, projectRoot: project, jobId: 'job1', current: { executionId: 'run2', workerName: 'Coder' } })).files;
  assert.equal(second['plan.md'].worker, 'Planner');
  await writeFile(path.join(dir, 'log.txt'), 'x'.repeat(2048));
  const third = (await refreshWorkspaceIndex({ dataDir, projectRoot: project, jobId: 'job1', current: { executionId: 'run3', workerName: 'Reviewer' } })).files;
  assert.equal(third['plan.md'].worker, 'Planner', 'an untouched file keeps its writer');
  assert.equal(third['log.txt'].worker, 'Coder');
  const listing = formatListing(third);
  assert.match(listing, /- log\.txt \(2\.0 KB, last written by Coder\)/);
  assert.match(listing, /- plan\.md \(8 B, last written by Planner\)/);
  assert.equal(formatListing({}), '(empty)');
  const many = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`f${String(i).padStart(2, '0')}.md`, { size: 1 }]));
  assert.match(formatListing(many), /and 5 more/);
});

test('a huge workspace is scanned only up to a limit and says so', async t => {
  const project = await tmp(t); const dataDir = await tmp(t);
  const { dir } = await ensureWorkspace(project, 'job1', 'run1');
  await mkdir(path.join(dir, 'deep', 'er'), { recursive: true });
  await writeFile(path.join(dir, 'top.md'), 'shallow files are listed first');
  await Promise.all(Array.from({ length: 2100 }, (_, i) => writeFile(path.join(dir, 'deep', 'er', `f${i}.txt`), 'x')));
  const { files, truncated } = await refreshWorkspaceIndex({ dataDir, projectRoot: project, jobId: 'job1', current: { executionId: 'run1', workerName: 'Coder' } });
  assert.equal(truncated, true); assert.equal(Object.keys(files).length, 2000); assert.ok(files['top.md']);
  assert.match(formatListing(files, { truncated }), /more than 2000 files; the rest are not listed/);
});

test('removing the last workspace removes .queen itself', async t => {
  const project = await tmp(t);
  await ensureWorkspace(project, 'job1', 'run1'); await ensureWorkspace(project, 'job2', 'run1');
  assert.equal(await removeWorkspace(project, 'job1'), true);
  assert.deepEqual(await readdir(path.join(project, '.queen', 'jobs')), ['job2']);
  assert.equal(await removeWorkspace(project, 'job2'), true);
  assert.deepEqual(await readdir(project), []);
  assert.equal(await removeWorkspace(project, 'job2'), false);
});

// Fake Codex: writes a note into the shared workspace, records what it saw and
// delivers through the real queenctl. The per-job token must not be able to prune.
const fake = String.raw`#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('0.159.2'); process.exit(0); }
let input = ''; for await (const chunk of process.stdin) input += chunk;
const node = process.env.QUEEN_NODE_ID;
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'session-' + process.env.QUEEN_EXECUTION_ID }));
const prune = spawnSync(process.execPath, [process.env.QUEENCTL_PATH, 'jobs', 'prune', '--older-than', '0'], { env: process.env, encoding: 'utf8' });
appendFileSync(process.env.CAPTURE + '/calls.jsonl', JSON.stringify({ node, prompt: input, cwd: process.cwd(), workspace: process.env.QUEEN_WORKSPACE_DIR, output: process.env.QUEEN_OUTPUT_DIR, pruneStatus: prune.status, pruneError: prune.stderr }) + '\n');
writeFileSync(process.env.QUEEN_WORKSPACE_DIR + '/note-' + node + '.md', 'note from ' + node);
const done = spawnSync(process.execPath, [process.env.QUEENCTL_PATH, node === 'first' ? 'handoff' : 'complete', 'REPORT ' + node], { env: process.env, encoding: 'utf8' });
if (done.status !== 0) { console.error(done.stderr); process.exit(21); }
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
`;
const member = id => ({ id, name: id, type: 'codex', model: 'test-model', instructions: 'USER PURPOSE', skills: [] });

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-workspace-svc-'));
  await mkdir(path.join(root, 'target')); await mkdir(path.join(root, 'capture'));
  await writeFile(path.join(root, 'fake-codex.mjs'), fake, { mode: 0o755 });
  const service = await launchService(t, { env: { QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: path.join(root, 'target'),
    QUEEN_CODEX_PATH: path.join(root, 'fake-codex.mjs'), QUEEN_PRINT_TIMEOUT: '10s', CAPTURE: path.join(root, 'capture'), QUEENCTL_PATH: path.join(repo, 'src/cli.js') } });
  t.after(() => rm(root, { recursive: true, force: true }));
  const { url, request } = service;
  const cli = (args, cwd = path.join(root, 'target')) => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(repo, 'src/cli.js'), ...args], { cwd, env: { ...process.env, QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: path.join(root, 'target'), QUEEN_URL: url } });
    let stdout = '', stderr = ''; proc.stdout.on('data', c => stdout += c); proc.stderr.on('data', c => stderr += c);
    proc.on('error', reject); proc.on('close', code => resolve({ code, stdout, stderr }));
  });
  const until = async id => {
    for (let i = 0; i < 400; i++) { const { body } = await request('/v1/jobs/' + id); if (!['queued', 'running'].includes(body.status)) return body; await new Promise(r => setTimeout(r, 30)); }
    assert.fail('Job did not settle: ' + service.output());
  };
  const saved = await request('/v1/workflows', post({ name: 'Pair', nodes: [member('first'), member('second')], edges: [{ source: 'first', target: 'second' }], after_run: [] }));
  assert.equal(saved.response.status, 201, JSON.stringify(saved.body));
  const submit = async (extra = {}) => request('/v1/gui/jobs', post({ work_order: 'TASK', submission_id: crypto.randomUUID(), workflow_id: saved.body.workflow.id, ...extra }));
  const calls = async () => (await readFile(path.join(root, 'capture/calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  return { root, target: path.join(root, 'target'), request, cli, until, submit, calls, logs: () => service.output() };
}
