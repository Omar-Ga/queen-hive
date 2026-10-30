import React, { useCallback, useEffect, useState } from 'react';
import { FiClock, FiShare2, FiMoon, FiSun, FiRotateCcw } from 'react-icons/fi';
import { FaCrown } from 'react-icons/fa';
import { WorkflowCanvas } from './components/canvas/WorkflowCanvas';
import { WorkOrderView } from './components/runs/WorkOrderView';
import type { DispatcherSnapshot, Job, ServiceHealth, WorkflowDef } from './state/store';
import {
  loadSelectedWorkflowId,
  persistSelectedWorkflowId,
  resolveLoadedSelection,
  resolveSelectedWorkflowId,
  suggestWorkflowName,
} from './state/workflowTabs';
import './styles/theme.css';
import { ResizablePanel, useLayout } from './components/layout/Workspace';
import { PersonalityControl } from './components/layout/PersonalityControl';

async function throwForWorkflowResponse(response: Response, fallback: string): Promise<never> {
  let message = fallback;
  try {
    const data = await response.json();
    if (data && typeof data.error === 'string' && data.error.trim()) message = data.error;
  } catch { /* keep fallback when the body is not JSON */ }
  throw new Error(message);
}

export const App: React.FC = () => {
  const { reset } = useLayout();
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try { return localStorage.getItem('queen.theme') === 'light' ? 'light' : 'dark'; } catch { return 'dark'; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('queen.theme', theme); } catch { /* storage is optional */ }
  }, [theme]);
  const [activeView, setActiveView] = useState<'canvas' | 'runs'>('canvas');
  const [projectRoot, setProjectRoot] = useState('Connecting…');
  const [healthStatus, setHealthStatus] = useState<'ready' | 'failed' | 'connecting'>('connecting');
  const [adapterHealth, setAdapterHealth] = useState<ServiceHealth['adapters'] | null>(null);
  const [healthNote, setHealthNote] = useState<string | null>(null);
  const [workflows, setWorkflows] = useState<WorkflowDef[]>([]);
  const [defaultWorkflowId, setDefaultWorkflowId] = useState<string | null>(null);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(() => loadSelectedWorkflowId());
  const [jobs, setJobs] = useState<Job[]>([]);
  const [dispatcher, setDispatcher] = useState<DispatcherSnapshot | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const refreshContext = useCallback(async () => {
    try {
      const sessionResponse = await fetch('/v1/session');
      if (!sessionResponse.ok) throw new Error('Could not establish the local browser session.');
      const [healthResponse, contextResponse] = await Promise.all([
        fetch('/v1/health'),
        fetch('/v1/gui/context'),
      ]);
      if (!healthResponse.ok || !contextResponse.ok) throw new Error('Queen service is unavailable.');
      const [health, context] = await Promise.all([healthResponse.json(), contextResponse.json()]);
      setHealthStatus(health.status === 'ok' ? 'ready' : 'failed');
      setAdapterHealth(health.adapters || null);
      setHealthNote(health.note || null);
      setProjectRoot(context.project_root || 'Unknown project');
      const contextWorkflows: WorkflowDef[] = Array.isArray(context.workflows)
        ? context.workflows
        : context.workflow
          ? [context.workflow]
          : [];
      setWorkflows(contextWorkflows);
      const nextDefaultId: string | null =
        context.default_id || context.default_workflow_id || contextWorkflows[0]?.id || null;
      setDefaultWorkflowId(nextDefaultId);
      const contextJobs: Job[] = context.jobs || [];
      setJobs(contextJobs);
      setDispatcher(context.dispatcher || null);
      setSelectedJobId((current) => {
        if (current && contextJobs.some((job) => job.job_id === current)) return current;
        const live = contextJobs.find((job) => job.status === 'queued' || job.status === 'running');
        return live?.job_id || contextJobs[0]?.job_id || null;
      });
      setRefreshError(null);
    } catch (error) {
      setHealthStatus('failed');
      setRefreshError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => { void refreshContext(); }, [refreshContext]);

  // Keep the tab selection valid as the collection changes (create/rename/
  // delete from this tab or another), preferring the persisted tab, then the
  // default, then the first workflow. While the collection hasn't loaded the
  // selection is left untouched so a reload never drops the stored tab.
  useEffect(() => {
    setSelectedWorkflowId((current) =>
      resolveLoadedSelection(current, loadSelectedWorkflowId(), workflows, defaultWorkflowId)
    );
  }, [workflows, defaultWorkflowId]);

  useEffect(() => {
    persistSelectedWorkflowId(selectedWorkflowId);
  }, [selectedWorkflowId]);

  const workflow = workflows.find((item) => item.id === selectedWorkflowId)
    || workflows.find((item) => item.id === defaultWorkflowId)
    || workflows[0]
    || null;

  const selectedJob = jobs.find((job) => job.job_id === selectedJobId) || null;
  const activeJobData = selectedJob && !selectedJob.partial ? selectedJob : null;
  const selectedIsPartial = selectedJob?.partial === true;

  const upsertJob = useCallback((job: Job) => {
    setJobs((current) => {
      const index = current.findIndex((item) => item.job_id === job.job_id);
      if (index === -1) return [job, ...current];
      const next = current.slice();
      next[index] = job;
      return next;
    });
  }, []);

  // The run list holds summaries; load the full job when one is opened.
  useEffect(() => {
    if (!selectedJobId || !selectedIsPartial) return;
    let cancelled = false;
    fetch(`/v1/jobs/${encodeURIComponent(selectedJobId)}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((job: Job | null) => { if (!cancelled && job?.job_id) upsertJob(job); })
      .catch(() => { /* the live stream or the next selection retries */ });
    return () => { cancelled = true; };
  }, [selectedJobId, selectedIsPartial, upsertJob]);

  // Live job stream: pushes every job update, so the canvas animates without polling.
  useEffect(() => {
    let source: EventSource | null = null;
    let reconnectTimer: number | undefined;
    let closed = false;

    const connect = () => {
      if (closed) return;
      source = new EventSource('/v1/jobs/events');
      const onJob = (event: Event) => {
        try {
          const job: Job = JSON.parse((event as MessageEvent).data);
          upsertJob(job);
          if (event.type === 'job-created') setSelectedJobId(job.job_id);
        } catch { /* the reconnect resync will catch up */ }
      };
      source.addEventListener('job-created', onJob);
      source.addEventListener('job-updated', onJob);
      source.onerror = () => {
        // EventSource gives up on non-200 responses, so reconnect ourselves.
        source?.close();
        void refreshContext();
        reconnectTimer = window.setTimeout(connect, 2000);
      };
    };

    connect();
    return () => {
      closed = true;
      window.clearTimeout(reconnectTimer);
      source?.close();
    };
  }, [refreshContext, upsertJob]);

  const handleSaveWorkflow = async (updatedWorkflow: WorkflowDef) => {
    const response = await fetch(`/v1/workflows/${encodeURIComponent(updatedWorkflow.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workflow: updatedWorkflow, expected_version: updatedWorkflow.version }),
    });
    if (response.status === 409) {
      await refreshContext();
      const error = new Error('This workflow changed elsewhere. Your draft is preserved. Reload the saved workflow before trying again.');
      Object.assign(error, { status: 409 });
      throw error;
    }
    if (!response.ok) await throwForWorkflowResponse(response, 'Failed to save workflow.');
    const data = await response.json();
    if (data.default_id) setDefaultWorkflowId(data.default_id);
    setWorkflows((current) =>
      current.some((item) => item.id === data.workflow.id)
        ? current.map((item) => (item.id === data.workflow.id ? data.workflow : item))
        : [...current, data.workflow]
    );
    return data.workflow as WorkflowDef;
  };

  // A blank workflow, or a draft from a catalog template (workers without models).
  const handleCreateWorkflow = async (draft?: { name: string; nodes: unknown[]; edges: unknown[]; after_run: unknown[] } | null): Promise<WorkflowDef> => {
    const response = await fetch('/v1/workflows', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(draft || {
        name: suggestWorkflowName(workflows.map((item) => item.name)),
        nodes: [],
        edges: [],
      }),
    });
    if (!response.ok) await throwForWorkflowResponse(response, 'Failed to create workflow.');
    const data = await response.json();
    setWorkflows((current) => [...current, data.workflow]);
    setSelectedWorkflowId(data.workflow.id);
    return data.workflow as WorkflowDef;
  };

  const handleRenameWorkflow = async (id: string, name: string, expectedVersion: number) => {
    const response = await fetch(`/v1/workflows/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, expected_version: expectedVersion }),
    });
    if (response.status === 409) {
      await refreshContext();
      const error = new Error('This workflow changed elsewhere. Your draft is preserved. Reload the saved workflow before renaming.');
      Object.assign(error, { status: 409 });
      throw error;
    }
    if (!response.ok) await throwForWorkflowResponse(response, 'Failed to rename workflow.');
    const data = await response.json();
    setWorkflows((current) =>
      current.map((item) => (item.id === id ? data.workflow : item))
    );
    return data.workflow as WorkflowDef;
  };

  const handleDeleteWorkflow = async (id: string) => {
    const response = await fetch(`/v1/workflows/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!response.ok) await throwForWorkflowResponse(response, 'Failed to delete workflow.');
    const data = await response.json();
    const remaining: WorkflowDef[] = Array.isArray(data.workflows) ? data.workflows : [];
    setWorkflows(remaining);
    if (data.default_id) setDefaultWorkflowId(data.default_id);
    setSelectedWorkflowId((current) =>
      resolveSelectedWorkflowId(
        current === id ? null : current,
        remaining,
        data.default_id || defaultWorkflowId
      )
    );
  };

  const handleSetDefaultWorkflow = async (id: string) => {
    const response = await fetch(`/v1/workflows/${encodeURIComponent(id)}/default`, {
      method: 'POST',
    });
    if (!response.ok) await throwForWorkflowResponse(response, 'Failed to change the default workflow.');
    const data = await response.json();
    const nextDefault = data.default_id || data.default_workflow_id || id;
    setDefaultWorkflowId(nextDefault);
    if (data.workflow) {
      setWorkflows((current) =>
        current.some((item) => item.id === data.workflow.id)
          ? current.map((item) => (item.id === data.workflow.id ? data.workflow : item))
          : [...current, data.workflow]
      );
    }
  };

  return (
    <>
      <ResizablePanel id="navigation" rail className="app-sidebar">
        <div className="brand-group"><div className="brand-icon"><FaCrown /></div><h1 className="brand-title">Queen</h1></div>
        <nav className="primary-navigation" aria-label="Primary navigation">
          <button type="button" className={`nav-tab ${activeView === 'canvas' ? 'active' : ''}`} aria-current={activeView === 'canvas' ? 'page' : undefined} title="Workflows" onClick={() => setActiveView('canvas')}><FiShare2 /><span>Workflows</span></button>
          <button type="button" className={`nav-tab ${activeView === 'runs' ? 'active' : ''}`} aria-current={activeView === 'runs' ? 'page' : undefined} title="Runs" onClick={() => setActiveView('runs')}><FiClock /><span>Runs</span></button>
        </nav>
        <div className="sidebar-bottom">
          <button type="button" className="theme-toggle" title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`} onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
            {theme === 'dark' ? <FiMoon /> : <FiSun />}<span>{theme === 'dark' ? 'Dark' : 'Light'} mode</span>
          </button>
          <button type="button" className="layout-reset" title="Reset layout" aria-label="Reset layout" onClick={reset}><FiRotateCcw /><span>Reset layout</span></button>
        </div>
      </ResizablePanel>
      <div className="app-workspace">
      <header className="workspace-topbar">
        <div className="project-info"><span className="control-label">Default target</span><span className="project-path" title={projectRoot}>{projectRoot}</span></div>
        <div className="topbar-controls">
        <PersonalityControl />
        <details className={`health ${healthStatus}`}>
          <summary><span className="health-dot" aria-hidden="true" />{healthStatus === 'ready' ? 'Queen is ready' : healthStatus === 'failed' ? 'Disconnected' : 'Connecting…'}</summary>
          <div className="health-popover"><strong>Local service</strong>{healthNote && <p>{healthNote}</p>}
            {adapterHealth && Object.entries(adapterHealth).map(([name, adapter]) => <p key={name}>{name}: {adapter.executable ? (adapter.discovery?.checked ? (adapter.discovery.ok ? 'Models available' : 'Discovery unavailable') : 'Installed') : 'Not installed'}</p>)}
            <p className="muted text-xs">Executable and model discovery status. Provider account and quota health are not checked.</p>
          </div>
        </details>
        </div>
      </header>

      {refreshError && (
        <div className="service-error" role="alert">
          {refreshError}{' '}
          <button className="btn-sm btn-secondary" onClick={() => void refreshContext()}>
            Retry
          </button>
        </div>
      )}

      <main className="app-main">
        <div style={{ display: activeView === 'canvas' ? 'flex' : 'none', width: '100%', height: '100%', flex: 1, minHeight: 0 }}>
          <WorkflowCanvas
            workflow={workflow}
            workflows={workflows}
            defaultWorkflowId={defaultWorkflowId}
            activeJobData={activeJobData}
            onSaveWorkflow={handleSaveWorkflow}
            onCreateWorkflow={handleCreateWorkflow}
            onRenameWorkflow={handleRenameWorkflow}
            onDeleteWorkflow={handleDeleteWorkflow}
            onSetDefaultWorkflow={handleSetDefaultWorkflow}
            onSelectWorkflow={setSelectedWorkflowId}
            onSelectTab={setActiveView}
          />
        </div>
        <div style={{ display: activeView === 'runs' ? 'flex' : 'none', width: '100%', height: '100%', flex: 1, minHeight: 0 }}>
          <WorkOrderView
            jobs={jobs}
            activeJobId={selectedJobId}
            activeJobData={activeJobData}
            dispatcher={dispatcher}
            onSelectJob={setSelectedJobId}
            onRefresh={refreshContext}
          />
        </div>
      </main>

      </div>
    </>
  );
};
