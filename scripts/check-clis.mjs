#!/usr/bin/env node
// npm run check:clis: real-CLI contract check. The test suite uses fake CLIs
// that can drift from the real ones (it once passed while real AGY
// transcripts were empty), so before a release run this against the real
// agy, codex, opencode and claude. Costs a few cheap model calls per
// installed CLI.
//
// For each installed CLI it starts a throwaway service and checks that:
//   1. a one-worker job on the cheapest model creates a file, reports through
//      queenctl and succeeds, with transcript tool + message entries;
//   2. an unknown model fails with the CLI's own message, not a bare exit code.
// It also warns when a CLI version differs from the one last verified.
//
// Models: CHECK_AGY_MODEL, CHECK_CODEX_MODEL (+ CHECK_CODEX_EFFORT),
// CHECK_OPENCODE_MODEL (+ CHECK_OPENCODE_VARIANT, '' for none), CHECK_CLAUDE_MODEL (+ CHECK_CLAUDE_EFFORT). CLI paths:
// the usual QUEEN_*_PATH variables.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAdapterCommand } from '../src/adapters/registry.js';
import { execCli, findExecutable } from '../src/platform.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFIED = { agy: '1.5.9', codex: '0.159.2', opencode: '2.0.19', claude: '2.1.316' };
const PLAN = {
  agy: { model: process.env.CHECK_AGY_MODEL || 'gemini-3.8-flash-low' },
  codex: { model: process.env.CHECK_CODEX_MODEL || 'gpt-6-luna', effort: process.env.CHECK_CODEX_EFFORT || 'low' },
  opencode: { model: process.env.CHECK_OPENCODE_MODEL || 'opencode/muse-spark-1.3-contributor-free', variant: process.env.CHECK_OPENCODE_VARIANT ?? 'low' },
  claude: { model: process.env.CHECK_CLAUDE_MODEL || 'haiku', effort: process.env.CHECK_CLAUDE_EFFORT || 'low' },
};
const only = process.argv.slice(2);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); await new Promise((resolve) => server.close(resolve)); return port;
}

async function startService(root) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const service = spawn(process.execPath, [path.join(repoRoot, 'src', 'service.js')], {
    cwd: root, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, QUEEN_PORT: String(port), QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: path.join(root, 'target'), QUEEN_WORKER_RETRIES: '0' },
  });
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${url}/v1/health`)).ok) break; } catch {}
    await sleep(250);
  }
  const token = (await readFile(path.join(root, 'state', 'service.token'), 'utf8')).trim();
  const api = async (route, body) => {
    const response = await fetch(`${url}${route}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return response.json();
  };
  return { api, stop: () => service.kill() };
}

// A job led by a stand-in Queen: open it, spawn one checker worker with the task, take its
// report (or its error), and close the job. Returns the finished job.
async function runJob(api, root, type, worker, label) {
  const accepted = await api('/v1/gui/jobs', { work_order: 'Create queen-check.txt containing ok.', submission_id: `check-${type}-${label}-${Date.now()}`,
    project_root: path.join(root, 'target') });
  if (!accepted.job_id) throw new Error(`submission refused: ${accepted.error}`);
  const jobId = accepted.job_id;
  for (let i = 0; ; i += 1) {
    const job = await api(`/v1/jobs/${jobId}`);
    if (job.status === 'running' && job.activity === 'Waiting for the Queen') break;
    if (i > 60) throw new Error(`the job did not open (${job.status})`);
    await sleep(500);
  }
  const spawned = await api(`/v1/jobs/${jobId}/room/spawn`, { id: 'checker', name: 'Checker', type, ...worker,
    instructions: 'Create a file named queen-check.txt in the project root containing exactly the word ok. Do nothing else, then report that it is done.',
    text: 'Do the task now.' });
  if (!spawned.ask_id) throw new Error(`spawn refused: ${spawned.error}`);
  for (let i = 0; i < 600; i += 1) {
    const inbox = await api(`/v1/jobs/${jobId}/room/queen?wait=1`);
    if (inbox.errors?.length) { await api(`/v1/jobs/${jobId}/led/close`, { result: inbox.errors[0].text, blocked: true }); break; }
    if (inbox.reports?.length) { await api(`/v1/jobs/${jobId}/led/close`, { result: inbox.reports.at(-1).text }); break; }
  }
  for (let i = 0; i < 60; i += 1) {
    const job = await api(`/v1/jobs/${jobId}`);
    if (['succeeded', 'failed', 'canceled', 'interrupted'].includes(job.status)) return job;
    await sleep(500);
  }
  throw new Error('job did not finish within 10 minutes');
}

