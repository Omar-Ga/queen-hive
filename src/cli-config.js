// queenctl configuration commands: the shipped catalog, workflow editing,
// jobs, and warehouse skills. Editing commands change one thing each by
// reading the workflow, applying the change, and saving it with the version
// they read, so a concurrent edit is rejected instead of overwritten. They
// print a compact summary; `workflow show` prints the complete workflow.
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const WORKER_ID = /^[a-zA-Z0-9_-]{1,100}$/;
const json = (body, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const enc = encodeURIComponent;

class UsageError extends Error {}
const fail = (message) => { throw new UsageError(message); };

// Splits arguments into positionals and flags. `spec` maps a flag to 'value',
// 'bool', 'list' (repeatable) or 'optional' (value may be omitted).
function parseArgs(args, spec) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const kind = spec[arg];
    if (!kind) fail(`Unknown option ${arg}.`);
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (kind === 'bool') { flags[key] = true; continue; }
    const next = args[i + 1];
    const hasValue = next !== undefined && !next.startsWith('--');
    if (kind === 'optional') { flags[key] = hasValue ? args[++i] : true; continue; }
    if (!hasValue) fail(`${arg} needs a value.`);
    i += 1;
    if (kind === 'list') (flags[key] ||= []).push(next);
    else if (key in flags) fail(`${arg} was given twice.`);
    else flags[key] = next;
  }
  return { positional, flags };
}

async function readText(file, label) {
  try { return (await readFile(path.resolve(process.cwd(), file), 'utf8')).trim(); }
  catch (error) { throw new Error(`Failed to read ${label} file '${file}': ${error.message}`); }
}

// Workers in chain order. Forward edges define the order; a draft whose
// workers are not yet connected falls back to stored order.
function chainOrder(workflow) {
  const nodes = workflow.nodes || [];
  const forward = (workflow.edges || []).filter((edge) => edge.kind !== 'loop');
  const next = new Map(forward.map((edge) => [edge.source, edge.target]));
  const targets = new Set(forward.map((edge) => edge.target));
  const starts = nodes.filter((node) => !targets.has(node.id));
  if (nodes.length <= 1 || starts.length !== 1 || forward.length !== nodes.length - 1) return nodes.map((node) => node.id);
  const order = [];
  for (let id = starts[0].id; id && !order.includes(id); id = next.get(id)) order.push(id);
  return order.length === nodes.length ? order : nodes.map((node) => node.id);
}

export function brief(workflow, { detail = false, defaultId } = {}) {
  const worker = (node) => ({
    id: node.id, name: node.name, adapter: node.type, model: node.model || null,
    ...(node.effort ? { effort: node.effort } : {}), ...(node.variant ? { variant: node.variant } : {}),
    ...(node.interval !== undefined ? { interval: node.interval } : {}),
    ...(detail ? {
      instructions_chars: (node.instructions || '').length, handoff_prompt_chars: (node.handoff_prompt || '').length,
      ending_prompt_chars: (node.ending_prompt || '').length, handoff_enabled: node.handoff_enabled !== false,
      context_sources: node.context_sources || [], skills: node.skills || [],
    } : {}),
  });
  const byId = new Map((workflow.nodes || []).map((node) => [node.id, node]));
  const loop = (workflow.edges || []).find((edge) => edge.kind === 'loop');
  const missing = workflow.missing_models
    || [...(workflow.nodes || []), ...(workflow.after_run || []), ...(workflow.before_run ? [workflow.before_run] : [])].filter((node) => !node.model).map((node) => node.id);
  return {
    id: workflow.id, name: workflow.name, version: workflow.version, mode: workflow.mode || 'chain',
    ...(defaultId !== undefined ? { default: workflow.id === defaultId } : {}),
    chain: chainOrder(workflow).map((id) => worker(byId.get(id))),
    loop: loop ? {
      from: loop.source, to: loop.target, max_passes: loop.max_passes ?? 3,
      ...(detail ? { criteria: loop.criteria, acceptance_checks: loop.acceptance_checks || [] } : { checks: (loop.acceptance_checks || []).length }),
    } : null,
    before_run: workflow.before_run ? { ...worker(workflow.before_run), required: workflow.before_run.required === true } : null,
    after_run: (workflow.after_run || []).map(worker),
    missing_models: missing,
    ...(workflow.unknown_models?.length ? { unknown_models: workflow.unknown_models } : {}),
    runnable: (workflow.nodes || []).length > 0 && missing.length === 0,
  };
}

