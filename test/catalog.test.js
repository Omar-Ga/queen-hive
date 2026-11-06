// Shipped catalog (template agents and workflow templates) and the queenctl
// commands that build and edit workflows from it.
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

const ids = (workers) => workers.map((worker) => worker.id);

test('catalog files load and every agent stays within a readable length', () => {
  const catalog = loadCatalog(path.join(repoRoot, 'catalog'));
  assert.deepEqual([...catalog.agents.keys()], ['auditor', 'bug-reproducer', 'coder', 'consulting-coder', 'memory-keeper', 'reporter', 'reviewer', 'scout', 'spec-owner', 'test-writer']);
  assert.deepEqual([...catalog.templates.keys()], ['audit', 'bug-fix', 'code-review', 'investigate', 'owner-and-coder', 'scout-code-review', 'test-first']);
  for (const agent of catalog.agents.values()) {
    const words = agent.instructions.split(/\s+/).length;
    assert.ok(words >= 150 && words <= 500, `${agent.id}: ${words} words`);
    // Agents describe a role; the service adds commands and chain position.
    assert.doesNotMatch(`${agent.instructions}\n${agent.handoff_prompt}`, /queenctl/, `${agent.id} names a command`);
  }
  assert.equal(catalog.agents.get('memory-keeper').placement, 'after-run');
  assert.ok(catalog.agents.get('reviewer').evaluator);
});

test('every workflow template becomes a draft that runs only after models are chosen', async (t) => {
  const { q, root } = await fixture(t);
  const catalog = loadCatalog(path.join(repoRoot, 'catalog'));
  const listed = await q('templates');
  // Listings follow each file's order: the general-purpose entries first.
  assert.deepEqual(ids(listed.templates), ['code-review', 'scout-code-review', 'bug-fix', 'test-first', 'investigate', 'audit', 'owner-and-coder']);
  assert.deepEqual(ids((await q('agents')).agents), ['coder', 'reviewer', 'scout', 'bug-reproducer', 'test-writer', 'auditor', 'reporter', 'memory-keeper', 'spec-owner', 'consulting-coder']);
  assert.deepEqual(new Set(ids(listed.templates)), new Set(catalog.templates.keys()));

  for (const template of catalog.templates.values()) {
    const created = await q('workflow', 'create', '--from', template.id, '--name', `T ${template.id}`);
    assert.equal(created.ok, true, `${template.id}: ${created.stderr}`);
    assert.deepEqual(ids(created.chain), ids(template.workers), template.id);
    assert.deepEqual(created.missing_models, ids(template.workers), template.id);
    assert.equal(created.runnable, false);
    assert.equal(created.loop?.from, template.loop?.from, template.id);

    const { workflow } = await q('workflow', 'show', created.id);
    for (const worker of template.workers) {
      const node = workflow.nodes.find((candidate) => candidate.id === worker.id);
      assert.equal(node.instructions, catalog.agents.get(worker.agent).instructions, `${template.id}/${worker.id}`);
      assert.equal(node.handoff_prompt, catalog.agents.get(worker.agent).handoff_prompt, `${template.id}/${worker.id}`);
      assert.equal(node.model, '');
    }
  }

  await writeFile(path.join(root, 'order.md'), '# Objective\n\nTest.\n');
  const refused = await q('submit', path.join(root, 'order.md'), '--workflow', 'T code-review');
  assert.equal(refused.failed, true);
  assert.match(refused.stderr, /cannot run yet: choose a model for 'Coder' \(coder\), 'Reviewer' \(reviewer\)/);

  const chosen = await q('workflow', 'create', '--from', 'bug-fix', '--name', 'Ready',
    '--model', 'agy:gemini-3.8-flash-low', '--model', 'reviewer=opencode:opencode/some-model@xhigh');
  assert.equal(chosen.runnable, true);
  assert.deepEqual(chosen.chain.map((worker) => [worker.id, worker.adapter, worker.model, worker.effort || worker.variant || '']), [
    ['reproducer', 'agy', 'gemini-3.8-flash-low', ''], ['coder', 'agy', 'gemini-3.8-flash-low', ''],
    ['reviewer', 'opencode', 'opencode/some-model', 'xhigh'],
  ]);
});

