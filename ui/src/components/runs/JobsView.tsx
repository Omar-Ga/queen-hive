import React, { useEffect, useState } from 'react';
import { FiAlertCircle, FiCheckCircle, FiClock, FiList, FiMessageSquare, FiRefreshCw, FiX, FiXCircle } from 'react-icons/fi';
import type { Job, NodeRun, RoomMessage, RoomView, RunEvent } from '../../state/store';
import { adapterLabel, useAdapters } from '../../state/adapters';
import { selectVisibleEvents } from '../../state/eventVisibility';
import { ResizablePanel, Tabs, useLayout, useWorkspacePanels } from '../layout/Workspace';
import { RunTranscript } from './RunTranscript';
import { TranscriptMarkdown } from './Markdown';

// Jobs are rooms the Queen leads. The list shows every job; a job shows its workers,
// the conversation between the Queen and them, each worker's transcript, and the record.

const live = (status: Job['status']) => status === 'queued' || status === 'running';
const title = (job: Job) => job.work_order.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '') || 'Work order';
const formatTime = (value?: string | null) => (value ? new Date(value).toLocaleTimeString() : '');
const formatDuration = (ms?: number | null) => (typeof ms === 'number' ? (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`) : '');
const formatTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

function StatusLabel({ status }: { status: string }) {
  const icon = status === 'succeeded' ? <FiCheckCircle /> : status === 'failed' || status === 'canceled' || status === 'interrupted' ? <FiXCircle />
    : status === 'running' ? <span className="spinner-dot" /> : <FiClock />;
  return <span className={`job-status ${status}`} aria-label={`Status: ${status}`}>{icon}{status}</span>;
}

// Who said what to whom, in the room's own terms.
function messageHeading(message: RoomMessage, names: Record<string, string>) {
  const who = (id: string | null) => (id === 'queen' ? 'Queen' : (id && names[id]) || id || 'someone');
  const from = who(message.from_id); const to = who(message.to_id);
  if (message.kind === 'answer') return message.to_id === 'queen' ? `${from} reported` : `${from} answered ${to}`;
  if (message.from_id === 'queen') return message.kind === 'tell' ? `Queen left a note for ${to}` : `Queen to ${to}`;
  if (message.kind === 'ask') return message.to_id === 'queen' ? `${from} asked the Queen` : `${from} asked ${to}`;
  if (message.kind === 'tell') return `${from} left a note for ${to}`;
  return `${from}'s turn failed`;
}

// The room's conversation, refreshed while the job runs.
function useRoom(job: Job | null) {
  const [room, setRoom] = useState<{ jobId: string; view: RoomView } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const jobId = job?.job_id || null;
  const running = job ? live(job.status) : false;
  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;
    let timer: number | undefined;
    const load = async () => {
      try {
        const response = await fetch(`/v1/jobs/${encodeURIComponent(jobId)}/room`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'The room is unavailable.');
        if (!cancelled) { setRoom({ jobId, view: data }); setError(null); }
      } catch (failure) {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (!cancelled && running) timer = window.setTimeout(() => void load(), 2500);
      }
    };
    void load();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [jobId, running, job?.updated_at]);
  return { room: room?.jobId === jobId ? room.view : null, error };
}

// The job's recorded events, all pages; another job's history is never shown under this one.
function useEvents(jobId: string | null, cursor: number) {
  const [loaded, setLoaded] = useState<{ jobId: string; events: RunEvent[] } | null>(null);
  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;
    (async () => {
      const all: RunEvent[] = [];
      let after = 0;
      for (let page = 0; page < 50; page += 1) {
        const response = await fetch(`/v1/jobs/${encodeURIComponent(jobId)}/events?after_seq=${after}&limit=500`);
        if (!response.ok) return;
        const body = await response.json();
        all.push(...(body.events || []));
        if (!body.events?.length || body.next_after_seq === after) break;
        after = body.next_after_seq;
      }
      if (!cancelled) setLoaded({ jobId, events: all });
    })().catch(() => {});
    return () => { cancelled = true; };
  }, [jobId, cursor]);
  return selectVisibleEvents(jobId, loaded) as RunEvent[] | null;
}

// While the job is open a worker is working, asleep (not woken yet), has reported, or its
// last turn failed; once the job ends its last outcome stands.
function workerState(worker: NodeRun, jobOpen: boolean) {
  if (worker.status === 'pending') return jobOpen ? 'asleep' : 'skipped';
  if (worker.status === 'succeeded') return jobOpen ? 'reported' : 'succeeded';
  return worker.status;
}

