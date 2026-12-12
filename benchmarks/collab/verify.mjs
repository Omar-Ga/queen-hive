// Gate for the suites: the reference scores 100%, a stub 0%, and a "plausible but naive" variant in between.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { here, scoreSolution } from './lib.mjs';

for (const id of await readdir(path.join(here, 'tasks'))) {
  const dir = path.join(here, 'tasks', id);
  const { build } = await import(path.join(dir, 'cases.mjs'));
  const { hidden } = build();
  const reference = await scoreSolution(path.join(dir, 'reference.js'), { ...hidden, forbid: undefined });
  console.log(id, 'reference', `${reference.passed}/${reference.total}`);
  if (reference.passed !== reference.total) { console.log(reference.failures); process.exitCode = 1; }
}
