import React, { useEffect, useState } from 'react';
import { FiFileText, FiPlus, FiX } from 'react-icons/fi';
import { ModalBackdrop } from '../layout/Workspace';
import type { AdapterMeta } from '../../state/store';

// The shipped catalog (GET /v1/catalog): workflow templates and ready-made
// agents. Using one copies it; the copy is the user's to edit. Workers arrive
// without a model, so the user picks one before the workflow can run.
interface CatalogAgent { id: string; name: string; summary: string; placement: 'chain' | 'after-run'; evaluator: boolean; edits: string; model_hint: string }
interface CatalogTemplate {
  id: string; name: string; summary: string; when_to_use: string;
  workers: Array<{ id: string; agent: string }>;
  loop: { from: string; to: string; max_passes: number } | null;
  after_run: Array<{ id: string; agent: string }>;
}
interface Catalog { agents: CatalogAgent[]; templates: CatalogTemplate[]; default_adapter: string }

export interface CatalogWorker {
  id: string; name: string; type: string; model: string; effort: string; variant: string;
  instructions: string; ending_prompt: string; handoff_prompt: string; handoff_enabled: boolean;
  context_sources: string[]; skills: string[]; interval?: number; position?: { x: number; y: number };
}
export interface CatalogWorkflowDraft { name: string; nodes: CatalogWorker[]; edges: unknown[]; after_run: CatalogWorker[] }

interface Props {
  mode: 'templates' | 'agents';
  adapters: AdapterMeta[];
  existingNames: string[];
  onClose: () => void;
  onCreateWorkflow?: (draft: CatalogWorkflowDraft | null) => Promise<void>;
  onAddWorker?: (worker: CatalogWorker | null, placement: 'chain' | 'after-run') => void;
}

const uniqueName = (base: string, taken: string[]) => {
  const lower = new Set(taken.map((name) => name.toLocaleLowerCase()));
  if (!lower.has(base.toLocaleLowerCase())) return base;
  for (let n = 2; ; n += 1) if (!lower.has(`${base} ${n}`.toLocaleLowerCase())) return `${base} ${n}`;
};

function chainLabel(template: CatalogTemplate, agents: CatalogAgent[]) {
  const name = (agentId: string) => agents.find((agent) => agent.id === agentId)?.name || agentId;
  return template.workers.map((worker, index) => {
    const next = template.workers[index + 1];
    const loopBack = next && template.loop && template.loop.from === next.id && template.loop.to === worker.id;
    return `${name(worker.agent)}${next ? (loopBack ? ' ⇄ ' : ' → ') : ''}`;
  }).join('');
}

async function getJson(url: string) {
  let response = await fetch(url);
  if (response.status === 401 && (await fetch('/v1/session')).ok) response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not load the library.');
  return data;
}

export const LibraryDialog: React.FC<Props> = ({ mode, adapters, existingNames, onClose, onCreateWorkflow, onAddWorker }) => {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [adapter, setAdapter] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getJson('/v1/catalog').then((data: Catalog) => { setCatalog(data); setAdapter(data.default_adapter); })
      .catch((loadError) => setError(loadError.message));
  }, []);

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try { await action(); onClose(); }
    catch (actionError) { setError(actionError instanceof Error ? actionError.message : 'Something went wrong.'); }
    finally { setBusy(null); }
  };

  const useTemplate = (template: CatalogTemplate) => run(template.id, async () => {
    const data = await getJson(`/v1/catalog/templates/${encodeURIComponent(template.id)}?type=${encodeURIComponent(adapter)}`);
    await onCreateWorkflow?.({ ...data.workflow, name: uniqueName(data.workflow.name, existingNames) });
  });
  const useAgent = (agent: CatalogAgent) => run(agent.id, async () => {
    const data = await getJson(`/v1/catalog/agents/${encodeURIComponent(agent.id)}?type=${encodeURIComponent(adapter)}`);
    onAddWorker?.(data.worker, agent.placement);
  });

  const title = mode === 'templates' ? 'New workflow' : 'Add worker';
  return (
    <ModalBackdrop className="modal-backdrop" onClick={onClose}>
      <div className="modal-card library-dialog" aria-label={title} onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <h4>{title}</h4>
          <button type="button" className="btn-icon-only" onClick={onClose} aria-label="Close"><FiX /></button>
        </div>
        <div className="modal-body">
          <div className="library-toolbar">
            <button type="button" className="btn-secondary" disabled={Boolean(busy)} onClick={() => void run('blank', async () => {
              if (mode === 'templates') await onCreateWorkflow?.(null);
              else onAddWorker?.(null, 'chain');
            })}><FiPlus /> {mode === 'templates' ? 'Blank workflow' : 'Blank worker'}</button>
            <label className="library-adapter">
              <span className="control-label">Workers use</span>
              <select value={adapter} onChange={(event) => setAdapter(event.target.value)} disabled={!catalog}>
                {adapters.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
          </div>
          <p className="muted text-xs library-note">
            {mode === 'templates' ? 'Ready-made teams. ' : 'Ready-made roles with their instructions written. '}
            Workers start without a model: pick one for each before running. Everything stays editable.
          </p>
          {error && <p className="library-error" role="alert">{error}</p>}
          {!catalog && !error && <p className="muted">Loading the library…</p>}
          <ul className="library-list">
            {mode === 'templates' && catalog?.templates.map((template) => (
              <li key={template.id}>
                <div className="library-item-text">
                  <strong>{template.name}</strong>
                  <span className="library-chain">{chainLabel(template, catalog.agents)}{template.after_run.length ? ` + ${template.after_run.length} after-run` : ''}</span>
                  <span>{template.summary}</span>
                  <small>{template.when_to_use}</small>
                </div>
                <button type="button" className="btn-primary btn-sm" disabled={Boolean(busy) || !adapter} onClick={() => void useTemplate(template)}>
                  {busy === template.id ? 'Creating…' : 'Use'}
                </button>
              </li>
            ))}
            {mode === 'agents' && catalog?.agents.map((agent) => (
              <li key={agent.id}>
                <div className="library-item-text">
                  <strong>{agent.name}{agent.placement === 'after-run' && <em>after-run</em>}{agent.evaluator && <em>can review a loop</em>}</strong>
                  <span>{agent.summary}</span>
                  <small>{agent.edits ? `Changes: ${agent.edits}. ` : ''}{agent.model_hint}</small>
                </div>
                <button type="button" className="btn-primary btn-sm" disabled={Boolean(busy) || !adapter} onClick={() => void useAgent(agent)}>
                  {busy === agent.id ? 'Adding…' : 'Add'}
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="modal-footer">
          <span className="muted text-xs library-footer-note"><FiFileText /> The Queen can build these for you too.</span>
          <button type="button" className="btn-secondary" onClick={onClose}>Close</button>
        </div>
      </div>
    </ModalBackdrop>
  );
};
