import React, { useEffect, useState } from 'react';
import { FiAlertCircle, FiCheckCircle, FiClock, FiCpu, FiRefreshCw, FiTerminal, FiX, FiXCircle } from 'react-icons/fi';
import type { AcceptanceResult, DispatcherSnapshot, Job, RunEvent } from '../../state/store';
import { selectVisibleEvents } from '../../state/eventVisibility';
import { workflowLabel } from '../../state/workflowTabs';

interface WorkOrderViewProps {
  jobs: Job[];
  activeJobId: string | null;
  activeJobData: Job | null;
  dispatcher?: DispatcherSnapshot | null;
  onSelectJob: (jobId: string) => void;
  onRefresh: () => Promise<void>;
}

const AcceptanceResultCard: React.FC<{ result: AcceptanceResult }> = ({ result }) => {
  const statusIcon =
    result.status === 'passed' ? (
      <FiCheckCircle className="text-green-500" />
    ) : result.status === 'failed' ? (
      <FiXCircle className="text-red-500" />
    ) : (
      <FiAlertCircle className="text-yellow-500" />
    );

  return (
    <div className={`acceptance-result-card ${result.status}`}>
      <div className="acceptance-result-header">
        {statusIcon}
        <strong>{result.check_id}</strong>
        <span className="muted text-xs">{result.check_type}</span>
        <span className={`node-status-tag ${result.status}`}>{result.status}</span>
      </div>
      <div className="acceptance-result-body">
        <div className="meta-row">
          <span className="muted text-xs">Expected</span>
          <code className="text-xs">{JSON.stringify(result.expected)}</code>
        </div>
        <div className="meta-row">
          <span className="muted text-xs">Actual</span>
          <code className="text-xs">{JSON.stringify(result.actual)}</code>
        </div>
        <div className="meta-row">
          <span className="muted text-xs">Evidence</span>
          <span className="text-xs">{result.evidence}</span>
        </div>
        <div className="meta-row">
          <span className="muted text-xs">Time</span>
          <code className="text-xs">{new Date(result.timestamp).toLocaleTimeString()}</code>
        </div>
      </div>
    </div>
  );
};

