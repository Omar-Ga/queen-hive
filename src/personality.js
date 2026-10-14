// Queen personalities. Shipped ones live in skills/queen/personalities; the
// user's own live in $QUEEN_DATA_DIR/personalities and win over a shipped one
// with the same ID. The active ID is kept in $QUEEN_DATA_DIR/personality.
// Plain files, shared by queenctl (which works without the service) and the
// service's UI routes.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ID = /^[a-zA-Z0-9_-]{1,100}$/;
export const DEFAULT_PERSONALITY = 'default';
export const shippedPersonalityDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'queen', 'personalities');

function frontmatter(text) {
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
    const fields = frontmatter(text);
    found.push({ id, name: fields.name || id, description: fields.description || '', source, path: path.join(dir, file), text });
  }
  return found;
}

export const userPersonalityDir = (dataDir) => path.join(dataDir, 'personalities');

// Map of ID to personality (with its full text), user files replacing shipped.
export async function loadPersonalities(dataDir) {
  const byId = new Map();
  for (const item of [...await scan(shippedPersonalityDir, 'shipped'), ...await scan(userPersonalityDir(dataDir), 'user')]) byId.set(item.id, item);
  return byId;
}

export async function activePersonalityId(dataDir) {
  try { return (await readFile(path.join(dataDir, 'personality'), 'utf8')).trim() || DEFAULT_PERSONALITY; }
  catch { return DEFAULT_PERSONALITY; }
}

// Listing without file text, as queenctl and the UI show it.
export async function personalityListing(dataDir) {
  const personalities = await loadPersonalities(dataDir);
  return {
    active: await activePersonalityId(dataDir),
    user_dir: userPersonalityDir(dataDir),
    personalities: [...personalities.values()].map(({ text, ...item }) => item),
  };
}

export async function setActivePersonality(dataDir, id) {
  const chosen = (await loadPersonalities(dataDir)).get(id);
  if (!chosen) throw new Error(`Unknown personality '${id}'. See queenctl personality list.`);
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'personality'), `${id}\n`);
  return { active: id, name: chosen.name, source: chosen.source };
}
