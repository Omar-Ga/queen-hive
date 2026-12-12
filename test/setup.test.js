// queenctl service start/stop/status and doctor, against a temp data dir and
// port. Worker CLIs point at missing paths so nothing real is called.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = promisify(execFile);

async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); await new Promise((resolve) => server.close(resolve)); return port;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-setup-'));
  const env = {
    ...process.env, QUEEN_PORT: String(await freePort()), QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: root,
    QUEEN_AGY_PATH: path.join(root, 'no-agy'), QUEEN_CODEX_PATH: path.join(root, 'no-codex'), QUEEN_OPENCODE_PATH: path.join(root, 'no-opencode'), QUEEN_CLAUDE_PATH: path.join(root, 'no-claude'),
  };
  delete env.QUEEN_URL; delete env.QUEEN_TOKEN;
  const q = async (...args) => {
    try { const { stdout } = await run(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...args], { env, cwd: root }); return { code: 0, out: JSON.parse(stdout) }; }
    catch (error) { return { code: error.code, out: error.stdout ? JSON.parse(error.stdout) : null, stderr: error.stderr }; }
  };
  t.after(async () => { await q('service', 'stop', '--force'); await rm(root, { recursive: true, force: true }); });
  return { root, env, q };
}

test('service start runs the service in the background, and stop shuts it down cleanly', async (t) => {
  const { root, q } = await fixture(t);
  const before = await q('service', 'status');
  assert.equal(before.code, 1);
  assert.equal(before.out.running, false);

  const started = await q('service', 'start');
  assert.equal(started.out.status, 'started');
  assert.equal((await q('service', 'start')).out.status, 'already running');
  const status = await q('service', 'status');
  assert.equal(status.out.running, true);
  assert.equal(status.out.pid, started.out.pid);

  assert.deepEqual((await q('service', 'stop')).out, { status: 'stopped', interrupted_jobs: 0 });
  assert.equal((await q('service', 'status')).out.running, false);
  assert.match(await readFile(path.join(root, 'state', 'service.log'), 'utf8'), /received a shutdown request/);
  assert.equal((await q('service', 'stop')).out.status, 'not running');
});

test('the shutdown route needs the service token, not a browser session', async (t) => {
  const { env, q } = await fixture(t);
  await q('service', 'start');
  const url = `http://127.0.0.1:${env.QUEEN_PORT}`;
  const session = await fetch(`${url}/v1/session`);
  const cookie = session.headers.get('set-cookie')?.split(';')[0];
  const refused = await fetch(`${url}/v1/service/shutdown`, { method: 'POST', headers: { cookie, origin: url, 'sec-fetch-site': 'same-origin' } });
  assert.equal(refused.status, 403);
  assert.equal((await q('service', 'status')).out.running, true);
});

test('doctor reports each check with a fix, and fails while the service is down', async (t) => {
  const { q } = await fixture(t);
  const down = await q('doctor');
  assert.equal(down.code, 1);
  const byName = Object.fromEntries(down.out.checks.map((check) => [check.name, check]));
  assert.equal(byName.node.ok, true);
  assert.equal(byName.service.ok, false);
  assert.match(byName.service.fix, /queenctl service start/);
  assert.equal(byName['cli:codex'].detail, 'not installed');

  await q('service', 'start');
  const up = await q('doctor');
  const upByName = Object.fromEntries(up.out.checks.map((check) => [check.name, check]));
  assert.equal(upByName.service.ok, true);
  assert.equal(upByName.workers.ok, false);
  assert.equal(up.out.ok, false);
});

test('workers get a queenctl launcher for this service first on their PATH', async (t) => {
  const { root, env, q } = await fixture(t);
  await q('service', 'start');
  const bin = path.join(root, 'state', 'bin');
  const launcher = path.join(bin, process.platform === 'win32' ? 'queenctl.cmd' : 'queenctl');
  const { stdout } = await run(launcher, ['personality', 'list'], { env, shell: process.platform === 'win32' });
  assert.equal(JSON.parse(stdout).active, 'default');
  assert.match(await readFile(path.join(bin, 'queenctl.cmd'), 'utf8'), /cli\.js" %\*/);
});
