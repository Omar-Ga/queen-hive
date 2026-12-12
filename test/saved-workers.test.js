import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSavedWorkers } from '../src/saved-workers.js';
import { inlineSkillText, skillsSection, SKILL_INLINE_LIMIT } from '../src/skills-prompt.js';

const DAY = 86_400_000;
const coder = { type: 'agy', model: 'gemini-3.8-flash-medium', instructions: '# Coder\nWrite small slices.', skills: ['tdd'] };

test('saved workers: identical setups share an entry, unused ones are archived, archived ones are kept', async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'queen-saved-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let clock = Date.parse('2026-11-01T00:00:00Z');
  const saved = createSavedWorkers({ dataDir, env: {}, now: () => clock });
  const first = saved.record(coder);
  assert.equal(saved.record({ ...coder, skills: [{ id: 'tdd' }] }).id, first.id, 'skills as IDs or snapshot entries are the same setup');
  assert.equal(saved.get(first.id).used, 2);
  assert.equal(saved.get(first.id).description, 'Coder');
  assert.notEqual(saved.record({ ...coder, model: 'gemini-3.8-flash-low' }).id, first.id);

  // naming takes over the unnamed entry and its record
  const named = saved.save({ id: 'fast-coder', description: 'Flash coder', source: coder });
  assert.equal(named.status, 200);
  assert.deepEqual([named.worker.used, saved.get(first.id)], [2, null]);
  assert.equal(saved.save({ id: 'fast-coder', description: 'x', source: { ...coder, model: 'other' } }).status, 409);
  assert.equal(saved.save({ id: 'fast-coder', description: 'x', source: { ...coder, model: 'other' }, replace: true }).status, 200);
  assert.equal(saved.save({ id: 'w-12345678', description: 'x', source: coder }).status, 400);
  assert.equal(saved.save({ id: 'ok', description: '', source: coder }).status, 400);

  // 8 days later the unnamed entry is archived; the named one lasts 30 days
  clock += 8 * DAY;
  assert.deepEqual(saved.list().map((w) => w.id), ['fast-coder']);
  assert.equal(saved.list({ archived: true }).length, 1);
  clock += 25 * DAY;
  assert.deepEqual(saved.list().map((w) => w.id), []);
  assert.equal(saved.restore('fast-coder').status, 200);
  assert.deepEqual(saved.list().map((w) => w.id), ['fast-coder'], 'restoring resets the clock');
  // using an archived setup again brings it back
  const archivedId = saved.list({ archived: true })[0].id;
  saved.record({ ...coder, model: 'gemini-3.8-flash-low' });
  assert.ok(saved.list().some((w) => w.id === archivedId));
});

test('saved workers: the archive limits come from the environment, 0 turns them off', async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'queen-saved-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let clock = Date.parse('2026-11-01T00:00:00Z');
  const saved = createSavedWorkers({ dataDir, env: { QUEEN_UNNAMED_WORKER_ARCHIVE_DAYS: '0' }, now: () => clock });
  saved.record(coder);
  clock += 400 * DAY;
  assert.equal(saved.list().length, 1);
});

test('skills in prompts: short skills inline, long ones by path', () => {
  assert.equal(inlineSkillText('---\nname: a\ndescription: b\n---\nDo X.'), 'Do X.');
  assert.equal(inlineSkillText('---\nname: a\n---\n' + 'y'.repeat(SKILL_INLINE_LIMIT + 1)), null);
  const section = skillsSection([
    { id: 'short', name: 'short', description: 'S', snapshotPath: '/snap/skills/short/SKILL.md', inline: 'Do X.' },
    { id: 'long', name: 'long', description: 'L', snapshotPath: '/snap/skills/long/SKILL.md' },
  ]);
  assert.match(section, /read the SKILL\.md file of every skill assigned to you[\s\S]*\/snap\/skills\/long\/SKILL\.md/);
  assert.match(section, /### short[\s\S]*Do X\./);
  assert.equal(skillsSection([]), '');
});
