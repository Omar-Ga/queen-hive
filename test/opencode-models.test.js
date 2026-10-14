import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { listOpenCodeModels } from '../src/adapters/opencode.js';

async function fixture(t, failure) {
  const root = await mkdtemp(path.join(tmpdir(), 'queen-model-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = path.join(root, 'opencode.mjs');
  const capture = path.join(root, 'calls.jsonl');
  await writeFile(command, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { devNull } from 'node:os';
appendFileSync(process.env.MODEL_CAPTURE, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pwd: process.env.PWD, git: process.env.GIT_DIR, marker: process.env.PROVIDER_MARKER }) + '\\n');
if (process.env.MODEL_FAILURE && process.env.GIT_DIR !== devNull) {
  console.error('\\x1b[91mError: \\x1b[0m' + process.env.MODEL_FAILURE);
  process.exit(1);
}
console.log('project-provider/project-model');
console.log(JSON.stringify({ variants: { low: {}, high: {} } }));
`, { mode: 0o755 });
  return { root, capture, options: { command, cwd: root, env: { ...process.env, GIT_DIR: 'original-git-context', PROVIDER_MARKER: 'preserved', MODEL_CAPTURE: capture, MODEL_FAILURE: failure || '' } } };
}

test('OpenCode discovery retries project_id migration failures without changing cwd or provider environment', async (t) => {
  const { root, capture, options } = await fixture(t, 'Unexpected error no such column: project_id');
  const models = await listOpenCodeModels(options);
  assert.deepEqual(models, [{ id: 'project-provider/project-model', provider: 'project-provider', label: 'project-provider/project-model', variants: ['low', 'high'] }]);
  const calls = (await readFile(capture, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.git), ['original-git-context', devNull]);
  assert.ok(calls.every((call) => call.cwd === root && call.pwd === root && call.marker === 'preserved'));
  assert.ok(calls.every((call) => JSON.stringify(call.args) === JSON.stringify(['models', '--verbose'])));
  assert.equal(options.env.GIT_DIR, 'original-git-context', 'the workaround must not leak to worker execution');
});

test('OpenCode discovery does not retry other failures', async (t) => {
  const { capture, options } = await fixture(t, 'no such column: unrelated_column');
  await assert.rejects(listOpenCodeModels(options), /unrelated_column/);
  assert.equal((await readFile(capture, 'utf8')).trim().split('\n').length, 1);
});

test('OpenCode discovery leaves successful project-scoped calls unchanged', async (t) => {
  const { capture, options } = await fixture(t);
  await listOpenCodeModels(options);
  const calls = (await readFile(capture, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].git, 'original-git-context');
});
