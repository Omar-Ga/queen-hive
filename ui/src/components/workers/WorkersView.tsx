import React, { useCallback, useEffect, useState } from 'react';
import { FiArchive, FiFolder, FiPlus, FiRefreshCw, FiRotateCcw } from 'react-icons/fi';
import type { SavedWorker, WarehouseSkill } from '../../state/store';
import { adapterLabel, useAdapters } from '../../state/adapters';

// The Queen's team and the knowledge she gives it. Saved workers are recorded when she
// spawns them; she names the good ones and reuses them. Unused ones are archived (kept,
// left out of her list). Skills are what she assigns to workers per task.

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data as T;
}
const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export const WorkersView: React.FC = () => {
  const adapters = useAdapters();
  const [archived, setArchived] = useState(false);
  const [workers, setWorkers] = useState<SavedWorker[] | null>(null);
  const [skills, setSkills] = useState<WarehouseSkill[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [importPath, setImportPath] = useState('');

  const load = useCallback(async () => {
    try {
      const [listed, warehouse] = await Promise.all([
        call<{ workers: SavedWorker[] }>(`/v1/workers${archived ? '?archived=1' : ''}`),
        call<{ skills: WarehouseSkill[] }>('/v1/warehouse/skills'),
      ]);
      setWorkers(listed.workers); setSkills(warehouse.skills); setError(null);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  }, [archived]);
  useEffect(() => { void load(); }, [load]);

  const act = async (label: string, run: () => Promise<unknown>) => {
    setBusy(label); setError(null);
    try { await run(); await load(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(null); }
  };
  const importFrom = (path: string) => act('import', () => call('/v1/warehouse/skills/import', post({ path })).then(() => setImportPath('')));
  const pickFolder = () => act('pick', async () => {
    const picked = await call<{ ok: boolean; path?: string; cancelled?: boolean }>('/v1/warehouse/skills/pick', post({}));
    if (picked.ok && picked.path) await call('/v1/warehouse/skills/import', post({ path: picked.path }));
  });

  return (
    <div className="runs-view-container workers-view">
      <header className="editor-header"><h2>Workers</h2><div className="editor-header-actions">
        <button type="button" className="btn-secondary" onClick={() => void load()}><FiRefreshCw /> Refresh</button>
      </div></header>
      {error && <div className="service-error" role="alert">{error}</div>}
      <div className="workers-columns">
        <section className="overview-card">
          <div className="section-heading">
            <div><h3>{archived ? 'Archived workers' : 'Saved workers'} <span className="muted">{workers?.length ?? ''}</span></h3>
              <p className="muted text-xs">{archived ? 'Kept on disk, left out of the Queen\'s list. Restoring one puts it back in her list.' : 'Every worker the Queen spawns is kept here. She names the good ones and reuses them; unused ones are archived after a while.'}</p></div>
            <button type="button" className="btn-secondary btn-sm" onClick={() => setArchived(!archived)}>{archived ? 'Show saved' : 'Show archived'}</button>
          </div>
          {workers === null ? <p className="muted">Loading…</p> : !workers.length ? <p className="muted">{archived ? 'Nothing is archived.' : 'No saved workers yet. They appear when the Queen spawns her first workers.'}</p>
            : <div className="saved-workers">{workers.map((worker) => (
              <article key={worker.id} className="saved-worker">
                <header>
                  <strong>{worker.named ? worker.id : <>Unnamed <span className="muted text-xs">{worker.id}</span></>}</strong>
                  <span className="muted text-xs">{adapterLabel(adapters, worker.type)} · <code>{worker.model}{worker.effort || worker.variant ? `@${worker.effort || worker.variant}` : ''}</code></span>
                </header>
                <p>{worker.description || <span className="muted">No description</span>}</p>
                <p className="muted text-xs">
                  Used {worker.used} · done {worker.ok} · last used {worker.last_used_at ? new Date(worker.last_used_at).toLocaleDateString() : 'never'}
                  {worker.skills?.length ? ` · skills: ${worker.skills.join(', ')}` : ''}
                  {worker.archived_at ? ` · archived ${new Date(worker.archived_at).toLocaleDateString()}` : ''}
                </p>
                <div className="meta-row">
                  {worker.archived_at
                    ? <button type="button" className="btn-secondary btn-sm" disabled={busy !== null} onClick={() => void act(worker.id, () => call(`/v1/workers/${encodeURIComponent(worker.id)}/restore`, post({})))}><FiRotateCcw /> Restore</button>
                    : <button type="button" className="btn-secondary btn-sm" disabled={busy !== null} onClick={() => void act(worker.id, () => call(`/v1/workers/${encodeURIComponent(worker.id)}/archive`, post({})))}><FiArchive /> Archive</button>}
                </div>
              </article>))}</div>}
        </section>

        <section className="overview-card">
          <div className="section-heading">
            <div><h3>Skills <span className="muted">{skills?.length ?? ''}</span></h3>
              <p className="muted text-xs">Folders with a SKILL.md. The Queen reads their descriptions and gives each worker the ones its part of the task needs.</p></div>
            <button type="button" className="btn-secondary btn-sm" disabled={busy !== null} onClick={() => void pickFolder()}><FiFolder /> Import folder…</button>
          </div>
          <form className="skill-import" onSubmit={(event) => { event.preventDefault(); if (importPath.trim()) void importFrom(importPath.trim()); }}>
            <input aria-label="Skill folder path" placeholder="/path/to/skill-folder" value={importPath} onChange={(event) => setImportPath(event.target.value)} />
            <button type="submit" className="btn-secondary btn-sm" disabled={busy !== null || !importPath.trim()}><FiPlus /> Import</button>
          </form>
          {skills === null ? <p className="muted">Loading…</p> : !skills.length ? <p className="muted">No skills yet.</p>
            : <ul className="skill-list">{skills.map((skill) => <li key={skill.id}><strong>{skill.name}</strong> <span className="muted text-xs">{skill.id}</span><p className="text-xs">{skill.description}</p></li>)}</ul>}
        </section>
      </div>
    </div>
  );
};