function WorkerCard({ worker, spend, adapters, jobOpen }: { worker: NodeRun; spend?: { work: number; turns: number }; adapters: ReturnType<typeof useAdapters>; jobOpen: boolean }) {
  const level = worker.effort || worker.variant;
  return <article className={`room-worker ${worker.status}`}>
    <header>
      <strong>{worker.name || worker.id}</strong>
      <StatusLabel status={workerState(worker, jobOpen)} />
    </header>
    <p className="muted text-xs">{adapterLabel(adapters, worker.type)} · <code>{worker.model}{level ? `@${level}` : ''}</code>{spend ? ` · ${formatTokens(spend.work)} work tokens · ${spend.turns} turn${spend.turns === 1 ? '' : 's'}` : ''}{worker.duration_ms ? ` · ${formatDuration(worker.duration_ms)}` : ''}</p>
    {worker.error && <p className="text-danger text-xs">{worker.error}</p>}
    {worker.result && <details><summary>Latest report</summary><TranscriptMarkdown content={worker.result} /></details>}
  </article>;
}

interface Props {
  jobs: Job[];
  activeJobId: string | null;
  activeJobData: Job | null;
  onSelectJob: (id: string) => void;
  onRefresh: () => Promise<void> | void;
}

export const JobsView: React.FC<Props> = ({ jobs, activeJobId, activeJobData, onSelectJob, onRefresh }) => {
  const adapters = useAdapters();
  const { preferences, update: updatePanel } = useLayout();
  const { ref: layoutRef, sizing } = useWorkspacePanels(['runs']);
  const [tab, setTab] = useState('overview');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [canceling, setCanceling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const { room, error: roomError } = useRoom(activeJobData);
  const events = useEvents(activeJobData?.job_id || null, activeJobData?.last_event_seq ?? -1);
  useEffect(() => { setCancelError(null); }, [activeJobId]);

  const filteredJobs = jobs.filter((job) => (statusFilter === 'all' || job.status === statusFilter)
    && `${job.work_order} ${job.job_id}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  const names = Object.fromEntries((activeJobData?.node_runs || []).map((worker) => [worker.id, worker.name || worker.id]));

  const handleCancel = async () => {
    if (!activeJobData) return;
    setCanceling(true); setCancelError(null);
    try {
      const response = await fetch(`/v1/jobs/${encodeURIComponent(activeJobData.job_id)}/cancel`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Canceled from the Queen app.' }),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Could not cancel the job.');
      await onRefresh();
    } catch (failure) {
      setCancelError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setCanceling(false);
    }
  };

  return (
    <div className="runs-view-container">
      <header className="editor-header"><h2>Jobs</h2><div className="editor-header-actions">
        {preferences.runs.collapsed && <button type="button" className="btn-secondary" onClick={() => updatePanel('runs', { collapsed: false })}><FiList /> Jobs</button>}
        <button type="button" className="btn-secondary" onClick={() => void onRefresh()}><FiRefreshCw /> Refresh</button>
      </div></header>
      <div className="runs-layout" ref={layoutRef}>
        <ResizablePanel id="runs" sizing={sizing.runs} className="jobs-card">
          <div className="inspector-header"><h3>Jobs <span className="muted">{jobs.length}</span></h3></div>
          <div className="run-list-tools"><input aria-label="Search jobs" placeholder="Search jobs…" value={search} onChange={(event) => setSearch(event.target.value)} />
            <select aria-label="Filter jobs by status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
              <option value="all">All statuses</option>{['running', 'queued', 'succeeded', 'failed', 'canceled', 'interrupted'].map((status) => <option key={status} value={status}>{status[0].toUpperCase() + status.slice(1)}</option>)}
            </select>
          </div>
          {filteredJobs.length === 0 ? (
            <p className="empty-list muted">{jobs.length ? 'No jobs match your filters.' : 'No jobs yet. Ask the Queen for something: she opens a job and spawns its workers.'}</p>
          ) : (
            <div className="job-list">
              {filteredJobs.map((job) => (
                <button key={job.job_id} className={`job-list-item ${job.job_id === activeJobId ? 'active' : ''}`} onClick={() => onSelectJob(job.job_id)}>
                  <span className="job-list-title">{title(job)}</span>
                  <StatusLabel status={job.status} />
                  <time className="text-xs muted">{new Date(job.created_at).toLocaleDateString()}</time>
                </button>
              ))}
            </div>
          )}
        </ResizablePanel>

        {activeJobData && (
          <section className="job-detail-card">
            <div className="section-heading">
              <div><p className="eyebrow">Job</p><h2>{title(activeJobData)}</h2></div>
              <StatusLabel status={activeJobData.status} />
            </div>
            <Tabs value={tab} onChange={setTab} tabs={[{ id: 'overview', label: 'Overview' }, { id: 'conversation', label: 'Conversation' }, { id: 'transcript', label: 'Transcripts' }, { id: 'details', label: 'Details' }]} label="Job details" prefix="run" />
            <div id="run-content" role="tabpanel" aria-labelledby={`run-tab-${tab}`} className="run-detail-content">
              {live(activeJobData.status) && (
                <div className="meta-row">
                  <button className="btn-secondary btn-sm" onClick={() => void handleCancel()} disabled={canceling}
                    title="Stop queued work or terminate the working workers' process trees. Edits already made are not undone.">
                    <FiX /> {canceling ? 'Canceling…' : 'Cancel job'}
                  </button>
                  {cancelError && <span className="muted text-xs" role="alert">{cancelError}</span>}
                </div>
              )}

              <div hidden={tab !== 'overview'} className="run-overview">
                <section className="progress-overview">
                  <div><h3>{activeJobData.activity || 'Waiting'}</h3>
                    <p className="muted">{activeJobData.status === 'queued' ? (activeJobData.wait_reason || 'Waiting to start.') : live(activeJobData.status) ? 'The Queen leads this job: she spawns workers, writes to them and closes it.' : `Finished ${new Date(activeJobData.updated_at).toLocaleString()}`}</p></div>
                </section>
                {activeJobData.error && <div className="error-block" role="alert"><strong><FiAlertCircle /> {activeJobData.error_category === 'closed_not_done' ? 'Closed as not done' : 'Job failed'}</strong><p>{activeJobData.error}</p></div>}
                {activeJobData.result && <section className="overview-card"><h3>Result</h3><TranscriptMarkdown content={String(activeJobData.result)} /></section>}
                {!activeJobData.result && activeJobData.awaiting_queen && <section className="overview-card"><h3>Latest report to the Queen</h3><p className="muted text-xs">From {names[activeJobData.awaiting_queen.worker] || activeJobData.awaiting_queen.worker} at {formatTime(activeJobData.awaiting_queen.since)}</p><TranscriptMarkdown content={activeJobData.awaiting_queen.report} /></section>}
                <section className="overview-card"><h3>Workers <span className="muted">{activeJobData.node_runs?.length || 0}</span>{room?.spend?.work ? <span className="muted text-xs"> · {formatTokens(room.spend.work)} work tokens</span> : null}</h3>
                  {!activeJobData.node_runs?.length ? <p className="muted">No workers yet. The Queen spawns them as the work needs.</p>
                    : <div className="room-workers">{activeJobData.node_runs.filter((worker) => worker.id !== 'queen').map((worker) => <WorkerCard key={worker.id} worker={worker} spend={room?.spend?.by_worker?.[worker.id]} adapters={adapters} jobOpen={live(activeJobData.status)} />)}</div>}
                </section>
                <section className="overview-card"><h3>Recent events</h3>
                  {events === null ? <p className="muted">Loading events…</p> : !events.length ? <p className="muted">No recorded events yet.</p>
                    : <div className="recent-events">{events.slice(-6).reverse().map((event) => <div key={event.seq}><time className="muted text-xs">{formatTime(event.at)}</time><span>{String(event.payload?.display || event.type)}{event.node_id ? ` · ${names[event.node_id] || event.node_id}` : ''}</span></div>)}</div>}
                </section>
              </div>

              <div hidden={tab !== 'conversation'} className="run-section">
                {roomError && <p className="text-danger" role="alert">{roomError}</p>}
                {!room ? <p className="muted">Loading the conversation…</p> : !room.messages.length
                  ? <p className="muted">Nothing has been said yet. The Queen's messages, worker reports, questions and notes appear here.</p>
                  : <ol className="room-messages">{room.messages.map((message) => (
                    <li key={message.seq} className={`room-message ${message.kind} ${message.from_id === 'queen' ? 'from-queen' : ''} ${message.to_id === 'queen' ? 'to-queen' : ''}`}>
                      <div className="room-message-heading"><FiMessageSquare aria-hidden="true" /><strong>{messageHeading(message, names)}</strong><time className="muted text-xs">{formatTime(message.at)}</time>{message.to_id === 'queen' && !message.delivered_at && <span className="muted text-xs">unread</span>}</div>
                      <TranscriptMarkdown content={message.text} />
                    </li>))}</ol>}
                <p className="muted text-xs">The Queen's own messages to a worker appear in that worker's transcript.</p>
              </div>

              <div hidden={tab !== 'transcript'}><RunTranscript job={activeJobData} active={tab === 'transcript'} key={activeJobData.job_id} /></div>

              <div hidden={tab !== 'details'} className="run-section">
                <div className="meta-row">
                  <span className="muted text-xs">Job ID</span><code className="text-xs">{activeJobData.job_id}</code>
                  <span className="muted text-xs">Submission ID</span><code className="text-xs">{activeJobData.submission_id}</code>
                </div>
                <dl className="details-list">
                  <dt>Target</dt><dd><code>{activeJobData.project_root}</code></dd>
                  {activeJobData.job_dir && <><dt>Queen's record</dt><dd><code>{activeJobData.job_dir}</code></dd></>}
                  <dt>Submitted</dt><dd>{new Date(activeJobData.created_at).toLocaleString()}</dd>
                  {activeJobData.usage && <><dt>Tokens</dt><dd>{formatTokens(Math.max(0, activeJobData.usage.input - activeJobData.usage.cached) + activeJobData.usage.output)} work · {formatTokens(activeJobData.usage.input)} input ({formatTokens(activeJobData.usage.cached)} cached) · {formatTokens(activeJobData.usage.output)} output · {activeJobData.usage.turns} turns</dd></>}
                </dl>
                <details open><summary>Work order</summary><TranscriptMarkdown content={activeJobData.work_order} /></details>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
