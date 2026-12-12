// Shipped worker roles (catalog/agents), the user's switch that shows them to the Queen,
// and the queenctl listing commands.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { loadCatalog } from '../src/catalog.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); await new Promise((resolve) => server.close(resolve)); return port;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-catalog-'));
  for (const dir of ['target', 'state']) await mkdir(path.join(root, dir));
  const port = await freePort();
  const env = { ...process.env, QUEEN_PORT: String(port), QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: path.join(root, 'target') };
  delete env.QUEEN_URL; delete env.QUEEN_TOKEN;
  const proc = spawn(process.execPath, [path.join(repoRoot, 'src/service.js')], { cwd: path.join(root, 'target'), env, stdio: 'ignore' });
  t.after(async () => { proc.kill('SIGKILL'); await sleep(100); await rm(root, { recursive: true, force: true }); });
  for (let i = 0; i < 60 && proc.exitCode === null; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${port}/v1/health`)).ok) break; } catch {}
    await sleep(100);
  }
  // Runs queenctl; resolves parsed stdout, or the failure with its stderr.
  const q = async (...args) => {
    try {
      const { stdout } = await run(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...args], { env, cwd: path.join(root, 'target') });
      return JSON.parse(stdout);
    } catch (error) {
      return { failed: true, code: error.code, stderr: error.stderr, stdout: error.stdout };
    }
  };
  const text = async (...args) => (await run(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...args], { env, cwd: path.join(root, 'target') })).stdout;
  // Calls the HTTP API with the service token.
  const api = async (route, init = {}) => {
    const token = (await readFile(path.join(root, 'state', 'service.token'), 'utf8')).trim();
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers } });
    return { status: response.status, body: await response.json() };
  };
  return { root, q, text, api };
}

const ids = (items) => items.map((item) => item.id);

test('shipped roles load and every one describes a role in a readable length', () => {
  const catalog = loadCatalog(path.join(repoRoot, 'catalog'));
  assert.deepEqual([...catalog.agents.keys()], ['auditor', 'bug-reproducer', 'coder', 'consulting-coder', 'reviewer', 'scout', 'spec-owner', 'test-writer']);
  for (const agent of catalog.agents.values()) {
    const words = agent.instructions.split(/\s+/).length;
    assert.ok(words >= 120 && words <= 500, `${agent.id}: ${words} words`);
    // Roles describe the work only; the service adds the commands and the Queen the task.
    assert.doesNotMatch(agent.instructions, /queenctl/, `${agent.id} names a command`);
    assert.doesNotMatch(agent.instructions, /<!-- handoff -->/);
  }
});

test('shipped roles stay out of the Queen\'s listings until the user turns them on', async (t) => {
  const { q, api } = await fixture(t);
  assert.deepEqual((await q('agents')).agents, []);
  assert.match((await q('agents')).note, /shipped-templates on/);
  assert.deepEqual(await q('settings', 'shipped-templates'), { shipped_templates: 'off' });
  assert.equal((await q('workers')).shipped, undefined);
  // the UI's library still reads them
  assert.ok((await api('/v1/catalog')).body.agents.some((a) => a.id === 'coder'));
  await q('settings', 'shipped-templates', 'on');
  assert.deepEqual(ids((await q('agents')).agents).slice(0, 2), ['coder', 'reviewer']);
  assert.ok((await q('workers')).shipped.some((a) => a.id === 'scout'));
  assert.match((await q('agent', 'show', 'coder')).agent.instructions, /You are the implementer/);
  assert.equal((await q('templates')).failed, true, 'workflow templates are gone');
});

test('jobs and skills list through queenctl', async (t) => {
  const { q, root } = await fixture(t);
  assert.deepEqual((await q('jobs')).jobs, []);
  const dir = path.join(root, 'skill-src', 'lookout'); await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), '---\nname: lookout\ndescription: Watches for trouble.\n---\nLook out.\n');
  const imported = await q('skills', 'import', dir);
  assert.equal(imported.skill.id, 'lookout');
  assert.deepEqual(ids((await q('skills')).skills), ['lookout']);
  assert.equal((await readdir(path.join(root, 'state', 'warehouse', 'skills'))).length, 1);
});

test('the personality routes list and switch the same state as queenctl', async (t) => {
  const { q, api } = await fixture(t);
  const listed = await api('/v1/personalities');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.active, 'default');
  assert.ok(listed.body.personalities.some((p) => p.id === 'autopilot' && p.description));
  const switched = await api('/v1/personality', { method: 'PUT', body: JSON.stringify({ id: 'autopilot' }) });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.active, 'autopilot');
  assert.equal((await q('personality', 'list')).active, 'autopilot');
  const unknown = await api('/v1/personality', { method: 'PUT', body: JSON.stringify({ id: 'nope' }) });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /Unknown personality 'nope'/);
});
