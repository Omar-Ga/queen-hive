import React, { useState } from 'react';
import { FiTrash2 } from 'react-icons/fi';
import { ExpandableTextarea, InspectorFields } from '../layout/Workspace';
import { adapterOptionLabel } from '../../state/adapters';
import type { AdapterMeta, WarehouseSkill, WorkerNodeConfig } from '../../state/store';

interface Props {
  worker: WorkerNodeConfig;
  adapters: AdapterMeta[];
  models: Record<string, Array<{ id: string; label: string; variants?: string[] }>>;
  skills: WarehouseSkill[];
  update: (patch: Partial<WorkerNodeConfig>) => void;
  remove: () => void;
  refreshModels: () => void;
  modelsLoading: boolean;
  modelsError: string | null;
  chooseSkill: () => void;
  importSkill: (path: string) => Promise<void>;
  uploadSkill: React.ChangeEventHandler<HTMLInputElement>;
  importError: string | null;
  importing: boolean;
  preview: () => void;
  previewLoading: boolean;
  prompt: string | null;
}

export function BeforeRunEditor({ worker, adapters, models, skills, update, remove, refreshModels, modelsLoading,
  modelsError, chooseSkill, importSkill, uploadSkill, importError, importing, preview, previewLoading, prompt }: Props) {
  const meta = adapters.find(a => a.id === worker.type);
  const [importPath, setImportPath] = useState('');
  const knownModels = models[worker.type] || [];
  const unknownModel = worker.model && !modelsError && knownModels.length > 0 && !knownModels.some(m => m.id === worker.model);
  const variants = (models[worker.type] || []).find(m => m.id === worker.model)?.variants || [];
  return <>
    <div className="inspector-header"><h3>Before-run agent</h3><button type="button" className="btn-icon-only text-danger" aria-label="Remove before-run agent" onClick={remove}><FiTrash2 /></button></div>
    <InspectorFields>
      <div className="info-card"><p>Receives the work order before the workflow. Its configured instructions define its purpose. CONTINUE starts the workflow; STOP returns its report.</p></div>
      <label className={`skill-checkbox-item ${worker.required ? 'assigned' : ''}`}><input type="checkbox" checked={worker.required === true} onChange={e => update({ required: e.target.checked })} /><span className="skill-item-info"><span className="skill-item-name">Required — can't be skipped</span><span className="skill-item-desc muted text-xs">Runs on every job. Submissions that ask to skip it are rejected.</span></span></label>
      <div className="field-group"><label htmlFor="before-run-name">Agent name</label><input id="before-run-name" value={worker.name} onChange={e => update({ name: e.target.value })} /></div>
      <div className="field-group"><label htmlFor="before-run-adapter">CLI Adapter</label><select id="before-run-adapter" value={worker.type} onChange={e => update({ type: e.target.value, model: '', effort: '', variant: '' })}>
        {adapters.map(a => <option key={a.id} value={a.id}>{adapterOptionLabel(a)}</option>)}
      </select></div>
      <div className="field-group"><div className="field-header"><label htmlFor="before-run-model">Model ID</label><button type="button" className="btn-link text-xs" disabled={modelsLoading} onClick={refreshModels}>{modelsLoading ? 'Loading…' : 'Refresh'}</button></div>
        <input id="before-run-model" list="before-run-models" placeholder="Choose or enter a model" value={worker.model} onChange={e => update({ model: e.target.value })} />
        <datalist id="before-run-models">{(models[worker.type] || []).map(m => <option key={m.id} value={m.id}>{m.label}</option>)}</datalist>
        {!worker.model && <p className="muted text-xs">Draft: choose a model before running.</p>}
        {unknownModel && <p className="text-xs muted">This model is absent from the last model listing. Custom model IDs are allowed.</p>}
        {modelsError && <p className="text-danger text-xs">{modelsError}</p>}
      </div>
      {meta?.supportsEffort && <div className="field-group"><label htmlFor="before-run-effort">Thinking level</label><select id="before-run-effort" value={worker.effort || ''} onChange={e => update({ effort: e.target.value })}>
        <option value="">Auto</option>{meta.effortLevels.map(level => <option key={level} value={level}>{level}</option>)}
      </select></div>}
      {meta?.supportsVariant && <div className="field-group"><label htmlFor="before-run-variant">Thinking level / variant</label><input id="before-run-variant" list="before-run-variants" placeholder="Auto" value={worker.variant || ''} onChange={e => update({ variant: e.target.value })} />
        <datalist id="before-run-variants">{variants.map(v => <option key={v} value={v} />)}</datalist>
      </div>}
      <div className="field-group" data-section="instructions"><label htmlFor="before-run-instructions">Agent instructions</label><ExpandableTextarea id="before-run-instructions" rows={10} className="code-font" value={worker.instructions} onChange={e => update({ instructions: e.target.value })} /></div>
      <div className="field-group" data-section="context"><label htmlFor="before-run-ending">Ending instructions (optional)</label><ExpandableTextarea id="before-run-ending" rows={4} className="code-font" value={worker.ending_prompt || ''} onChange={e => update({ ending_prompt: e.target.value })} /></div>
      <div className="field-group" data-section="context"><label htmlFor="before-run-report">Report instructions (optional)</label><ExpandableTextarea id="before-run-report" rows={4} className="code-font" value={worker.handoff_prompt || ''} onChange={e => update({ handoff_prompt: e.target.value })} /></div>
      <div className="field-group" data-section="skills"><div className="field-header"><label>Assigned skills</label><button type="button" className="btn-link text-xs" onClick={chooseSkill}>Choose…</button></div>
        {skills.map(skill => <label className={`skill-checkbox-item ${(worker.skills || []).includes(skill.id) ? 'assigned' : ''}`}  key={skill.id}><input type="checkbox" checked={(worker.skills || []).includes(skill.id)} onChange={e => update({ skills: e.target.checked ? [...(worker.skills || []), skill.id] : (worker.skills || []).filter(id => id !== skill.id) })} /><span className="skill-item-info"><span className="skill-item-name">{skill.name}</span><span className="skill-item-desc muted text-xs">{skill.description}</span></span></label>)}
        {!skills.length && <p className="muted text-xs">No skills imported yet.</p>}
        <form className="import-skill-form" onSubmit={e => { e.preventDefault(); if (importPath.trim()) void importSkill(importPath.trim()); }}>
          <label htmlFor="before-run-import">Import skill folder</label><div className="import-input-row"><input id="before-run-import" placeholder="/path/to/skill-folder" value={importPath} onChange={e => setImportPath(e.target.value)} /><button type="submit" className="btn-secondary" disabled={importing || !importPath.trim()}>Import</button></div>
          <input aria-label="Upload skill folder" type="file" multiple disabled={importing} onChange={uploadSkill} {...{ webkitdirectory: '', directory: '' }} />
          {importError && <p className="text-danger text-xs">{importError}</p>}
        </form>
      </div>
      <button type="button" className="btn-secondary full-width" disabled={previewLoading} onClick={preview}>{previewLoading ? 'Loading…' : 'Preview configured prompt'}</button>
      {prompt && <details open><summary>Configured prompt · placeholders resolve at execution</summary><pre className="prompt-preview-block">{prompt}</pre></details>}
    </InspectorFields>
  </>;
}
