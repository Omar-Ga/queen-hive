import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { SKILL_COPY_MARKER } from '../src/cli-install.js';

const run = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-skill-copy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_URL: 'http://127.0.0.1:0' };
  for (const cli of ['AGY', 'CODEX', 'OPENCODE', 'CLAUDE']) env[`QUEEN_${cli}_PATH`] = path.join(root, `no-${cli}`);
  const q = async (...args) => {
    try {
      const { stdout } = await run(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...args], { env });
      return { code: 0, out: JSON.parse(stdout) };
    } catch (error) {
      return { code: error.code, out: error.stdout ? JSON.parse(error.stdout) : null, stderr: error.stderr };
    }
  };
  const dir = path.join(root, '.codex', 'skills');
  return { root, dir, q, install: (...args) => q('install-skill', ...args) };
}

test('copy installation is editable, isolated, and refreshed explicitly without changing shared skills', async (t) => {
  const { root, dir, install } = await fixture(t);
  const otherDir = path.join(root, '.claude', 'skills');
  await mkdir(dir, { recursive: true });
  await mkdir(otherDir, { recursive: true });
  assert.equal((await install()).code, 0);
  const source = await realpath(path.join(repoRoot, 'skills/queen'));
  const original = await readFile(path.join(source, 'SKILL.md'), 'utf8');

  const copied = await install('--dir', dir, '--copy');
  assert.equal(copied.code, 0);
  assert.deepEqual(copied.out.results.map((r) => [r.skill, r.status, r.mode]), [
    ['queen', 'refreshed', 'copy'], ['queen-setup', 'refreshed', 'copy'],
  ]);
  for (const skill of ['queen', 'queen-setup']) {
    assert.equal((await lstat(path.join(dir, skill))).isSymbolicLink(), false);
    assert.equal((await lstat(path.join(dir, skill))).isDirectory(), true);
    const marker = JSON.parse(await readFile(path.join(dir, skill, SKILL_COPY_MARKER), 'utf8'));
    assert.deepEqual(marker, { version: 1, skill, source_root: await realpath(repoRoot) });
    assert.equal(await readFile(path.join(marker.source_root, 'src/cli.js'), 'utf8'), await readFile(path.join(repoRoot, 'src/cli.js'), 'utf8'));
  }
  const installed = path.join(dir, 'queen', 'SKILL.md');
  const customized = original.replace(/<!-- queen-wait:start -->[\s\S]*?<!-- queen-wait:end -->/,
    '<!-- queen-wait:start -->\nLocal native waiting recipe.\n<!-- queen-wait:end -->');
  await writeFile(installed, customized);
  await writeFile(path.join(dir, 'queen', 'local-only.md'), 'Removed by refresh.');
  assert.equal(await readFile(path.join(source, 'SKILL.md'), 'utf8'), original);
  assert.equal(await realpath(path.join(otherDir, 'queen')), source);
  assert.equal(await readFile(path.join(otherDir, 'queen', 'SKILL.md'), 'utf8'), original);
  assert.equal(await readFile(path.join(dir, 'queen', 'references/monitoring.md'), 'utf8'),
    await readFile(path.join(source, 'references/monitoring.md'), 'utf8'));

  // The default linking command preserves an already-customized managed copy.
  assert.equal((await install()).code, 0);
  assert.equal(await readFile(installed, 'utf8'), customized);
  const refreshed = await install('--dir', dir, '--copy');
  assert.equal(refreshed.code, 0);
  assert.ok(refreshed.out.results.every((r) => r.status === 'refreshed'));
  assert.equal(await readFile(installed, 'utf8'), original);
  await assert.rejects(lstat(path.join(dir, 'queen', 'local-only.md')), { code: 'ENOENT' });
  assert.deepEqual((await readdir(dir)).sort(), ['queen', 'queen-setup']);
  assert.equal(await readFile(path.join(otherDir, 'queen', 'SKILL.md'), 'utf8'), original);
});

test('copy mode requires an explicit directory and installs fresh copies there', async (t) => {
  const { dir, install } = await fixture(t);
  const missing = await install('--copy');
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--copy requires --dir/);
  await assert.rejects(lstat(dir), { code: 'ENOENT' });
  const first = await install('--dir', dir, '--copy');
  assert.equal(first.code, 0);
  assert.ok(first.out.results.every((r) => r.status === 'installed' && r.mode === 'copy'));
});

test('copy mode preserves unrelated directories and link targets, including with force', async (t) => {
  const { root, dir, install } = await fixture(t);
  const unrelated = path.join(dir, 'queen');
  await mkdir(unrelated, { recursive: true });
  await writeFile(path.join(unrelated, 'SKILL.md'), 'User skill');
  // A corrupt or foreign marker does not grant permission to overwrite a directory.
  const markerFile = path.join(unrelated, SKILL_COPY_MARKER);
  for (const marker of ['not json', JSON.stringify({ version: 1, skill: 'queen', source_root: root }),
    JSON.stringify({ version: 1, skill: 'queen-setup', source_root: repoRoot })]) {
    await writeFile(markerFile, marker);
    const result = await install('--dir', dir, '--copy', '--force');
    assert.equal(result.code, 1);
    assert.equal(result.out.results[0].status, 'skipped');
    assert.equal(await readFile(path.join(unrelated, 'SKILL.md'), 'utf8'), 'User skill');
  }
  await rm(unrelated, { recursive: true });
  const elsewhere = path.join(root, 'elsewhere');
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, 'keep.md'), 'Unrelated target');
  await symlink(elsewhere, unrelated);
  const refused = await install('--dir', dir, '--copy');
  assert.equal(refused.code, 1);
  assert.equal(await realpath(unrelated), elsewhere);
  const forced = await install('--dir', dir, '--copy', '--force');
  assert.equal(forced.code, 0);
  assert.equal((await lstat(unrelated)).isDirectory(), true);
  assert.equal(await readFile(path.join(elsewhere, 'keep.md'), 'utf8'), 'Unrelated target');
});

test('copy installation refuses to replace the shipped sources through a directory alias', async (t) => {
  const { root, install } = await fixture(t);
  const alias = path.join(root, 'source-skills');
  await symlink(path.join(repoRoot, 'skills'), alias);
  const result = await install('--dir', alias, '--copy', '--force');
  assert.equal(result.code, 1);
  assert.ok(result.out.results.every((r) => r.status === 'skipped'));
  const nested = path.join(alias, 'queen', path.basename(root));
  const nestedResult = await install('--dir', nested, '--copy');
  assert.equal(nestedResult.code, 1);
  assert.ok(nestedResult.out.results.every((r) => r.status === 'skipped'));
  await assert.rejects(lstat(nested), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(repoRoot, 'skills/queen', SKILL_COPY_MARKER)), { code: 'ENOENT' });
});

test('doctor recognizes readable managed copies and rejects damaged or foreign installations', async (t) => {
  const { root, dir, q, install } = await fixture(t);
  assert.equal((await install('--dir', dir, '--copy')).code, 0);
  const skillCheck = async () => (await q('doctor')).out.checks.find((check) => check.name === 'skills');
  assert.equal((await skillCheck()).ok, true);
  const entry = path.join(dir, 'queen', 'SKILL.md');
  const content = await readFile(entry, 'utf8');
  await rm(entry);
  assert.equal((await skillCheck()).ok, false);
  await writeFile(entry, content);
  const markerFile = path.join(dir, 'queen', SKILL_COPY_MARKER);
  await writeFile(markerFile, JSON.stringify({ version: 1, skill: 'queen', source_root: root }));
  assert.equal((await skillCheck()).ok, false);
});
