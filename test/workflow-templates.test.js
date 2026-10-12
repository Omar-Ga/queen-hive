// Every shipped workflow template in workflows/ must be accepted unchanged by
// `queenctl workflow create`, so a template can never drift from the validator.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const templatesDir = path.join(repoRoot, 'workflows');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); await new Promise((resolve) => server.close(resolve)); return port;
}

test('shipped workflow templates are accepted by the service', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-templates-'));
  for (const dir of ['target', 'state']) await mkdir(path.join(root, dir));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [path.join(repoRoot, 'src/service.js')], {
    cwd: path.join(root, 'target'),
    env: { ...process.env, QUEEN_PORT: String(port), QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: path.join(root, 'target') },
    stdio: 'ignore',
  });
  t.after(async () => { proc.kill('SIGKILL'); await sleep(100); await rm(root, { recursive: true, force: true }); });
  for (let i = 0; i < 60 && proc.exitCode === null; i += 1) {
    try { if ((await fetch(`${url}/v1/health`)).ok) break; } catch {}
    await sleep(100);
  }
  const token = (await readFile(path.join(root, 'state', 'service.token'), 'utf8')).trim();

  const files = (await readdir(templatesDir)).filter((name) => name.endsWith('.json')).sort();
  assert.ok(files.length > 0, 'workflows/ contains at least one template');
  const names = new Set();
  for (const file of files) {
    const template = JSON.parse(await readFile(path.join(templatesDir, file), 'utf8'));
    assert.ok(!names.has(template.name), `${file}: template names are unique`);
    names.add(template.name);
    const response = await fetch(`${url}/v1/workflows`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workflow: template }),
    });
    const body = await response.json();
    assert.ok(response.ok, `${file}: ${body.error || response.status}`);
    const saved = body.workflow;
    assert.equal(saved.name, template.name, file);
    for (const node of template.nodes) {
      const stored = saved.nodes.find((candidate) => candidate.id === node.id);
      assert.equal(stored.instructions, node.instructions, `${file}: ${node.id} instructions survive unchanged`);
      assert.equal(stored.model, node.model, `${file}: ${node.id} model`);
    }
    for (const edge of template.edges.filter((candidate) => candidate.kind === 'loop')) {
      const stored = saved.edges.find((candidate) => candidate.kind === 'loop');
      assert.equal(stored.criteria, edge.criteria, `${file}: loop criteria`);
      assert.equal(stored.max_passes, edge.max_passes, `${file}: loop max_passes`);
    }
  }
});