export async function configCommand(command, args, { request, resolveWorkflow, readJsonFile }) {
  let adapters = null;
  const adapterList = async () => (adapters ||= (await request('/v1/adapters')).adapters || []);
  const adapterMeta = async (type) => {
    const meta = (await adapterList()).find((item) => item.id === type);
    if (!meta) fail(`Unknown adapter '${type}'. Must be ${(await adapterList()).map((item) => item.id).join(', ')}.`);
    return meta;
  };

  // "[worker=]adapter:model[@level]". The level is the adapter's thinking
  // level: `effort` for Codex and Claude Code, `variant` for OpenCode.
  const parseModel = async (text, { allowWorker = false } = {}) => {
    let worker = null;
    let rest = text;
    const eq = text.indexOf('=');
    if (allowWorker && eq > 0 && !text.slice(0, eq).includes(':')) { worker = text.slice(0, eq); rest = text.slice(eq + 1); }
    const colon = rest.indexOf(':');
    if (colon < 1) fail(`Model '${text}' must look like adapter:model, for example agy:gemini-3.8-flash-medium or codex:gpt-6-luna@high.`);
    const type = rest.slice(0, colon);
    const meta = await adapterMeta(type);
    let model = rest.slice(colon + 1);
    let level = '';
    const at = model.lastIndexOf('@');
    if (at > 0) { level = model.slice(at + 1); model = model.slice(0, at); }
    if (!model) fail(`Model '${text}' is missing the model ID.`);
    if (level && !meta.supportsEffort && !meta.supportsVariant) fail(`Adapter '${type}' has no thinking level.`);
    return { worker, type, model, effort: level && meta.supportsEffort ? level : '', variant: level && !meta.supportsEffort ? level : '' };
  };
  const applyModel = (node, choice) => Object.assign(node, { type: choice.type, model: choice.model, effort: choice.effort, variant: choice.variant });

  const load = async (selector) => {
    const found = await resolveWorkflow(selector);
    const data = await request(`/v1/workflows/${enc(found.id)}`);
    return { workflow: data.workflow, defaultId: data.default_id };
  };

  // Rebuilds forward edges from `order` and saves. `loop` is the loop edge to
  // keep (or null); a loop whose endpoint left the chain is dropped.
  const save = async (workflow, order, loop, notes = []) => {
    const present = new Set(order);
    let keptLoop = loop;
    if (loop && (!present.has(loop.source) || !present.has(loop.target))) {
      keptLoop = null;
      notes.push('The repair loop was removed because one of its workers left the chain.');
    }
    const edges = order.slice(1).map((id, index) => ({ id: `${order[index]}-${id}`, source: order[index], target: id }));
    if (keptLoop) edges.push(keptLoop);
    const byId = new Map(workflow.nodes.map((node) => [node.id, node]));
    const body = {
      workflow: { id: workflow.id, name: workflow.name, nodes: order.map((id) => byId.get(id)), edges, before_run: workflow.before_run ?? null, after_run: workflow.after_run || [] },
      expected_version: workflow.version,
    };
    const data = await request(`/v1/workflows/${enc(workflow.id)}`, json(body, 'PUT'));
    print({ ok: true, ...brief(data.workflow, { defaultId: data.default_id }), ...(notes.length ? { notes } : {}) });
  };
  const loopOf = (workflow) => (workflow.edges || []).find((edge) => edge.kind === 'loop') || null;
  const findWorker = (workflow, id) => {
    const chain = (workflow.nodes || []).find((node) => node.id === id);
    const after = (workflow.after_run || []).find((node) => node.id === id);
    const before = workflow.before_run?.id === id ? workflow.before_run : null;
    if (!chain && !after && !before) fail(`Workflow '${workflow.name}' has no worker '${id}'. Workers: ${[...(workflow.nodes || []), ...(workflow.after_run || []), ...(workflow.before_run ? [workflow.before_run] : [])].map((node) => node.id).join(', ') || 'none'}.`);
    return { node: chain || after || before, afterRun: Boolean(after), beforeRun: Boolean(before) };
  };

  if (command === 'workflows') {
    if (args.length > 1 || (args.length === 1 && args[0] !== 'list')) return false;
    const data = await request('/v1/workflows');
    return print({
      default_id: data.default_id,
      workflows: (data.workflows || []).map((w) => brief(w, { defaultId: data.default_id })),
    });
  }
  if (command === 'agents' && args.length === 0) {
    const data = await request('/v1/catalog');
    return print({ agents: data.agents });
  }
  if (command === 'agent' && args[0] === 'show' && args.length === 2) {
    return print(await request(`/v1/catalog/agents/${enc(args[1])}`));
  }
  if (command === 'templates' && args.length === 0) {
    const data = await request('/v1/catalog');
    return print({ templates: data.templates });
  }
  if (command === 'template' && args[0] === 'show') {
    const { positional, flags } = parseArgs(args.slice(1), { '--adapter': 'value' });
    if (positional.length !== 1) return false;
    return print(await request(`/v1/catalog/templates/${enc(positional[0])}${flags.adapter ? `?type=${enc(flags.adapter)}` : ''}`));
  }
  if (command === 'jobs' && args[0] === 'prune') {
    // Removes the scratch workspaces (.queen/jobs/<id>) of finished jobs.
    const { positional, flags } = parseArgs(args.slice(1), { '--job': 'value', '--older-than': 'value', '--all-projects': 'bool', '--dry-run': 'bool' });
    if (positional.length) return false;
    const body = { dry_run: Boolean(flags.dryRun) };
    if (flags.job !== undefined) body.job_id = flags.job;
    else {
      const days = flags.olderThan === undefined ? 7 : Number(flags.olderThan);
      if (!Number.isFinite(days) || days < 0) fail('--older-than needs a number of days, zero or more.');
      body.older_than_days = days;
      if (!flags.allProjects) body.project_root = await realpath(process.cwd());
    }
    return print(await request('/v1/workspaces/prune', json(body)));
  }
  if (command === 'jobs') {
    const { positional, flags } = parseArgs(args, { '--status': 'value', '--limit': 'value' });
    const limit = flags.limit === undefined ? 20 : Number(flags.limit);
    if (positional.length || !Number.isInteger(limit) || limit < 1) return false;
    const data = await request(`/v1/jobs?limit=${limit}${flags.status ? `&status=${enc(flags.status)}` : ''}`);
    const jobs = (data.jobs || []).map((job) => ({
      job_id: job.job_id, status: job.status, workflow: job.workflow_name || null, project_root: job.project_root,
      created_at: job.created_at, ...(job.activity ? { activity: job.activity } : {}), ...(job.error ? { error: String(job.error).slice(0, 300) } : {}),
    }));
    return print({ jobs });
  }
  if (command === 'skills') {
    if (args.length === 0) return print(await request('/v1/warehouse/skills'));
    if (args[0] === 'import' && args.length === 2) {
      return print(await request('/v1/warehouse/skills/import', json({ path: await realpath(args[1]) })));
    }
    return false;
  }
  if (command !== 'workflow') return false;

  const [action, ...rest] = args;
  if (action === 'show') {
    const { positional, flags } = parseArgs(rest, { '--brief': 'bool' });
    if (positional.length !== 1) return false;
    const { workflow, defaultId } = await load(positional[0]);
    return print(flags.brief ? brief(workflow, { detail: true, defaultId }) : { workflow, default_id: defaultId });
  }
  if (action === 'create') {
    const { positional, flags } = parseArgs(rest, { '--from': 'value', '--name': 'value', '--adapter': 'value', '--model': 'list' });
    let workflow;
    if (flags.from) {
      if (positional.length) return false;
      const data = await request(`/v1/catalog/templates/${enc(flags.from)}${flags.adapter ? `?type=${enc(flags.adapter)}` : ''}`);
      workflow = data.workflow;
      const workers = [...workflow.nodes, ...workflow.after_run];
      for (const text of flags.model || []) {
        const choice = await parseModel(text, { allowWorker: true });
        const targets = choice.worker ? workers.filter((node) => node.id === choice.worker) : workers;
        if (!targets.length) fail(`Template '${flags.from}' has no worker '${choice.worker}'. Workers: ${workers.map((node) => node.id).join(', ')}.`);
        for (const node of targets) applyModel(node, choice);
      }
    } else {
      if (positional.length !== 1 || flags.adapter || flags.model) return false;
      workflow = await readJsonFile(positional[0]);
      if (workflow.workflow && typeof workflow.workflow === 'object') workflow = workflow.workflow;
      if (flags.name) delete workflow.id;
    }
    if (flags.name) workflow.name = flags.name;
    const data = await request('/v1/workflows', json({ workflow }));
    return print(flags.from ? { ok: true, ...brief(data.workflow, { defaultId: data.default_id }) } : data);
  }
  if (action === 'update' && rest.length === 2) {
    const found = await resolveWorkflow(rest[0]);
    const update = await readJsonFile(rest[1]);
    // `workflow show` output is accepted as is: its version is the expected one.
    const expected = update.expected_version ?? update.workflow?.version;
    if (!update.workflow || !Number.isSafeInteger(expected) || expected < 1) {
      throw new Error('Update JSON must contain workflow and a positive expected_version (or be workflow show output).');
    }
    return print(await request(`/v1/workflows/${enc(found.id)}`, json({ workflow: update.workflow, expected_version: expected }, 'PUT')));
  }
  if (action === 'validate' && rest.length === 1) {
    const file = await readJsonFile(rest[0]);
    const result = await request('/v1/workflows/validate', json({ workflow: file.workflow && typeof file.workflow === 'object' ? file.workflow : file }));
    print(result);
    if (!result.valid) process.exitCode = 1;
    return true;
  }
  if (action === 'delete' && rest.length === 1) {
    const found = await resolveWorkflow(rest[0]);
    const data = await request(`/v1/workflows/${enc(found.id)}`, { method: 'DELETE' });
    return print({ ok: true, deleted: found.id, default_id: data.default_id, workflows: (data.workflows || []).map((item) => ({ id: item.id, name: item.name })) });
  }
  if (action === 'default' && rest.length === 1) {
    const found = await resolveWorkflow(rest[0]);
    const data = await request(`/v1/workflows/${enc(found.id)}/default`, { method: 'POST' });
    return print({ ok: true, default_id: data.default_id, name: found.name });
  }
  if (action === 'rename' && rest.length === 2) {
    const { workflow } = await load(rest[0]);
    const data = await request(`/v1/workflows/${enc(workflow.id)}`, json({ workflow: { id: workflow.id, name: rest[1] }, expected_version: workflow.version }, 'PUT'));
    return print({ ok: true, ...brief(data.workflow, { defaultId: data.default_id }) });
  }
  if (action === 'mode' && rest.length === 2) {
    if (!['chain', 'room', 'talkback', 'led', 'led-direct'].includes(rest[1])) fail('Mode must be chain (workers run in order with handoffs), room (workers talk to each other), talkback (workers run in order, pass final messages and can talk to each other), led (the Queen relays between workers and replies to them like a user) or led-direct (led, and workers may also talk to each other).');
    const { workflow } = await load(rest[0]);
    const data = await request(`/v1/workflows/${enc(workflow.id)}`, json({ workflow: { id: workflow.id, mode: rest[1] }, expected_version: workflow.version }, 'PUT'));
    return print({ ok: true, ...brief(data.workflow, { defaultId: data.default_id }) });
  }
  if (action === 'preview' && rest.length === 2) {
    const { workflow } = await load(rest[0]);
    const { afterRun } = findWorker(workflow, rest[1]);
    if (afterRun) fail('Preview covers chain and before-run workers only.');
    const data = await request('/v1/workflows/preview', json({ workflow, node_id: rest[1] }));
    process.stdout.write(`${data.prompt}\n`);
    return true;
  }
  if (action === 'add') {
    const { positional, flags } = parseArgs(rest, { '--id': 'value', '--name': 'value', '--after': 'value', '--first': 'bool', '--model': 'value', '--interval': 'value', '--before-run': 'bool', '--instructions-file': 'value' });
    if ((positional.length !== 2 && !(flags.beforeRun && positional.length === 1)) || (flags.after && flags.first)) return false;
    const { workflow } = await load(positional[0]);
    const choice = flags.model ? await parseModel(flags.model) : null;
    if (flags.beforeRun && workflow.before_run) fail('This workflow already has a before-run agent. Edit or remove it first.');
    if (flags.beforeRun && (flags.after || flags.first || flags.interval !== undefined)) fail('Before-run agents have no chain position or interval.');
    if (flags.instructionsFile && !flags.beforeRun) fail('--instructions-file on add requires --before-run.');
    const { agent, worker } = positional[1]
      ? await request(`/v1/catalog/agents/${enc(positional[1])}${choice ? `?type=${enc(choice.type)}` : ''}`)
      : { agent: { id: 'before-run', name: 'Before-run' }, worker: { type: choice?.type || (await adapterList())[0].id, model: '', instructions: '', skills: [] } };
    if (flags.instructionsFile) worker.instructions = await readText(flags.instructionsFile, 'instructions');
    const taken = new Set([...workflow.nodes, ...workflow.after_run, ...(workflow.before_run ? [workflow.before_run] : [])].map((node) => node.id));
    let id = flags.id || agent.id;
    if (!WORKER_ID.test(id)) fail(`Worker ID '${id}' may contain only letters, numbers, underscores and hyphens.`);
    if (flags.id && taken.has(id)) fail(`Workflow '${workflow.name}' already has a worker '${id}'.`);
    for (let n = 2; taken.has(id); n += 1) id = `${agent.id}-${n}`;
    Object.assign(worker, { id, name: flags.name || (id === agent.id ? agent.name : `${agent.name} ${id.slice(agent.id.length + 1)}`) });
    if (choice) applyModel(worker, choice);
    const order = chainOrder(workflow);
    if (flags.beforeRun) {
      const { interval, position, context_sources, handoff_enabled, ...config } = worker;
      workflow.before_run = config;
    } else if (agent.placement === 'after-run') {
      if (flags.after || flags.first) fail(`'${agent.name}' is an after-run agent; it has no position in the chain.`);
      if (flags.interval !== undefined) worker.interval = Number(flags.interval);
      workflow.after_run = [...workflow.after_run, { ...worker, position: { x: 140 + workflow.after_run.length * 380, y: 420 } }];
    } else {
      if (flags.interval !== undefined) fail('--interval applies to after-run agents only.');
      let index = order.length;
      if (flags.first) index = 0;
      else if (flags.after) { index = order.indexOf(flags.after) + 1; if (index === 0) fail(`Workflow '${workflow.name}' has no chain worker '${flags.after}'.`); }
      const previous = workflow.nodes.find((node) => node.id === order[index - 1]);
      const position = previous?.position ? { x: previous.position.x + 380, y: previous.position.y } : { x: 140, y: 140 };
      while (workflow.nodes.some((node) => Math.abs((node.position?.x ?? -1e9) - position.x) < 60 && Math.abs((node.position?.y ?? -1e9) - position.y) < 60)) position.y += 180;
      workflow.nodes = [...workflow.nodes, { ...worker, position }];
      order.splice(index, 0, id);
    }
    return save(workflow, order, loopOf(workflow));
  }
  if (action === 'remove' && rest.length === 2) {
    const { workflow } = await load(rest[0]);
    const { afterRun, beforeRun } = findWorker(workflow, rest[1]);
    const notes = [];
    if (beforeRun) workflow.before_run = null;
    else if (afterRun) workflow.after_run = workflow.after_run.filter((node) => node.id !== rest[1]);
    else {
      workflow.nodes = workflow.nodes.filter((node) => node.id !== rest[1]);
      for (const node of workflow.nodes) {
        if ((node.context_sources || []).includes(rest[1])) {
          node.context_sources = node.context_sources.filter((id) => id !== rest[1]);
          notes.push(`'${node.id}' no longer takes extra context from '${rest[1]}'.`);
        }
      }
    }
    return save(workflow, chainOrder(workflow).filter((id) => id !== rest[1]), loopOf(workflow), notes);
  }
  if (action === 'move') {
    const { positional, flags } = parseArgs(rest, { '--after': 'value', '--first': 'bool' });
    if (positional.length !== 2 || Boolean(flags.after) === Boolean(flags.first)) return false;
    const { workflow } = await load(positional[0]);
    const placement = findWorker(workflow, positional[1]);
    if (placement.afterRun || placement.beforeRun) fail('Only chain workers have a position in the chain.');
    const order = chainOrder(workflow).filter((id) => id !== positional[1]);
    const index = flags.first ? 0 : order.indexOf(flags.after) + 1;
    if (!flags.first && index === 0) fail(`Workflow '${workflow.name}' has no chain worker '${flags.after}'.`);
    order.splice(index, 0, positional[1]);
    return save(workflow, order, loopOf(workflow));
  }
  if (action === 'set') {
    const { positional, flags } = parseArgs(rest, { '--agent': 'value', '--instructions-file': 'value', '--handoff-file': 'value', '--ending-file': 'value' });
    if (positional.length < 2) return false;
    const { workflow } = await load(positional[0]);
    const { node, afterRun, beforeRun } = findWorker(workflow, positional[1]);
    const changes = positional.slice(2);
    if (!changes.length && !Object.keys(flags).length) fail('Nothing to set. Give key=value pairs or --agent/--instructions-file/--handoff-file/--ending-file.');
    if (flags.agent) {
      const { agent } = await request(`/v1/catalog/agents/${enc(flags.agent)}`);
      Object.assign(node, { instructions: agent.instructions, handoff_prompt: agent.handoff_prompt });
    }
    if (flags.instructionsFile) node.instructions = await readText(flags.instructionsFile, 'instructions');
    if (flags.handoffFile) node.handoff_prompt = await readText(flags.handoffFile, 'handoff prompt');
    if (flags.endingFile) node.ending_prompt = await readText(flags.endingFile, 'ending prompt');
    const list = (value) => (value ? value.split(',').map((item) => item.trim()).filter(Boolean) : []);
    for (const change of changes) {
      const eq = change.indexOf('=');
      if (eq < 1) fail(`'${change}' must be key=value.`);
      const key = change.slice(0, eq);
      const value = change.slice(eq + 1);
      if (key === 'model') {
        if ((await adapterList()).some((item) => value.startsWith(`${item.id}:`))) applyModel(node, await parseModel(value));
        else node.model = value;
      } else if (key === 'adapter') { await adapterMeta(value); Object.assign(node, { type: value, model: '', effort: '', variant: '' }); }
      else if (key === 'effort' || key === 'variant' || key === 'name') node[key] = value;
      else if (key === 'handoff') {
        if (beforeRun) fail('Before-run agents always require a report.');
        if (!['on', 'off'].includes(value)) fail('handoff must be on or off.');
        node.handoff_enabled = value === 'on';
      } else if (key === 'context') { if (beforeRun) fail('Before-run agents have no upstream context.'); node.context_sources = list(value); }
      else if (key === 'skills') node.skills = list(value);
      else if (key === 'required') {
        if (!beforeRun) fail('required applies to the before-run agent only.');
        if (!['on', 'off'].includes(value)) fail('required must be on or off.');
        node.required = value === 'on';
      } else if (key === 'interval') {
        if (!afterRun) fail('interval applies to after-run workers only.');
        node.interval = Number(value);
      } else fail(`Unknown setting '${key}'. Use model, adapter, effort, variant, name, handoff, context, skills, required or interval.`);
    }
    return save(workflow, chainOrder(workflow), loopOf(workflow));
  }
  if (action === 'loop') {
    const { positional, flags } = parseArgs(rest, { '--from': 'value', '--to': 'value', '--max-passes': 'value', '--criteria': 'value', '--criteria-file': 'value', '--checks': 'value', '--remove': 'bool' });
    if (positional.length !== 1) return false;
    const { workflow } = await load(positional[0]);
    const current = loopOf(workflow);
    if (flags.remove) {
      if (Object.keys(flags).length > 1) fail('--remove takes no other options.');
      return save(workflow, chainOrder(workflow), null);
    }
    const criteria = flags.criteriaFile ? await readText(flags.criteriaFile, 'criteria') : (flags.criteria ?? current?.criteria);
    const source = flags.from || current?.source;
    const target = flags.to || current?.target;
    if (!source || !target) fail('A new loop needs --from <evaluator> and --to <worker that receives repair feedback>.');
    if (!criteria) fail('A new loop needs --criteria <text> or --criteria-file <file>: what the evaluator accepts against.');
    const loop = {
      id: current?.id || 'repair', source, target, kind: 'loop', criteria,
      max_passes: flags.maxPasses !== undefined ? Number(flags.maxPasses) : (current?.max_passes ?? 3),
      acceptance_checks: flags.checks ? await readJsonFile(flags.checks) : (current?.acceptance_checks || []),
    };
    return save(workflow, chainOrder(workflow), loop);
  }
  return false;
}

export { UsageError };
