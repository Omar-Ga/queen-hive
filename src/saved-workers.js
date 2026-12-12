// Saved workers: the Queen's own reusable worker templates, kept in
// $QUEEN_DATA_DIR/saved-workers/<id>.json. Every worker the Queen spawns is recorded
// automatically (identical configurations share one entry), so a Queen that lost her
// context can list her team again. She names and describes the good ones. A template is
// copied when used; nothing links back to it. Entries unused for a while are archived:
// kept on disk, left out of the normal listing, restored on request.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ID = /^[a-zA-Z0-9_-]{1,100}$/;
const DAY = 86_400_000;
const CONFIG_KEYS = ['type', 'model', 'effort', 'variant', 'instructions', 'skills'];

const days = (value, fallback) => {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export function workerConfig(source = {}) {
  return {
    type: String(source.type || ''),
    model: String(source.model || ''),
    effort: String(source.effort || ''),
    variant: String(source.variant || ''),
    instructions: String(source.instructions || ''),
    skills: [...new Set((source.skills || []).map((s) => (typeof s === 'string' ? s : s.id)).filter(Boolean))].sort(),
  };
}

export function fingerprint(source) {
  const config = workerConfig(source);
  return createHash('sha256').update(JSON.stringify(CONFIG_KEYS.map((k) => config[k]))).digest('hex').slice(0, 12);
}

const firstLine = (text) => String(text || '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean)?.slice(0, 120) || '';

export function createSavedWorkers({ dataDir, env = process.env, now = () => Date.now() }) {
  const dir = path.join(dataDir, 'saved-workers');
  const archiveDays = days(env.QUEEN_WORKER_ARCHIVE_DAYS, 30);
  const unnamedArchiveDays = days(env.QUEEN_UNNAMED_WORKER_ARCHIVE_DAYS, 7);
  const file = (id) => path.join(dir, `${id}.json`);
  const iso = () => new Date(now()).toISOString();

  function read(id) {
    if (!ID.test(id)) return null;
    try { return JSON.parse(readFileSync(file(id), 'utf8')); } catch { return null; }
  }
  function write(entry) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${file(entry.id)}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(entry, null, 2), { mode: 0o600 });
    renameSync(temp, file(entry.id));
    return entry;
  }
  function all() {
    let names = [];
    try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch {}
    return names.map((n) => read(n.slice(0, -5))).filter(Boolean);
  }
  // Archives entries whose last use is older than their limit (0 turns a limit off).
  function archiveStale() {
    const t = now();
    for (const entry of all()) {
      if (entry.archived_at) continue;
      const limit = entry.named ? archiveDays : unnamedArchiveDays;
      if (!limit) continue;
      if (t - Date.parse(entry.last_used_at || entry.created_at) > limit * DAY) write({ ...entry, archived_at: iso() });
    }
  }
  const summary = (e) => ({ id: e.id, named: Boolean(e.named), name: e.name, description: e.description, type: e.type, model: e.model,
    ...(e.effort ? { effort: e.effort } : {}), ...(e.variant ? { variant: e.variant } : {}), skills: e.skills,
    used: e.used || 0, ok: e.ok || 0, ...(e.spend_jobs ? { avg_work_tokens: Math.round((e.work_tokens || 0) / e.spend_jobs) } : {}), last_used_at: e.last_used_at, ...(e.archived_at ? { archived_at: e.archived_at } : {}) });

  function find(id, source) {
    const fp = source ? fingerprint(source) : null;
    return read(id) || all().find((e) => (e.aliases || []).includes(id)) || (fp ? all().find((e) => e.fingerprint === fp) : null);
  }
  return {
    list({ archived = false } = {}) {
      archiveStale();
      return all().filter((e) => Boolean(e.archived_at) === archived)
        .sort((a, b) => Number(b.named) - Number(a.named) || String(b.last_used_at).localeCompare(String(a.last_used_at)))
        .map(summary);
    },
    get: read,
    // `spawn --from <name>`: an active entry whose name matches, when exactly one does.
    byName(name) {
      const hits = all().filter((e) => !e.archived_at && String(e.name || '').toLowerCase() === String(name).toLowerCase());
      return hits.length === 1 ? hits[0] : null;
    },
    // A spawned worker: counts a use on the entry with the same configuration, or
    // creates an unnamed one. Using an archived configuration again restores it.
    record(source) {
      const config = workerConfig(source);
      const fp = fingerprint(config);
      const existing = all().find((e) => e.fingerprint === fp);
      if (existing) {
        const { archived_at, ...rest } = existing;
        // An unnamed entry is known by the name the Queen last spawned it with.
        const name = !existing.named && source.name ? source.name : existing.name;
        return write({ ...rest, name, used: (existing.used || 0) + 1, last_used_at: iso() });
      }
      const at = iso();
      return write({ id: `w-${fp.slice(0, 8)}`, named: false, name: source.name || firstLine(config.instructions) || 'Worker',
        description: firstLine(config.instructions), ...config, fingerprint: fp, created_at: at, last_used_at: at, used: 1, ok: 0 });
    },
    // `source` finds the entry again when it was renamed (named) since the spawn.
    markOk(id, source) {
      const entry = find(id, source);
      if (entry) write({ ...entry, ok: (entry.ok || 0) + 1 });
    },
    // Work tokens (uncached input + output) one spawned worker spent in one job.
    addSpend(id, source, work) {
      const entry = find(id, source);
      if (entry && Number.isFinite(work) && work >= 0) write({ ...entry, work_tokens: (entry.work_tokens || 0) + work, spend_jobs: (entry.spend_jobs || 0) + 1 });
    },
    // Names a configuration. An unnamed entry with the same configuration becomes this
    // one (its record kept). An existing name is replaced only with `replace`.
    save({ id, name, description, source, replace = false }) {
      if (!ID.test(id) || /^w-[0-9a-f]{8}$/.test(id)) return { status: 400, error: 'Name the worker with letters, digits, _ or - (max 100 characters); w-<hex> names are kept for unnamed entries.' };
      if (typeof description !== 'string' || !description.trim()) return { status: 400, error: 'A short description is required: it is how you recognise this worker later.' };
      const config = workerConfig(source);
      if (!config.type || !config.model) return { status: 400, error: 'A saved worker needs an adapter and a model.' };
      const fp = fingerprint(config);
      const current = read(id);
      if (current && !replace && current.fingerprint !== fp) return { status: 409, error: `A saved worker '${id}' already exists with a different setup. Pass --replace to overwrite it, or choose another name.` };
      const twin = all().find((e) => e.fingerprint === fp && !e.named && e.id !== id);
      const base = current || twin || {};
      const at = iso();
      const { archived_at, ...rest } = base;
      const entry = write({ ...rest, ...config, id, named: true, name: (name || '').trim() || base.name || id, description: description.trim().slice(0, 300),
        fingerprint: fp, created_at: base.created_at || at, last_used_at: at, used: base.used || 0, ok: base.ok || 0,
        // Jobs still running know the entry by its old ID.
        aliases: [...new Set([...(base.aliases || []), ...(twin ? [twin.id] : [])])] });
      if (twin) { try { unlinkSync(file(twin.id)); } catch {} }
      return { status: 200, worker: summary(entry) };
    },
    archive(id) {
      const entry = read(id);
      if (!entry) return { status: 404, error: `No saved worker '${id}'.` };
      return { status: 200, worker: summary(entry.archived_at ? entry : write({ ...entry, archived_at: iso() })) };
    },
    restore(id) {
      const entry = read(id);
      if (!entry) return { status: 404, error: `No saved worker '${id}'.` };
      const { archived_at, ...rest } = entry;
      return { status: 200, worker: summary(write({ ...rest, last_used_at: iso() })) };
    },
    summary,
  };
}
