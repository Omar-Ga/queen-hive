// queenctl configuration commands: saved workers, shipped roles, the user's settings,
// jobs and warehouse skills. Each prints compact JSON.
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

export async function configCommand(command, args, { request }) {
  // Saved workers: the Queen's own templates (src/saved-workers.js).
  if (command === 'workers') {
    const [sub, ...more] = args;
    if (!sub || sub === '--archived') {
      if (more.length || (sub && sub !== '--archived')) return false;
      const data = await request(`/v1/workers${sub ? '?archived=1' : ''}`);
      const row = (w) => ({ id: w.id, name: w.name, ...(w.named ? {} : { unnamed: true }), description: w.description, model: `${w.type}:${w.model}${w.effort || w.variant ? `@${w.effort || w.variant}` : ''}`,
        skills: w.skills, used: w.used, ok: w.ok, ...(w.avg_work_tokens !== undefined ? { avg_work_tokens: w.avg_work_tokens } : {}), last_used: String(w.last_used_at || '').slice(0, 10), ...(w.archived_at ? { archived: String(w.archived_at).slice(0, 10) } : {}) });
      return print({ workers: data.workers.map(row), ...(data.shipped ? { shipped: data.shipped.map((a) => ({ id: a.id, name: a.name, summary: a.summary })) } : {}) });
    }
    if (sub === 'show' && more.length === 1) return print(await request(`/v1/workers/${enc(more[0])}`));
    if ((sub === 'archive' || sub === 'restore') && more.length === 1) return print(await request(`/v1/workers/${enc(more[0])}/${sub}`, json({})));
    if (sub === 'save') {
      const { positional, flags } = parseArgs(more, { '--as': 'value', '--description': 'value', '--name': 'value', '--replace': 'bool' });
      if (positional.length !== 2 || !flags.as || !flags.description) fail('Usage: queenctl workers save <job-id> <worker> --as <id> --description "<text>" [--name <name>] [--replace]');
      return print(await request('/v1/workers/save', json({ job_id: positional[0], worker: positional[1], id: flags.as, description: flags.description, ...(flags.name ? { name: flags.name } : {}), replace: Boolean(flags.replace) })));
    }
    return false;
  }
  if (command === 'settings') {
    if (args[0] !== 'shipped-templates' || args.length > 2 || (args[1] && !['on', 'off'].includes(args[1]))) return false;
    if (!args[1]) return print({ shipped_templates: (await request('/v1/settings/shipped-templates')).enabled ? 'on' : 'off' });
    const data = await request('/v1/settings/shipped-templates', json({ enabled: args[1] === 'on' }, 'PUT'));
    return print({ shipped_templates: data.enabled ? 'on' : 'off' });
  }
  // Shipped catalog listings stay out of the Queen's context unless the user turned them on.
  const shippedOff = async () => !(await request('/v1/settings/shipped-templates')).enabled;
  const shippedNote = 'Shipped templates are off. Build workers yourself and reuse them with queenctl workers; the user can turn shipped templates on with queenctl settings shipped-templates on.';
  if (command === 'agents' && args.length === 0) {
    if (await shippedOff()) return print({ agents: [], note: shippedNote });
    const data = await request('/v1/catalog');
    return print({ agents: data.agents });
  }
  if (command === 'agent' && args[0] === 'show' && args.length === 2) {
    return print(await request(`/v1/catalog/agents/${enc(args[1])}`));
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
      job_id: job.job_id, status: job.status, project_root: job.project_root,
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
  return false;
}

export { UsageError };
