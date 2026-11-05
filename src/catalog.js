// Shipped catalog: template agents (catalog/agents/*.md) and workflow
// templates (catalog/workflows/*.json) that reference them by ID.
//
// The catalog is read-only reference data. Using a template copies it into an
// ordinary workflow the user owns; nothing links back, so a later catalog
// change never alters saved workflows. Templates carry no model: a workflow
// built from them cannot be submitted until every worker has one.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ID = /^[a-zA-Z0-9_-]{1,100}$/;
const HANDOFF_MARK = '<!-- handoff -->';
const PLACEMENTS = new Set(['chain', 'after-run']);

function parseAgent(text, file) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (!match) throw new Error(`${file}: missing frontmatter.`);
  const fields = {};
  for (const line of match[1].split('\n')) {
    const at = line.indexOf(':');
    if (at < 1) throw new Error(`${file}: invalid frontmatter line '${line}'.`);
    fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  const [instructions, handoff = ''] = match[2].split(HANDOFF_MARK).map((part) => part.trim());
  const agent = {
    id: fields.id, name: fields.name, summary: fields.summary, placement: fields.placement,
    evaluator: fields.evaluator === 'true', edits: fields.edits || '', model_hint: fields.model_hint || '',
    order: Number(fields.order) || 999,
    instructions, handoff_prompt: handoff,
  };
  if (!ID.test(agent.id || '')) throw new Error(`${file}: invalid id.`);
  if (`${agent.id}.md` !== file) throw new Error(`${file}: id must match the file name.`);
  if (!agent.name || !agent.summary) throw new Error(`${file}: name and summary are required.`);
  if (!PLACEMENTS.has(agent.placement)) throw new Error(`${file}: placement must be chain or after-run.`);
  if (!instructions || instructions.length > 20_000 || handoff.length > 20_000) throw new Error(`${file}: instructions are required (max 20,000 characters).`);
  return agent;
}

function parseTemplate(text, file, agents) {
  const template = JSON.parse(text);
  if (!ID.test(template.id || '') || `${template.id}.json` !== file) throw new Error(`${file}: id must match the file name.`);
  if (!template.name || !template.summary || !template.when_to_use) throw new Error(`${file}: name, summary and when_to_use are required.`);
  if (!Array.isArray(template.workers) || !template.workers.length) throw new Error(`${file}: workers are required.`);
  const ids = new Set();
  for (const worker of [...template.workers, ...(template.after_run || [])]) {
    if (!ID.test(worker.id || '') || ids.has(worker.id)) throw new Error(`${file}: worker ids must be valid and unique.`);
    ids.add(worker.id);
    if (!agents.has(worker.agent)) throw new Error(`${file}: unknown agent '${worker.agent}'.`);
  }
  for (const worker of template.workers) {
    if (agents.get(worker.agent).placement !== 'chain') throw new Error(`${file}: '${worker.agent}' cannot be a chain worker.`);
  }
  for (const worker of template.after_run || []) {
    if (agents.get(worker.agent).placement !== 'after-run') throw new Error(`${file}: '${worker.agent}' cannot be an after-run worker.`);
  }
  if (template.mode !== undefined && !['chain', 'room'].includes(template.mode)) throw new Error(`${file}: mode must be chain or room.`);
  if (template.mode === 'room' && template.loop) throw new Error(`${file}: a team room has no repair loop.`);
  if (template.loop) {
    const evaluator = template.workers.find((worker) => worker.id === template.loop.from);
    if (!evaluator || !agents.get(evaluator.agent).evaluator) throw new Error(`${file}: the loop must start at an evaluator agent.`);
  }
  return template;
}

export function loadCatalog(dir) {
  const agents = new Map();
  for (const file of readdirSync(path.join(dir, 'agents')).filter((name) => name.endsWith('.md')).sort()) {
    const agent = parseAgent(readFileSync(path.join(dir, 'agents', file), 'utf8'), file);
    agents.set(agent.id, agent);
  }
  const templates = new Map();
  for (const file of readdirSync(path.join(dir, 'workflows')).filter((name) => name.endsWith('.json')).sort()) {
    const template = parseTemplate(readFileSync(path.join(dir, 'workflows', file), 'utf8'), file, agents);
    templates.set(template.id, template);
  }
  return { agents, templates };
}

export function agentSummary(agent) {
  const { instructions, handoff_prompt, ...summary } = agent;
  return summary;
}

// A worker node in workflow-create format. `type` is only a starting adapter;
// the model is deliberately empty.
export function agentWorker(agent, { id = agent.id, name = agent.name, type, position, context_sources = [], interval } = {}) {
  return {
    id, name, type, model: '', effort: '', variant: '',
    instructions: agent.instructions, ending_prompt: '', handoff_prompt: agent.handoff_prompt,
    handoff_enabled: true, context_sources, skills: [],
    ...(position ? { position } : {}),
    ...(agent.placement === 'after-run' ? { interval: interval ?? 5 } : {}),
  };
}

// Catalog listings follow each file's `order` (the general-purpose ones first).
export const byOrder = (a, b) => (a.order ?? 999) - (b.order ?? 999) || a.id.localeCompare(b.id);

export function templateSummary(template) {
  return {
    id: template.id, order: template.order ?? 999, mode: template.mode || 'chain', name: template.name, summary: template.summary, when_to_use: template.when_to_use,
    workers: template.workers.map((worker) => ({ id: worker.id, agent: worker.agent })),
    loop: template.loop ? { from: template.loop.from, to: template.loop.to, max_passes: template.loop.max_passes } : null,
    after_run: (template.after_run || []).map((worker) => ({ id: worker.id, agent: worker.agent })),
  };
}

// The template resolved into a workflow object accepted by workflow create.
export function templateWorkflow(template, agents, { type } = {}) {
  const nodes = template.workers.map((worker, index) => agentWorker(agents.get(worker.agent), {
    id: worker.id, name: worker.name || agents.get(worker.agent).name, type,
    position: { x: 140 + index * 380, y: 140 }, context_sources: worker.context_sources || [],
  }));
  const edges = nodes.slice(1).map((node, index) => ({ id: `${nodes[index].id}-${node.id}`, source: nodes[index].id, target: node.id }));
  if (template.loop) {
    edges.push({ id: 'repair', source: template.loop.from, target: template.loop.to, kind: 'loop',
      criteria: template.loop.criteria, max_passes: template.loop.max_passes, acceptance_checks: [] });
  }
  const after_run = (template.after_run || []).map((worker, index) => agentWorker(agents.get(worker.agent), {
    id: worker.id, name: worker.name || agents.get(worker.agent).name, type,
    position: { x: 140 + index * 380, y: 420 }, interval: worker.interval,
  }));
  return { name: template.name, mode: template.mode || 'chain', nodes, edges, after_run };
}
