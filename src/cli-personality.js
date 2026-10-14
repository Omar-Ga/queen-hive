// queenctl personality: which Queen personality is active. Shipped
// personalities live in skills/queen/personalities; the user's own live in
// $QUEEN_DATA_DIR/personalities and win over a shipped one with the same ID.
// The active ID is kept in $QUEEN_DATA_DIR/personality. Local files only, so
// it works while the service is down.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ID = /^[a-zA-Z0-9_-]{1,100}$/;
const DEFAULT_ID = 'default';
const shippedDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'queen', 'personalities');

function parse(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text.replace(/\r\n/g, '\n'));
  const fields = {};
  for (const line of match ? match[1].split('\n') : []) {
    const at = line.indexOf(':');
    if (at > 0) fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return fields;
}

async function scan(dir, source) {
  let names;
  try { names = await readdir(dir); } catch { return []; }
  const found = [];
  for (const file of names.filter((name) => name.endsWith('.md')).sort()) {
    const id = file.slice(0, -3);
    if (!ID.test(id)) continue;
    const text = await readFile(path.join(dir, file), 'utf8');
    const fields = parse(text);
    found.push({ id, name: fields.name || id, description: fields.description || '', source, path: path.join(dir, file), text });
  }
  return found;
}

async function all(userDir) {
  const byId = new Map();
  for (const item of [...await scan(shippedDir, 'shipped'), ...await scan(userDir, 'user')]) byId.set(item.id, item);
  return byId;
}

async function activeId(dataDir) {
  try { return (await readFile(path.join(dataDir, 'personality'), 'utf8')).trim() || DEFAULT_ID; }
  catch { return DEFAULT_ID; }
}

export async function personalityCommand(args, { dataDir }) {
  const userDir = path.join(dataDir, 'personalities');
  const [action = 'show', id, ...extra] = args;
  if (extra.length) return false;
  const personalities = await all(userDir);
  const active = await activeId(dataDir);
  if (action === 'list') {
    if (id) return false;
    process.stdout.write(`${JSON.stringify({
      active, user_dir: userDir,
      personalities: [...personalities.values()].map(({ text, ...item }) => item),
    })}\n`);
    return true;
  }
  if (action === 'show') {
    let chosen = personalities.get(id || active);
    if (!chosen && id) throw new Error(`Unknown personality '${id}'. See queenctl personality list.`);
    if (!chosen) {
      process.stderr.write(`Active personality '${active}' was not found; showing '${DEFAULT_ID}'.\n`);
      chosen = personalities.get(DEFAULT_ID);
    }
    if (!chosen) throw new Error(`No personality files found in ${shippedDir}.`);
    process.stdout.write(chosen.text.endsWith('\n') ? chosen.text : `${chosen.text}\n`);
    return true;
  }
  if (action === 'use') {
    if (!id) return false;
    const chosen = personalities.get(id);
    if (!chosen) throw new Error(`Unknown personality '${id}'. See queenctl personality list.`);
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'personality'), `${id}\n`);
    process.stdout.write(`${JSON.stringify({ active: id, name: chosen.name, source: chosen.source })}\n`);
    return true;
  }
  return false;
}
