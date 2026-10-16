#!/usr/bin/env node
// npm run check:clis: real-CLI contract check. The test suite uses fake CLIs
// that can drift from the real ones (it once passed while real AGY
// transcripts were empty), so before a release run this against the real
// agy, codex, opencode and claude. Costs a few cheap model calls per
// installed CLI.
//
// For each installed CLI it starts a throwaway service and checks that:
//   1. a one-worker job on the cheapest model creates a file, reports through
//      queenctl and succeeds, with transcript tool + message entries and usage;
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
const VERIFIED = { agy: '1.4.0', codex: '0.159.2', opencode: '2.0.19', claude: '2.1.301' };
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

async function runJob(api, root, type, worker, label) {
  const name = `check-${type}-${label}`;
  const created = await api('/v1/workflows', { name, nodes: [{ id: 'checker', name: 'Checker', type, ...worker,
    instructions: 'Create a file named queen-check.txt in the project root containing exactly the word ok. Do nothing else, then report that it is done.' }], edges: [] });
  if (!created.workflow) throw new Error(`could not create the workflow: ${created.error}`);
  const accepted = await api('/v1/gui/jobs', { work_order: 'Create queen-check.txt containing ok.', submission_id: `${name}-${Date.now()}`,
    project_root: path.join(root, 'target'), workflow: name });
  if (!accepted.job_id) throw new Error(`submission refused: ${accepted.error}`);
  for (let i = 0; i < 600; i += 1) {
    const job = await api(`/v1/jobs/${accepted.job_id}`);
    if (['succeeded', 'failed', 'canceled', 'interrupted'].includes(job.status)) return job;
    await sleep(1_000);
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
    if (job.status !== 'succeeded') result.problems.push(`run: job ${job.status}: ${String(job.error || '').slice(0, 300)}`);
    const file = await readFile(path.join(root, 'target', 'queen-check.txt'), 'utf8').catch(() => null);
    if (file?.trim() !== 'ok') result.problems.push(`run: queen-check.txt ${file === null ? 'was not created' : `contains ${JSON.stringify(file.slice(0, 40))}`}`);
    const transcript = await service.api(`/v1/jobs/${job.job_id}/nodes/checker/transcript?limit=500`);
    const kinds = new Set((transcript.events || []).map((event) => event.kind));
    for (const kind of ['tool', 'message']) if (!kinds.has(kind)) result.problems.push(`run: transcript has no ${kind} entries (saw ${[...kinds].join(', ') || 'none'})`);
    if (!job.usage || !Number.isFinite(job.usage.input_tokens)) result.problems.push('run: no token usage recorded');
    else result.notes.push(`usage ${job.usage.input_tokens} in / ${job.usage.output_tokens} out (${job.usage.source || 'unknown source'})`);

    const bad = await runJob(service.api, root, type, { ...PLAN[type], model: type === 'opencode' ? 'opencode/queen-check-no-such-model' : 'queen-check-no-such-model' }, 'bad-model');
    if (bad.status !== 'failed') result.problems.push(`unknown model: job ${bad.status}, expected failed`);
    else if (/exited with code \d+$/.test(String(bad.error || '').trim())) result.problems.push(`unknown model: error is only an exit code: ${bad.error}`);
    else result.notes.push(`unknown model reports: ${String(bad.error).split('\n')[0].slice(0, 160)}`);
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