export const WorkOrderView: React.FC<WorkOrderViewProps> = ({
  jobs,
  activeJobId,
  activeJobData,
  dispatcher,
  onSelectJob,
  onRefresh,
}) => {
  const [selectedExecutionId, setSelectedExecutionId] = useState<string | null>(null);
  const [executionDetail, setExecutionDetail] = useState<Record<string, any> | null>(null);
  const [executionError, setExecutionError] = useState<string | null>(null);
  useEffect(() => { setSelectedExecutionId(null); setExecutionDetail(null); setExecutionError(null); }, [activeJobId]);
  useEffect(() => {
    setExecutionDetail(null); setExecutionError(null);
    if (!activeJobId || !selectedExecutionId) return;
    let cancelled = false;
    fetch(`/v1/jobs/${encodeURIComponent(activeJobId)}/executions/${encodeURIComponent(selectedExecutionId)}`)
      .then(async (response) => { const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Execution detail unavailable.'); if (!cancelled) setExecutionDetail(data); })
      .catch((error) => { if (!cancelled) setExecutionError(error.message); });
    return () => { cancelled = true; };
  }, [activeJobId, selectedExecutionId, activeJobData?.updated_at]);
  const [runEvents, setRunEvents] = useState<RunEvent[] | null>(null);
  const [eventsForJob, setEventsForJob] = useState<string | null>(null);
  const [eventsTruncated, setEventsTruncated] = useState(false);
  const [timelineNonce, setTimelineNonce] = useState(0);
  const [canceling, setCanceling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  // Durable event cursor: advances on every persisted event (live or
  // reconnect), so the trail below always converges with the event store.
  const eventCursor = activeJobData?.last_event_seq ?? -1;

  // Durable activity trail: fetched from the persisted event store on job
  // select, on every new persisted event, and on manual refresh — so a
  // reconnecting UI restores the full recorded timeline even after missed
  // SSE messages. Pages are followed to the end: a long chain can retain
  // more events than one page, and showing only the first page would
  // silently present an incomplete history.
  useEffect(() => {
    // Clear the previous job's trail synchronously on selection change so a
    // slow fetch can never leave another job's history on screen.
    setRunEvents(null);
    setEventsForJob(null);
    setEventsTruncated(false);
    if (!activeJobId) {
      return;
    }
    const state = { cancelled: false };
    const PAGE_LIMIT = 500;
    const MAX_PAGES = 100;
    const loadAllPages = async () => {
      const all: RunEvent[] = [];
      let after = 0;
      let truncated = false;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const response = await fetch(
          `/v1/jobs/${encodeURIComponent(activeJobId)}/events?after_seq=${after}&limit=${PAGE_LIMIT}`
        );
        if (!response.ok) return null;
        const data = await response.json();
        const events: RunEvent[] = data.events || [];
        all.push(...events);
        const next = typeof data.next_after_seq === 'number' ? data.next_after_seq : after;
        if (events.length === 0 || next <= after) break;
        after = next;
        if (state.cancelled) return null;
        if (page === MAX_PAGES - 1 && events.length === PAGE_LIMIT) {
          // Guard reached with a full final page: more history may remain.
          truncated = true;
        }
      }
      return { events: all, truncated };
    };
    loadAllPages()
      .then((result) => {
        if (!state.cancelled && result) {
          setRunEvents(result.events);
          setEventsTruncated(result.truncated);
          setEventsForJob(activeJobId);
        }
      })
      .catch(() => {});
    return () => {
      state.cancelled = true;
    };
  }, [activeJobId, eventCursor, timelineNonce]);

  const handleRefresh = () => {
    setTimelineNonce((n) => n + 1);
    void onRefresh();
  };

  const handleCancel = async () => {
    if (!activeJobId || canceling) return;
    setCanceling(true);
    setCancelError(null);
    try {
      const response = await fetch(`/v1/jobs/${encodeURIComponent(activeJobId)}/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Canceled from run history.' }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Failed to cancel job.');
      setTimelineNonce((n) => n + 1);
      await onRefresh();
    } catch (error) {
      setCancelError(error instanceof Error ? error.message : String(error));
    } finally {
      setCanceling(false);
    }
  };

  const formatDuration = (ms: number | null | undefined) => {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'unavailable';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${(ms / 1000).toFixed(1)}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  };

  const formatTime = (iso: string | null | undefined) => {
    if (!iso) return 'unavailable';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return 'unavailable';
    return date.toLocaleTimeString();
  };

  const errorCategoryLabel = (category: string | null | undefined) => {
    switch (category) {
      case 'worker_blocked': return 'Blocked by worker';
      case 'provider_failure': return 'Provider failure';
      case 'transient': return 'Transient provider issue (not retried)';
      case 'timeout': return 'Timed out';
      case 'contract_violation': return 'Bad worker output';
      case 'handoff_missing': return 'Missing handoff';
      case 'skill_unreadable': return 'Skill unreadable';
      case 'startup_failure': return 'Worker failed to start';
      case 'canceled': return 'Canceled';
      case 'interrupted': return 'Interrupted';
      case 'uncertain': return 'Uncertain (not replayed)';
      case 'unknown': return 'Failed (unknown reason)';
      default: return null;
    }
  };

  const queueMs = (() => {
    if (!activeJobData) return null;
    const starts = (activeJobData.node_runs || [])
      .map((nr) => nr.started_at)
      .filter((value): value is string => Boolean(value))
      .sort();
    if (starts.length === 0 || !activeJobData.created_at) return null;
    const ms = Date.parse(starts[0]) - Date.parse(activeJobData.created_at);
    return Number.isFinite(ms) && ms >= 0 ? ms : null;
  })();

  const visibleEvents = selectVisibleEvents(
    activeJobId,
    runEvents && eventsForJob ? { jobId: eventsForJob, events: runEvents } : null
  );
  const showTruncated = eventsTruncated && eventsForJob === activeJobId && visibleEvents !== null;
  const trailEvents = (visibleEvents || []).filter(
    (event) => event.type === 'node.activity' || event.type === 'node.diagnostic'
  );
  const nodeName = (id: string | null) =>
    (activeJobData?.node_runs || []).find((nr) => nr.id === id)?.name || id || 'job';
  const statusLabel = (status: string) => {
    const icon =
      status === 'succeeded' ? (
        <FiCheckCircle />
      ) : status === 'failed' || status === 'canceled' || status === 'interrupted' ? (
        <FiXCircle />
      ) : status === 'running' ? (
        <span className="spinner-dot" />
      ) : (
        <FiClock />
      );
    return (
      <span className={`job-status ${status}`} aria-label={`Status: ${status}`}>
        {icon}
        {status}
      </span>
    );
  };

  return (
    <div className="runs-view-container">
      <div className="runs-layout work-order-layout">
        <section className="card cli-info-banner">
          <div className="cli-info-content">
            <span className="cli-info-icon"><FiTerminal /></span>
            <div>
              <h3>Run history</h3>
              <p className="muted">
                Submit work orders via the CLI surface:{' '}
                <code>queenctl submit &lt;work-order.md&gt; [--submission-id &lt;id&gt;]</code>
              </p>
            </div>
          </div>
        </section>

        <section className="card jobs-card">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Work orders</p>
              <h2>Execution history ({jobs.length})</h2>
            </div>
            <button className="btn-secondary btn-sm" onClick={handleRefresh}>
              <FiRefreshCw /> Refresh
            </button>
          </div>
          {jobs.length === 0 ? (
            <p className="muted">No work orders have been submitted yet.</p>
          ) : (
            <div className="job-list">
              {jobs.map((job) => (
                <button
                  key={job.job_id}
                  className={`job-list-item ${job.job_id === activeJobId ? 'active' : ''}`}
                  onClick={() => onSelectJob(job.job_id)}
                >
                  <span className="job-list-title">
                    {job.work_order.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '') || 'Work order'}
                  </span>
                  <span className="workflow-pill" title="Saved workflow this run executed">
                    {workflowLabel(job)}
                  </span>
                  {statusLabel(job.status)}
                  <code>{job.job_id.slice(0, 8)}</code>
                </button>
              ))}
            </div>
          )}
        </section>

        {activeJobData && (
          <section className="card job-detail-card">
            <div className="section-heading">
              <div>
                <p className="eyebrow">Job execution</p>
                <h2>{activeJobData.activity || 'Work order'}</h2>
              </div>
              {statusLabel(activeJobData.status)}
            </div>

            {(activeJobData.status === 'queued' || activeJobData.status === 'running') && (
              <div className="meta-row">
                <button
                  className="btn-secondary btn-sm"
                  onClick={() => void handleCancel()}
                  disabled={canceling}
                  title="Stop queued work or terminate the active worker process tree. Edits already made are not undone."
                >
                  <FiX /> {canceling ? 'Canceling…' : 'Cancel job'}
                </button>
                {cancelError && <span className="muted text-xs" role="alert">{cancelError}</span>}
              </div>
            )}

            <div className="meta-row">
              <span className="muted text-xs">Job ID</span>
              <code className="text-xs">{activeJobData.job_id}</code>
              <span className="muted text-xs">Submission ID</span>
              <code className="text-xs">{activeJobData.submission_id}</code>
              <span className="muted text-xs">Workflow</span>
              <code className="text-xs" title="Frozen at submission — retained after renames">
                {workflowLabel(activeJobData)}
              </code>
            </div>

            <div className="result-block">
              <h3>Target directory</h3>
              <code className="text-xs">{activeJobData.project_root}</code>
            </div>

            {activeJobData.workspace_path && <div className="result-block"><h3>Shared job folder</h3><code className="text-xs">{activeJobData.workspace_path}</code></div>}
            {activeJobData.loop && <div className="result-block">
              <h3>Repair loop</h3>
              <p>Pass {activeJobData.loop.pass ?? 1} / {activeJobData.loop.max_passes ?? 3} · {activeJobData.loop.status || activeJobData.status}</p>
              {activeJobData.loop.criteria && <p>{activeJobData.loop.criteria}</p>}
              {activeJobData.loop.latest_findings && <details open><summary>Latest findings</summary><pre className="output-box">{activeJobData.loop.latest_findings}</pre></details>}
              {(activeJobData.loop.rounds || activeJobData.rounds || []).map((round, index) => <details key={round.execution_id || round.pass || index}><summary>Pass {round.pass || index + 1} · {round.decision || round.status || 'evaluated'}</summary>
                {(round.findings || round.feedback || round.evidence) && <pre className="output-box">{typeof (round.findings || round.feedback || round.evidence) === 'string' ? (round.findings || round.feedback || round.evidence) : JSON.stringify(round.findings || round.feedback || round.evidence, null, 2)}</pre>}
                {(round.acceptance_results || round.check_results || []).map((result: AcceptanceResult) => <AcceptanceResultCard key={result.check_id} result={result} />)}
              </details>)}
            </div>}
            {!!activeJobData.executions?.length && <div className="result-block">
              <h3>Worker executions</h3>
              <div className="chain-node-list">{activeJobData.executions.map((execution) => <button type="button" className="btn-secondary execution-history-row" key={execution.execution_id} aria-pressed={selectedExecutionId === execution.execution_id} onClick={() => setSelectedExecutionId(execution.execution_id)}>
                {execution.name || nodeName(execution.node_id)} · pass {execution.pass} · {execution.status}<span className="text-xs muted">{execution.execution_id}</span>
              </button>)}</div>
              {executionError && <p role="alert" className="text-danger">{executionError}</p>}
              {executionDetail && <div className="execution-detail">
                <h4>Execution {selectedExecutionId}</h4>
                {(executionDetail.session_id || executionDetail.execution?.session_id) && <div className="meta-row"><span className="muted text-xs">Native session</span><code className="text-xs">{executionDetail.session_id || executionDetail.execution.session_id}</code></div>}
                {(executionDetail.resumed_from_session_id || executionDetail.execution?.resumed_from_session_id) && <p className="text-xs muted">Continued the worker's existing session for this job.</p>}
                {(executionDetail.usage || executionDetail.session_usage) && <details><summary>Recorded usage</summary><pre className="output-box">{JSON.stringify({ execution: executionDetail.usage || null, session: executionDetail.session_usage || null }, null, 2)}</pre></details>}
                {(executionDetail.paths || executionDetail.execution?.paths) && <pre className="output-box">{JSON.stringify(executionDetail.paths || executionDetail.execution.paths, null, 2)}</pre>}
                {(executionDetail.inputs || executionDetail.execution?.inputs)?.length > 0 && <details open><summary>Resolved input files</summary><pre className="output-box">{JSON.stringify(executionDetail.inputs || executionDetail.execution.inputs, null, 2)}</pre></details>}
                {(executionDetail.prompt || executionDetail.execution?.prompt) && <details><summary>Actual execution prompt</summary><pre className="prompt-preview-block">{executionDetail.prompt || executionDetail.execution.prompt}</pre></details>}
                {(executionDetail.result || executionDetail.execution?.result) && <details open><summary>Result</summary><pre className="output-box">{executionDetail.result || executionDetail.execution.result}</pre></details>}
                {(executionDetail.handoff || executionDetail.execution?.handoff) && <details><summary>Handoff</summary><pre className="output-box">{executionDetail.handoff || executionDetail.execution.handoff}</pre></details>}
              </div>}
            </div>}

            {dispatcher && (
              <div className="meta-row">
                <span className="muted text-xs">Capacity</span>
                <code className="text-xs">{dispatcher.active_jobs.length}/{dispatcher.max_active_jobs} active</code>
                <span className="muted text-xs">Locked targets</span>
                <code className="text-xs">{Object.keys(dispatcher.active_targets).length}</code>
              </div>
            )}

            {activeJobData.status === 'queued' && (
              <div className="meta-row">
                <span className="muted text-xs">Queue position</span>
                <code className="text-xs">{activeJobData.queue_position ?? 'unavailable'}</code>
                <span className="muted text-xs">Wait reason</span>
                <code className="text-xs">{activeJobData.wait_reason ?? 'unavailable'}</code>
              </div>
            )}

            <div className="result-block">
              <h3>Original work order</h3>
              <pre className="saved-work-order">{activeJobData.work_order}</pre>
            </div>

            {activeJobData.error && (
              <div className="job-error" role="alert">
                <strong><FiAlertCircle /> Workflow stopped with error</strong>
                <p>{activeJobData.error}</p>
              </div>
            )}

            <div className="chain-progress-section">
              <h3>Run timeline</h3>
              {showTruncated && (
                <div className="job-error" role="note">
                  <strong><FiAlertCircle /> Event history may be incomplete</strong>
                  <p>Showing the first {visibleEvents?.length || 0} retained events; the full history exceeds the client page guard. Refine filters or inspect via <code>queenctl events</code>.</p>
                </div>
              )}
              <div className="meta-row">
                <span className="muted text-xs">Queue wait</span>
                <code className="text-xs" title={queueMs === null ? 'Historical detail unavailable' : undefined}>
                  {queueMs === null ? 'unavailable' : formatDuration(queueMs)}
                </code>
                <span className="muted text-xs">Recorded events</span>
                <code className="text-xs">{visibleEvents === null ? 'loading…' : visibleEvents.length}</code>
              </div>
              {(activeJobData.node_runs || []).map((nr, index) => {
                const category = errorCategoryLabel(nr.error_category);
                const timingUnknown = !nr.started_at;
                return (
                  <div key={`timeline-${nr.id || index}`} className="chain-node-card">
                    <div className="chain-node-header">
                      <div className="chain-node-title">
                        <span className={`progress-indicator ${nr.status}`} />
                        <span className="node-index">{index + 1}.</span>
                        <strong>{nr.name}</strong>
                        <span className="node-status-tag">{nr.status}</span>
                        {category && <span className="node-status-tag">{category}</span>}
                      </div>
                    </div>
                    <div className="meta-row" title={timingUnknown ? 'Historical detail unavailable' : undefined}>
                      <span className="muted text-xs">Start</span>
                      <code className="text-xs">{formatTime(nr.started_at)}</code>
                      <span className="muted text-xs">End</span>
                      <code className="text-xs">{nr.status === 'running' ? 'in progress' : formatTime(nr.finished_at)}</code>
                      <span className="muted text-xs">Duration</span>
                      <code className="text-xs">{nr.status === 'running' ? 'running' : formatDuration(nr.duration_ms)}</code>
                    </div>
                    <div className="meta-row">
                      <span className="muted text-xs">Usage</span>
                      <code className="text-xs">
                        {nr.usage ? `${nr.usage.input_tokens ?? '?'} in · ${nr.usage.output_tokens ?? '?'} out${nr.usage.complete === false ? ' · partial' : ''}${nr.usage.scope === 'cumulative' ? ' · cumulative' : ''}` : 'usage unavailable'}
                      </code>
                      {nr.exit?.timeout && <span className="node-status-tag">timed out</span>}
                      {Number.isInteger(nr.exit?.code) && (
                        <span className="muted text-xs">exit {nr.exit?.code}</span>
                      )}
                    </div>
                  </div>
                );
              })}
              {trailEvents.length > 0 && (
                <details className="chain-node-handoff">
                  <summary><strong>Activity trail ({trailEvents.length})</strong></summary>
                  <div className="chain-node-list">
                    {trailEvents.slice(-20).map((event) => (
                      <div key={event.seq} className="meta-row">
                        <code className="text-xs muted">{formatTime(event.at)}</code>
                        <span className="muted text-xs">{nodeName(event.node_id)}</span>
                        <span className="text-xs">
                          {String(event.payload?.display || event.type)}
                        </span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>

            <div className="chain-progress-section">
              <h3>Worker chain progress</h3>
              {activeJobData.node_runs && activeJobData.node_runs.length > 0 ? (
                <div className="chain-node-list">
                  {activeJobData.node_runs.map((nr, index) => (
                    <div key={nr.id || index} className={`chain-node-card ${nr.status}`}>
                      <div className="chain-node-header">
                        <div className="chain-node-title">
                          <span className={`progress-indicator ${nr.status}`} />
                          <span className="node-index">{index + 1}.</span>
                          <strong>{nr.name}</strong>
                          <span className={`node-pill ${nr.type === 'codex' ? 'codex-pill' : nr.type === 'opencode' ? 'opencode-pill' : 'agy-pill'}`}>
                            {nr.type === 'codex' ? 'Codex' : nr.type === 'opencode' ? 'OpenCode' : 'AGY'}
                          </span>
                          <code className="text-xs muted">{nr.model}</code>
                          {nr.type === 'opencode' && <code className="text-xs muted">Thinking: {nr.variant || 'auto'}</code>}
                        </div>
                        <span className="node-status-tag">{nr.status}</span>
                      </div>

                      {nr.error && (
                        <div className="chain-node-error">
                          <strong>Error / Blocker:</strong>
                          <p>{nr.error}</p>
                        </div>
                      )}

                      {nr.result && (
                        <div className="chain-node-result">
                          <strong>Result:</strong>
                          <pre className="output-box">{typeof nr.result === 'string' ? nr.result : JSON.stringify(nr.result, null, 2)}</pre>
                        </div>
                      )}

                      {nr.handoff && (
                        <details className="chain-node-handoff" open>
                          <summary><strong>Handoff to next worker:</strong></summary>
                          <pre className="output-box">{typeof nr.handoff === 'string' ? nr.handoff : JSON.stringify(nr.handoff, null, 2)}</pre>
                        </details>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="node-progress">
                  <span className={`progress-indicator ${activeJobData.status}`} />
                  <strong>Discovery</strong>
                  <span>{activeJobData.status}</span>
                  <span className="muted">AGY</span>
                </div>
              )}
            </div>

            {activeJobData.after_run_warnings && activeJobData.after_run_warnings.length > 0 && (
              <div className="job-error" role="alert">
                <strong><FiAlertCircle /> After-run warnings ({activeJobData.after_run_warnings.length})</strong>
                {activeJobData.after_run_warnings.map((warning, index) => (
                  <p key={`after-warn-${index}`}>{warning}</p>
                ))}
              </div>
            )}

            <div className="chain-progress-section">
              <h3>After-run workers</h3>
              {!activeJobData.after_run_runs || activeJobData.after_run_runs.length === 0 ? (
                <p className="muted text-xs">No after-run workers snapshotted for this job.</p>
              ) : (
                <div className="chain-node-list">
                  {activeJobData.after_run_runs.map((run, index) => {
                    const category = errorCategoryLabel((run as { error_category?: string | null }).error_category);
                    return (
                      <div key={`after-run-${run.id || index}`} className={`chain-node-card ${run.status}`}>
                        <div className="chain-node-header">
                          <div className="chain-node-title">
                            <span className={`progress-indicator ${run.status}`} />
                            <span className="node-index">{index + 1}.</span>
                            <strong>{run.name}</strong>
                            <code className="text-xs muted">every {run.interval}</code>
                            <code className="text-xs muted">{run.type} · {run.model}</code>
                          </div>
                          <span className="node-status-tag">{run.status}</span>
                        </div>
                        {run.reason && (
                          <div className="meta-row">
                            <span className="muted text-xs">Due state</span>
                            <span className="text-xs">{run.reason}</span>
                          </div>
                        )}
                        {category && <div className="meta-row"><span className="node-status-tag">{category}</span></div>}
                        {run.error && (
                          <div className="chain-node-error">
                            <strong>Error:</strong>
                            <p>{run.error}</p>
                          </div>
                        )}
                        {run.result && (
                          <div className="chain-node-result">
                            <strong>Result:</strong>
                            <pre className="output-box">{typeof run.result === 'string' ? run.result : JSON.stringify(run.result, null, 2)}</pre>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {activeJobData.acceptance_status && (
              <div className="chain-progress-section">
                <h3>Acceptance verification</h3>
                <div className="meta-row">
                  <span className="muted text-xs">Acceptance status</span>
                  {activeJobData.acceptance_status === 'not_configured' ? (
                    <span className="acceptance-status not-configured">
                      <FiClock />
                      not configured
                    </span>
                  ) : (
                    <span className={`acceptance-status ${activeJobData.acceptance_status}`}>
                      {activeJobData.acceptance_status === 'passed' && <FiCheckCircle />}
                      {activeJobData.acceptance_status === 'failed' && <FiXCircle />}
                      {activeJobData.acceptance_status === 'unknown' && <FiAlertCircle />}
                      {activeJobData.acceptance_status}
                    </span>
                  )}
                </div>
                {activeJobData.acceptance_results && activeJobData.acceptance_results.length > 0 && (
                  <div className="acceptance-results-list">
                    {activeJobData.acceptance_results.map((result, index) => (
                      <AcceptanceResultCard key={`${result.check_id}-${index}`} result={result} />
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
};
