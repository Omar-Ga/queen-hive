// queenctl personality: shipped personalities, user overrides and switching.
// Local files only, so no service is started.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = promisify(execFile);

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'queen-personality-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const env = { ...process.env, QUEEN_DATA_DIR: dataDir };
  const q = async (...args) => {
    try { return await run(process.execPath, [path.join(repoRoot, 'src/cli.js'), 'personality', ...args], { env }); }
    catch (error) { return { failed: true, stdout: error.stdout, stderr: error.stderr }; }
  };
  return { dataDir, q };
}

test('shipped personalities have a name, a description and stay short', async () => {
  const dir = path.join(repoRoot, 'skills/queen/personalities');
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ['autopilot.md', 'default.md']);
  for (const file of files) {
    const text = await readFile(path.join(dir, file), 'utf8');
    assert.match(text, /^---\nname: .+\ndescription: .+\n---\n/, file);
    const words = text.split(/\s+/).length;
    assert.ok(words <= 700, `${file}: ${words} words`);
  }
});

test('default is active until another personality is chosen, and the choice persists', async (t) => {
  const { dataDir, q } = await fixture(t);
  assert.match((await q()).stdout, /^---\nname: Default\n/);
  const listed = JSON.parse((await q('list')).stdout);
  assert.equal(listed.active, 'default');
  assert.equal(listed.user_dir, path.join(dataDir, 'personalities'));
  assert.deepEqual(listed.personalities.map((p) => [p.id, p.source]), [['autopilot', 'shipped'], ['default', 'shipped']]);

  assert.deepEqual(JSON.parse((await q('use', 'autopilot')).stdout), { active: 'autopilot', name: 'Autopilot', source: 'shipped' });
  assert.match((await q('show')).stdout, /^---\nname: Autopilot\n/);
  assert.match((await q('show', 'default')).stdout, /name: Default/);

  const unknown = await q('use', 'pirate');
  assert.equal(unknown.failed, true);
  assert.match(unknown.stderr, /Unknown personality 'pirate'/);
  assert.equal(JSON.parse((await q('list')).stdout).active, 'autopilot');
});

test('user personalities are listed and replace a shipped one with the same id', async (t) => {
  const { dataDir, q } = await fixture(t);
  await mkdir(path.join(dataDir, 'personalities'));
  await writeFile(path.join(dataDir, 'personalities', 'terse.md'), '---\nname: Terse\ndescription: Few words.\n---\n\n# Terse\n');
  await writeFile(path.join(dataDir, 'personalities', 'default.md'), '---\nname: My default\ndescription: Mine.\n---\n\n# Mine\n');
  const listed = JSON.parse((await q('list')).stdout);
  assert.deepEqual(listed.personalities.map((p) => [p.id, p.source, p.name]),
    [['autopilot', 'shipped', 'Autopilot'], ['default', 'user', 'My default'], ['terse', 'user', 'Terse']]);
  assert.match((await q()).stdout, /name: My default/);
  await q('use', 'terse');
  await rm(path.join(dataDir, 'personalities', 'terse.md'));
  const fallback = await q();
  assert.match(fallback.stdout, /name: My default/);
  assert.match(fallback.stderr, /'terse' was not found/);
});
