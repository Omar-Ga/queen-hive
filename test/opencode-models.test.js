import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listOpenCodeModels } from '../src/adapters/opencode.js';

// Real OpenCode 2.0.19 `api model.list` shape. The first request for a directory
// the background service has not loaded yet answers with an empty list.
async function fixture(t, { emptyCalls = 0, body } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'queen-model-list-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = path.join(root, 'opencode.mjs');
  const capture = path.join(root, 'calls.jsonl');
  await writeFile(command, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(process.env.MODEL_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pwd: process.env.PWD }) + '\\n');
const calls = readFileSync(process.env.MODEL_CAPTURE, 'utf8').trim().split('\\n').length;
const directory = process.argv.at(-1).replace(/^location\\[directory\\]=/, '');
if (calls <= ${emptyCalls}) { console.log(JSON.stringify({ location: { directory }, data: [] })); process.exit(0); }
console.log(${JSON.stringify(body ?? null)} ?? JSON.stringify({ location: { directory }, data: [
  { id: 'project-model', modelID: 'project-model', providerID: 'project-provider', name: 'Project Model', enabled: true, status: 'active', variants: [{ id: 'low', settings: {} }, { id: 'high', settings: {} }] },
  { id: 'reflection/beam', modelID: 'reflection/beam', providerID: 'vercel', name: 'Beam 1.0', enabled: true, status: 'active', variants: [] },
  { id: 'hidden', modelID: 'hidden', providerID: 'project-provider', name: 'Hidden', enabled: false, status: 'active', variants: [] },
] }));
`, { mode: 0o755 });
  return { root, capture, options: { command, cwd: root, env: { ...process.env, MODEL_CAPTURE: capture } } };
}

const calls = async (capture) => (await readFile(capture, 'utf8')).trim().split('\n').map(JSON.parse);

test('OpenCode discovery reads the directory-scoped model list with variants', async (t) => {
  const { root, capture, options } = await fixture(t);
  assert.deepEqual(await listOpenCodeModels(options), [
    { id: 'project-provider/project-model', provider: 'project-provider', label: 'Project Model', variants: ['low', 'high'] },
    { id: 'vercel/reflection/beam', provider: 'vercel', label: 'Beam 1.0', variants: [] },
  ]);
  const [call] = await calls(capture);
  assert.deepEqual(call.args, ['api', 'model.list', '--param', `location[directory]=${root}`]);
  assert.equal(call.cwd, root);
  assert.equal(call.pwd, root);
});

test('OpenCode discovery retries while the service is still loading the catalog', async (t) => {
  const { capture, options } = await fixture(t, { emptyCalls: 1 });
  assert.equal((await listOpenCodeModels(options)).length, 2);
  assert.equal((await calls(capture)).length, 2);
});

test('OpenCode discovery gives up on a catalog that stays empty', async (t) => {
  const { options } = await fixture(t, { emptyCalls: 100 });
  await assert.rejects(listOpenCodeModels({ ...options, timeoutMs: 2_500 }), /no provider\/model IDs/);
});

test('OpenCode discovery rejects output that is not JSON', async (t) => {
  const { options } = await fixture(t, { body: 'HTTP 404 Not Found' });
  await assert.rejects(listOpenCodeModels(options), /not valid JSON/);
});