async function checkAdapter(type) {
  const command = getAdapterCommand(type);
  if (!findExecutable(command)) return { type, skipped: 'not installed' };
  const result = { type, problems: [], notes: [] };
  const version = await execCli(command, ['--version'], { timeout: 15_000 }).then(({ stdout }) => stdout.trim().split('\n')[0], () => 'unknown');
  result.version = version;
  if (!version.includes(VERIFIED[type])) result.notes.push(`version ${version} differs from the last verified ${VERIFIED[type]}: watch the results below`);

  const root = await mkdtemp(path.join(os.tmpdir(), `queen-check-${type}-`));
  await import('node:fs/promises').then((fs) => fs.mkdir(path.join(root, 'target')));
  const service = await startService(root);
  try {
    const job = await runJob(service.api, root, type, PLAN[type], 'run');
    if (job.status !== 'succeeded') result.problems.push(`run: job ${job.status}: ${String(job.node_runs?.[0]?.error || job.error || '').slice(0, 300)}`);
    const file = await readFile(path.join(root, 'target', 'queen-check.txt'), 'utf8').catch(() => null);
    if (file?.trim() !== 'ok') result.problems.push(`run: queen-check.txt ${file === null ? 'was not created' : `contains ${JSON.stringify(file.slice(0, 40))}`}`);
    const transcript = await service.api(`/v1/jobs/${job.job_id}/nodes/checker/transcript?limit=500`);
    const kinds = new Set((transcript.events || []).map((event) => event.kind));
    for (const kind of ['tool', 'message']) if (!kinds.has(kind)) result.problems.push(`run: transcript has no ${kind} entries (saw ${[...kinds].join(', ') || 'none'})`);

    const bad = await runJob(service.api, root, type, { ...PLAN[type], model: type === 'opencode' ? 'opencode/queen-check-no-such-model' : 'queen-check-no-such-model' }, 'bad-model');
    // The worker's own error is what the Queen reads; it must say more than an exit code.
    const badError = String(bad.node_runs?.[0]?.error || '').trim();
    if (bad.node_runs?.[0]?.status !== 'failed') result.problems.push(`unknown model: worker ${bad.node_runs?.[0]?.status}, expected failed`);
    else if (/exited with code \d+$/.test(badError)) result.problems.push(`unknown model: error is only an exit code: ${badError}`);
    else result.notes.push(`unknown model reports: ${badError.split('\n')[0].slice(0, 160)}`);
  } catch (error) {
    result.problems.push(error.message);
  } finally {
    service.stop();
    await sleep(500);
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
  return result;
}

const results = [];
for (const type of Object.keys(PLAN).filter((type) => !only.length || only.includes(type))) {
  process.stderr.write(`Checking ${type}...\n`);
  results.push(await checkAdapter(type));
}
for (const result of results) {
  if (result.skipped) { process.stdout.write(`- ${result.type}: skipped (${result.skipped})\n`); continue; }
  process.stdout.write(`${result.problems.length ? '✗' : '✓'} ${result.type} ${result.version}\n`);
  for (const problem of result.problems) process.stdout.write(`    problem: ${problem}\n`);
  for (const note of result.notes) process.stdout.write(`    ${note}\n`);
}
if (results.some((result) => result.problems?.length)) process.exitCode = 1;
