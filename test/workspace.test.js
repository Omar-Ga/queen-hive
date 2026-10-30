import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { prepareExecutionContext } from '../src/context.js';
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

test('prompts name the workspace, list its files and keep Queen\'s record separate', async t => {
  const project = await tmp(t); const dataDir = await tmp(t);
  const earlier = await ensureWorkspace(project, 'old', 'run0');
  await writeFile(path.join(earlier.dir, 'findings.md'), 'earlier findings');
  const { dir } = await ensureWorkspace(project, 'job1', 'seed');
  await writeFile(path.join(dir, 'plan.md'), 'plan');
  const context = await prepareExecutionContext({ dataDir, jobId: 'job1', executionId: 'run1', worker, workOrder: 'Brief', projectRoot: project,
    reference: { jobId: 'old', projectRoot: project }, position: 1, totalWorkers: 2, nextWorkerName: 'Reviewer' });
  assert.equal(context.paths.workspace, dir);
  assert.equal(context.paths.output, path.join(dir, 'outputs', 'run1'));
  assert.equal(context.env.QUEEN_WORKSPACE_DIR, dir);
  assert.equal(context.env.QUEEN_OUTPUT_DIR, context.paths.output);
  assert.equal(context.env.QUEEN_JOB_DIR, path.join(dataDir, 'jobs', 'job1'));
  assert.ok((await stat(context.paths.output)).isDirectory());
  assert.match(context.prompt, /## Shared workspace/);
  assert.match(context.prompt, /hidden from git/);
  assert.match(context.prompt, /not part of the deliverable/);
  assert.match(context.prompt, /- plan\.md \(4 B\)/);
  assert.match(context.prompt, /Earlier run's workspace \(read-only reference\)/);
  assert.match(context.prompt, /job old/);
  assert.match(context.prompt, /- findings\.md/);
  assert.ok(context.paths.prompt.startsWith(path.join(dataDir, 'jobs')), 'the prompt record stays in the data directory');
  assert.ok(!context.paths.prompt.startsWith(project));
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
  const net = createServer(); net.listen(0, '127.0.0.1'); await once(net, 'listening');
  const port = net.address().port; await new Promise(resolve => net.close(resolve));
  const env = { ...process.env, QUEEN_PORT: String(port), QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: path.join(root, 'target'),
    QUEEN_CODEX_PATH: path.join(root, 'fake-codex.mjs'), QUEEN_PRINT_TIMEOUT: '10s', CAPTURE: path.join(root, 'capture'), QUEENCTL_PATH: path.join(repo, 'src/cli.js') };
  let logs = '';
  const child = spawn(process.execPath, [path.join(repo, 'src/service.js')], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', c => logs += c); child.stderr.on('data', c => logs += c);
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } await rm(root, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url + '/v1/health')).ok) break; } catch {}
    if (child.exitCode !== null) assert.fail(logs);
    await new Promise(r => setTimeout(r, 30));
  }
  const token = (await readFile(path.join(root, 'state/service.token'), 'utf8')).trim();
  const request = async (route, options = {}) => {
    const response = await fetch(url + route, { ...options, headers: { authorization: `Bearer ${token}`, ...options.headers } });
    return { response, body: await response.json() };
  };
  const cli = (args, cwd = path.join(root, 'target')) => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(repo, 'src/cli.js'), ...args], { cwd, env: { ...env, QUEEN_URL: url } });
    let stdout = '', stderr = ''; proc.stdout.on('data', c => stdout += c); proc.stderr.on('data', c => stderr += c);
    proc.on('error', reject); proc.on('close', code => resolve({ code, stdout, stderr }));
  });
  const until = async id => {
    for (let i = 0; i < 400; i++) { const { body } = await request('/v1/jobs/' + id); if (!['queued', 'running'].includes(body.status)) return body; await new Promise(r => setTimeout(r, 30)); }
    assert.fail('Job did not settle: ' + logs);
  };
  const saved = await request('/v1/workflows', post({ name: 'Pair', nodes: [member('first'), member('second')], edges: [{ source: 'first', target: 'second' }], after_run: [] }));
  assert.equal(saved.response.status, 201, JSON.stringify(saved.body));
  const submit = async (extra = {}) => request('/v1/gui/jobs', post({ work_order: 'TASK', submission_id: crypto.randomUUID(), workflow_id: saved.body.workflow.id, ...extra }));
  const calls = async () => (await readFile(path.join(root, 'capture/calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  return { root, target: path.join(root, 'target'), request, cli, until, submit, calls, logs: () => logs };
}

test('a job shares one workspace inside the project; a later job reads it with --from; prune removes it', { skip: !gitAvailable }, async t => {
  const fx = await fixture(t);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: fx.target }).status, 0);
  const first = await fx.submit(); assert.equal(first.response.status, 202, JSON.stringify(first.body));
  const job = await fx.until(first.body.job_id);
  assert.equal(job.status, 'succeeded', job.error);
  const workspace = path.join(fx.target, '.queen', 'jobs', job.job_id);
  assert.equal(job.workspace_path, workspace);
  assert.equal(first.body.workspace_path, workspace);
  assert.equal(job.job_dir, path.join(fx.root, 'state', 'jobs', job.job_id));
  const calls = await fx.calls();
  assert.deepEqual(calls.map(c => c.workspace), [workspace, workspace]);
  assert.match(calls[0].output, /outputs\/[0-9a-f-]+$/);
  assert.match(calls[0].prompt, /## Shared workspace/);
  assert.match(calls[0].prompt, /Current files:\n\(empty\)/);
  assert.match(calls[1].prompt, /- note-first\.md \(\d+ B, last written by first\)/, 'the second worker sees the first worker\'s file and who wrote it');
  assert.equal(await readFile(path.join(workspace, 'note-second.md'), 'utf8'), 'note from second');
  assert.equal(spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: fx.target, encoding: 'utf8' }).stdout, '', 'the workspace never shows up in git');
  for (const call of calls) { assert.notEqual(call.pruneStatus, 0); assert.match(call.pruneError, /Workers cannot change Queen/, 'a worker token cannot prune'); }
  assert.ok((await stat(workspace)).isDirectory(), 'workers did not remove the workspace');

  // Continue from the earlier job.
  const unknown = await fx.submit({ from_job_id: 'no-such-job' });
  assert.equal(unknown.response.status, 400); assert.match(unknown.body.error, /Unknown job/);
  const badId = await fx.submit({ from_job_id: '../x' });
  assert.equal(badId.response.status, 400);
  const second = await fx.submit({ from_job_id: job.job_id, submission_id: 'continue-1' }); assert.equal(second.response.status, 202, JSON.stringify(second.body));
  assert.equal(second.body.from_job_id, job.job_id);
  const continued = await fx.until(second.body.job_id);
  assert.equal(continued.status, 'succeeded', continued.error); assert.equal(continued.from_job_id, job.job_id);
  const prompts = (await fx.calls()).slice(2);
  assert.match(prompts[0].prompt, /Earlier run's workspace \(read-only reference\)/);
  assert.ok(prompts[0].prompt.includes(workspace));
  assert.match(prompts[0].prompt, /- note-second\.md/);
  assert.ok(prompts[0].workspace.endsWith(continued.job_id), 'the new job writes its own folder');
  const replay = await fx.submit({ from_job_id: job.job_id, submission_id: 'continue-1' });
  assert.equal(replay.response.status, 200); assert.equal(replay.body.idempotent_replay, true);
  const mismatch = await fx.submit({ submission_id: 'continue-1' });
  assert.equal(mismatch.response.status, 409); assert.match(mismatch.body.error, /different earlier job/);

  // The run list carries summaries; the full job (and no duplicate `nodes` map) comes from its own route.
  const listed = (await fx.request('/v1/jobs')).body.jobs;
  assert.equal(listed.length, 2); assert.ok(listed.every(entry => entry.partial === true && entry.node_runs === undefined && entry.executions === undefined));
  assert.equal(listed[0].job_id, continued.job_id); assert.equal(listed[0].work_order, 'TASK'); assert.equal(listed[0].status, 'succeeded');
  assert.equal((await fx.request('/v1/jobs?limit=1')).body.jobs.length, 1);
  assert.deepEqual((await fx.request('/v1/jobs?status=failed')).body.jobs, []);
  assert.equal((await fx.request('/v1/jobs?limit=0')).response.status, 400);
  assert.equal((await fx.cli(['jobs', '--status', 'succeeded', '--limit', '1'])).stdout.includes(continued.job_id), true);
  assert.equal(job.nodes, undefined); assert.ok(job.node_runs.length === 2 && job.partial === undefined);

  // Prune: fresh workspaces stay unless asked; dry runs change nothing.
  const fresh = JSON.parse((await fx.cli(['jobs', 'prune'])).stdout);
  assert.deepEqual(fresh.removed, []);
  const dry = JSON.parse((await fx.cli(['jobs', 'prune', '--older-than', '0', '--dry-run'])).stdout);
  assert.equal(dry.dry_run, true); assert.equal(dry.removed.length, 2);
  assert.ok((await stat(workspace)).isDirectory());
  // Earlier versions kept evidence folders in Queen's record; pruning clears them and the transcripts too.
  const legacy = path.join(fx.root, 'state', 'jobs', job.job_id, 'executions', job.executions[0].execution_id, 'output');
  await mkdir(legacy, { recursive: true }); await writeFile(path.join(legacy, 'copy.bin'), Buffer.alloc(4096));
  const db = new DatabaseSync(path.join(fx.root, 'state/queen.sqlite')); t.after(() => db.close());
  const transcripts = id => db.prepare('SELECT COUNT(*) AS n FROM node_transcripts WHERE job_id = ?').get(id).n;
  assert.ok(transcripts(job.job_id) > 0 && transcripts(continued.job_id) > 0);
  const one = JSON.parse((await fx.cli(['jobs', 'prune', '--job', job.job_id])).stdout);
  assert.deepEqual(one.removed.map(r => r.job_id), [job.job_id]);
  assert.ok(one.removed[0].bytes >= 4096 && one.bytes === one.removed[0].bytes, 'the report counts what was freed');
  await assert.rejects(stat(legacy), /ENOENT/);
  assert.equal(transcripts(job.job_id), 0); assert.ok(transcripts(continued.job_id) > 0, 'other jobs keep their transcripts');
  const pruned = (await fx.request('/v1/jobs/' + job.job_id)).body;
  assert.ok(pruned.pruned_at); assert.equal(pruned.status, 'succeeded'); assert.match(pruned.result, /REPORT second/);
  assert.equal(await readFile(path.join(fx.root, 'state', 'jobs', job.job_id, 'executions', job.executions.at(-1).execution_id, 'result.md'), 'utf8'), pruned.result);
  assert.deepEqual(JSON.parse((await fx.cli(['jobs', 'prune', '--job', job.job_id])).stdout).skipped.map(r => r.reason), ['nothing to remove']);
  await assert.rejects(stat(workspace), /ENOENT/);
  assert.ok((await stat(path.join(fx.target, '.queen', 'jobs', continued.job_id))).isDirectory());
  const gone = await fx.submit({ from_job_id: job.job_id });
  assert.equal(gone.response.status, 400); assert.match(gone.body.error, /no workspace on disk/);
  const all = JSON.parse((await fx.cli(['jobs', 'prune', '--older-than', '0'])).stdout);
  assert.deepEqual(all.removed.map(r => r.job_id), [continued.job_id]);
  assert.deepEqual(await readdir(fx.target), ['.git'], '.queen is removed with its last workspace');
  assert.equal((await fx.request('/v1/workspaces/prune', post({ job_id: 'nope' }))).response.status, 404);
  assert.equal((await fx.cli(['jobs', 'prune', '--older-than', 'soon'])).code, 1);
  assert.doesNotMatch(fx.logs(), /Could not shrink|Retention cleanup failed/, 'pruning shrinks the database without errors');
  // The CLI forwards --from.
  await writeFile(path.join(fx.root, 'order.md'), 'TASK');
  const refused = await fx.cli(['submit', path.join(fx.root, 'order.md'), '--from', 'no-such-job']);
  assert.notEqual(refused.code, 0);
});
