import React, { useCallback, useEffect, useState } from 'react';
import { FiClock, FiMoon, FiRotateCcw, FiSun, FiUsers } from 'react-icons/fi';
import { FaCrown } from 'react-icons/fa';
import { JobsView } from './components/runs/JobsView';
import { WorkersView } from './components/workers/WorkersView';
import type { Job, ServiceHealth } from './state/store';
import './styles/theme.css';
import { ResizablePanel, useLayout } from './components/layout/Workspace';
import { PersonalityControl } from './components/layout/PersonalityControl';

// The Queen app: the jobs the Queen leads (their workers, conversation and transcripts),
// and her team (saved workers, skills). Jobs are started by talking to the Queen.
export const App: React.FC = () => {
  const { reset } = useLayout();
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try { return localStorage.getItem('queen.theme') === 'light' ? 'light' : 'dark'; } catch { return 'dark'; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('queen.theme', theme); } catch { /* storage is optional */ }
  }, [theme]);
  const [activeView, setActiveView] = useState<'jobs' | 'workers'>('jobs');
  const [projectRoot, setProjectRoot] = useState('Connecting…');
  const [healthStatus, setHealthStatus] = useState<'ready' | 'failed' | 'connecting'>('connecting');
  const [adapterHealth, setAdapterHealth] = useState<ServiceHealth['adapters'] | null>(null);
  const [healthNote, setHealthNote] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const refreshContext = useCallback(async () => {
    try {
      const sessionResponse = await fetch('/v1/session');
      if (!sessionResponse.ok) throw new Error('Could not establish the local browser session.');
      const [healthResponse, contextResponse] = await Promise.all([fetch('/v1/health'), fetch('/v1/gui/context')]);
      if (!healthResponse.ok || !contextResponse.ok) throw new Error('Queen service is unavailable.');
      const [health, context] = await Promise.all([healthResponse.json(), contextResponse.json()]);
      setHealthStatus(health.status === 'ok' ? 'ready' : 'failed');
      setAdapterHealth(health.adapters || null);
      setHealthNote(health.note || null);
      setProjectRoot(context.project_root || 'Unknown project');
      const contextJobs: Job[] = context.jobs || [];
      setJobs(contextJobs);
      setSelectedJobId((current) => {
        if (current && contextJobs.some((job) => job.job_id === current)) return current;
        const running = contextJobs.find((job) => job.status === 'queued' || job.status === 'running');
        return running?.job_id || contextJobs[0]?.job_id || null;
      });
      setRefreshError(null);
    } catch (error) {
      setHealthStatus('failed');
      setRefreshError(error instanceof Error ? error.message : String(error));
    }
  }, []);
  useEffect(() => { void refreshContext(); }, [refreshContext]);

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

  // The job list holds summaries; load the full job when one is opened.
  useEffect(() => {
    if (!selectedJobId || !selectedIsPartial) return;
    let cancelled = false;
    fetch(`/v1/jobs/${encodeURIComponent(selectedJobId)}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((job: Job | null) => { if (!cancelled && job?.job_id) upsertJob(job); })
      .catch(() => { /* the live stream or the next selection retries */ });
    return () => { cancelled = true; };
  }, [selectedJobId, selectedIsPartial, upsertJob]);

  // Live job stream: every job update is pushed, so nothing polls the job list.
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
    return () => { closed = true; window.clearTimeout(reconnectTimer); source?.close(); };
  }, [refreshContext, upsertJob]);

  const nav = (id: 'jobs' | 'workers', label: string, icon: React.ReactNode) => (
    <button type="button" className={`nav-tab ${activeView === id ? 'active' : ''}`} aria-current={activeView === id ? 'page' : undefined} title={label} onClick={() => setActiveView(id)}>{icon}<span>{label}</span></button>
  );

  return (
    <>
      <ResizablePanel id="navigation" rail className="app-sidebar">
        <div className="brand-group"><div className="brand-icon"><FaCrown /></div><h1 className="brand-title">Queen</h1></div>
        <nav className="primary-navigation" aria-label="Primary navigation">
          {nav('jobs', 'Jobs', <FiClock />)}
          {nav('workers', 'Workers', <FiUsers />)}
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
            <button className="btn-sm btn-secondary" onClick={() => void refreshContext()}>Retry</button>
          </div>
        )}

        <main className="app-main">
          <div style={{ display: activeView === 'jobs' ? 'flex' : 'none', width: '100%', height: '100%', flex: 1, minHeight: 0 }}>
            <JobsView jobs={jobs} activeJobId={selectedJobId} activeJobData={activeJobData} onSelectJob={setSelectedJobId} onRefresh={refreshContext} />
          </div>
          <div style={{ display: activeView === 'workers' ? 'flex' : 'none', width: '100%', height: '100%', flex: 1, minHeight: 0 }}>
            {activeView === 'workers' && <WorkersView />}
          </div>
        </main>
      </div>
    </>
  );
};