test('editing commands change one thing and keep the chain linear', async (t) => {
  const { q, root } = await fixture(t);
  await q('workflow', 'create', '--from', 'code-review', '--name', 'Edit me');

  let wf = await q('workflow', 'add', 'Edit me', 'scout', '--first', '--model', 'agy:gemini-3.8-flash-low');
  assert.deepEqual(ids(wf.chain), ['scout', 'coder', 'reviewer']);
  assert.deepEqual(wf.chain[0], { id: 'scout', name: 'Scout', adapter: 'agy', model: 'gemini-3.8-flash-low' });

  wf = await q('workflow', 'add', 'Edit me', 'reporter');
  assert.deepEqual(ids(wf.chain), ['scout', 'coder', 'reviewer', 'reporter']);
  wf = await q('workflow', 'add', 'Edit me', 'reporter');
  assert.equal(wf.chain.at(-1).id, 'reporter-2');
  wf = await q('workflow', 'remove', 'Edit me', 'reporter-2');
  wf = await q('workflow', 'move', 'Edit me', 'reporter', '--after', 'scout');
  assert.deepEqual(ids(wf.chain), ['scout', 'reporter', 'coder', 'reviewer']);
  assert.deepEqual(wf.loop, { from: 'reviewer', to: 'coder', max_passes: 4, checks: 0 });

  wf = await q('workflow', 'add', 'Edit me', 'memory-keeper', '--interval', '3');
  assert.deepEqual(wf.after_run.map((worker) => [worker.id, worker.interval]), [['memory-keeper', 3]]);
  assert.match((await q('workflow', 'add', 'Edit me', 'memory-keeper', '--first')).stderr, /after-run agent/);

  await writeFile(path.join(root, 'custom.md'), 'Custom instructions.\n');
  wf = await q('workflow', 'set', 'Edit me', 'coder', 'model=codex:gpt-6-luna@high', 'name=Builder', 'context=scout', '--instructions-file', path.join(root, 'custom.md'));
  assert.deepEqual(wf.chain[2], { id: 'coder', name: 'Builder', adapter: 'codex', model: 'gpt-6-luna', effort: 'high' });
  let shown = await q('workflow', 'show', 'Edit me', '--brief');
  assert.equal(shown.chain[2].instructions_chars, 'Custom instructions.'.length);
  assert.deepEqual(shown.chain[2].context_sources, ['scout']);
  assert.equal(shown.loop.criteria.length > 50, true);

  // Grabbing the template agent again restores its text.
  await q('workflow', 'set', 'Edit me', 'coder', '--agent', 'coder');
  const catalog = loadCatalog(path.join(repoRoot, 'catalog'));
  const full = await q('workflow', 'show', 'Edit me');
  assert.equal(full.workflow.nodes.find((node) => node.id === 'coder').instructions, catalog.agents.get('coder').instructions);

  wf = await q('workflow', 'loop', 'Edit me', '--max-passes', '6');
  assert.equal(wf.loop.max_passes, 6);
  wf = await q('workflow', 'remove', 'Edit me', 'reviewer');
  assert.equal(wf.loop, null);
  assert.match(wf.notes[0], /repair loop was removed/);
  assert.match((await q('workflow', 'loop', 'Edit me', '--from', 'reporter', '--to', 'scout')).stderr, /needs --criteria/);
  assert.match((await q('workflow', 'set', 'Edit me', 'nobody', 'name=x')).stderr, /has no worker 'nobody'/);
  assert.match((await q('workflow', 'set', 'Edit me', 'coder', 'colour=blue')).stderr, /Unknown setting 'colour'/);

  // The service's own rules still apply: context must come from an earlier worker.
  assert.match((await q('workflow', 'set', 'Edit me', 'scout', 'context=coder')).stderr, /context/i);
});

test('show output round-trips through update, and validate, default, delete, jobs and skills work', async (t) => {
  const { q, text, root } = await fixture(t);
  const created = await q('workflow', 'create', '--from', 'investigate', '--name', 'Look', '--model', 'agy:gemini-3.8-flash-low');
  const shown = await q('workflow', 'show', 'Look');
  shown.workflow.nodes[0].name = 'Pathfinder';
  await writeFile(path.join(root, 'shown.json'), JSON.stringify(shown));
  assert.deepEqual(await q('workflow', 'validate', path.join(root, 'shown.json')),
    { valid: true, error: null, chain: ['scout'], loop: null, after_run: [], missing_models: [], unknown_models: [], runnable: true });
  const updated = await q('workflow', 'update', 'Look', path.join(root, 'shown.json'));
  assert.equal(updated.workflow.nodes[0].name, 'Pathfinder');
  assert.equal(updated.workflow.version, 2);
  // The same file is now stale.
  assert.match((await q('workflow', 'update', 'Look', path.join(root, 'shown.json'))).stderr, /version changed/i);

  await writeFile(path.join(root, 'bad.json'), JSON.stringify({ name: 'Bad', nodes: [{ id: 'a b', name: 'X', type: 'agy', instructions: 'x' }], edges: [] }));
  const bad = await q('workflow', 'validate', path.join(root, 'bad.json'));
  assert.equal(bad.failed, true);
  assert.match(bad.stdout, /"valid":false/);

  const prompt = await text('workflow', 'preview', 'Look', 'scout');
  assert.match(prompt, /^You are the scout\./);
  assert.match(prompt, /## Result contract/);
  const renamed = await q('workflow', 'rename', 'Look', 'Lookout');
  assert.equal(renamed.name, 'Lookout');
  assert.equal((await q('workflow', 'default', 'Lookout')).default_id, created.id);
  assert.deepEqual((await q('workflow', 'delete', 'workflow-v1')).workflows, [{ id: created.id, name: 'Lookout' }]);
  assert.deepEqual(await q('jobs'), { jobs: [] });
  assert.deepEqual(await q('skills'), { skills: [] });

  const skillDir = path.join(root, 'my-skill');
  await mkdir(skillDir);
  await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: my-skill\ndescription: Test skill.\n---\n\nBody.\n');
  const imported = await q('skills', 'import', skillDir);
  assert.equal(imported.ok, true);
  const wf = await q('workflow', 'set', 'Lookout', 'scout', `skills=${imported.skill.id}`);
  assert.equal(wf.ok, true);
  assert.deepEqual((await q('workflow', 'show', 'Lookout', '--brief')).chain[0].skills, [imported.skill.id]);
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
