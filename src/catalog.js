// Shipped worker roles (catalog/agents/*.md): frontmatter (id, name, summary, order,
// model_hint), then the role instructions. Read-only reference data. The UI's library
// shows them to the user; the Queen sees them only when the user turned shipped
// templates on, and uses one by copying it (`queenctl spawn --from <id>`). Roles carry
// no model and no queenctl commands.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ID = /^[a-zA-Z0-9_-]{1,100}$/;

function parseAgent(text, file) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (!match) throw new Error(`${file}: missing frontmatter.`);
  const fields = {};
  for (const line of match[1].split('\n')) {
    const at = line.indexOf(':');
    if (at < 1) throw new Error(`${file}: invalid frontmatter line '${line}'.`);
    fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  const instructions = match[2].trim();
  const agent = { id: fields.id, name: fields.name, summary: fields.summary, model_hint: fields.model_hint || '', order: Number(fields.order) || 999, instructions };
  if (!ID.test(agent.id || '')) throw new Error(`${file}: invalid id.`);
  if (`${agent.id}.md` !== file) throw new Error(`${file}: id must match the file name.`);
  if (!agent.name || !agent.summary) throw new Error(`${file}: name and summary are required.`);
  if (!instructions || instructions.length > 20_000) throw new Error(`${file}: instructions are required (max 20,000 characters).`);
  return agent;
}

export function loadCatalog(dir) {
  const agents = new Map();
  for (const file of readdirSync(path.join(dir, 'agents')).filter((name) => name.endsWith('.md')).sort()) {
    const agent = parseAgent(readFileSync(path.join(dir, 'agents', file), 'utf8'), file);
    agents.set(agent.id, agent);
  }
  return { agents };
}

export function agentSummary(agent) {
  const { instructions, ...summary } = agent;
  return summary;
}

// Listings follow each file's `order` (the general-purpose ones first).
export const byOrder = (a, b) => (a.order ?? 999) - (b.order ?? 999) || a.id.localeCompare(b.id);
