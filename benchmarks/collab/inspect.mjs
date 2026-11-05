// Prints the size and make-up of each task's hidden suite: node benchmarks/collab/inspect.mjs
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { here } from './lib.mjs';

for (const id of await readdir(path.join(here, 'tasks'))) {
  const { build } = await import(path.join(here, 'tasks', id, 'cases.mjs'));
  const { visible, hidden } = build();
  const l = hidden.list;
  console.log(id, 'hidden', l.length, 'throws', l.filter((c) => c.throws).length, 'null', l.filter((c) => c.expect === null).length, 'visible', visible.length);
}
