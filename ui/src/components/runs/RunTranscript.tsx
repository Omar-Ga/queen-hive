import React, { useEffect, useState } from 'react';
import type { Job } from '../../state/store';
import { Dialog } from '../layout/Workspace';
import { TranscriptMarkdown } from './Markdown';
import { FiMaximize2 } from 'react-icons/fi';

export function RunTranscript({ job, active }: { job: Job; active: boolean }) {
  // One entry per worker turn: "Coder · turn 2 · succeeded".
  const names = Object.fromEntries((job.node_runs || []).map((node) => [node.id, node.name || node.id]));
  const turns: Record<string, number> = {};
  const options = job.executions?.length ? job.executions.map((execution) => {
    turns[execution.node_id] = (turns[execution.node_id] || 0) + 1;
    return { key: execution.execution_id, nodeId: execution.node_id, executionId: execution.execution_id,
      label: `${names[execution.node_id] || execution.node_id} · turn ${turns[execution.node_id]} · ${execution.status}` };
  }) : (job.node_runs || []).map((node) => ({ key: node.id, nodeId: node.id, executionId: '', label: `${node.name} · ${node.status}` }));
  const [selected, setSelected] = useState('');
  const option = options.find((item) => item.key === selected) || options.find((item) => item.key === job.active_execution_id) || options[0];
  const scope = `${job.job_id}:${option?.key || ''}`;
  const [data, setData] = useState<{ scope: string; events: any[]; truncated: boolean } | null>(null);
  const [error, setError] = useState<{ scope: string; message: string } | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!active || !option) return;
    const controller = new AbortController();
    const events: any[] = [];
    let cursor = 0;
    let truncated = false;
    let timer: number | undefined;
    const load = async () => {
      try {
        for (let page = 0; page < 100; page++) {
          const query = new URLSearchParams({ after_seq: String(cursor), limit: '200' });
          if (option.executionId) query.set('execution_id', option.executionId);
          const response = await fetch(`/v1/jobs/${encodeURIComponent(job.job_id)}/nodes/${encodeURIComponent(option.nodeId)}/transcript?${query}`, { signal: controller.signal });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Transcript unavailable.');
          events.push(...(result.events || []));
          truncated ||= Boolean(result.truncated);
          const next = Number(result.next_after_seq) || cursor;
          const previousCursor = cursor;
          cursor = next;
          if ((result.events || []).length < 200 || next <= previousCursor) break;
          if (page === 99) truncated = true;
        }
        if (!controller.signal.aborted) { setData({ scope, events: [...events], truncated }); setError(null); }
      } catch (failure) {
        if (!controller.signal.aborted) setError({ scope, message: failure instanceof Error ? failure.message : String(failure) });
      } finally {
        if (!controller.signal.aborted && ['queued', 'running'].includes(job.status)) timer = window.setTimeout(() => void load(), 1000);
      }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [scope, job.status, active]);
  const content = <div className="transcript-events">
    {error?.scope === scope && <p role="alert" className="text-danger">{error.message}</p>}
    {!option ? <p className="muted">Transcripts will be available once a worker starts.</p>
      : data?.scope !== scope && error?.scope !== scope ? <p className="muted" role="status">Loading transcript…</p>
      : data?.scope === scope && <>
        {data.truncated && <p className="notice">Some transcript content was capped. Each worker's latest report is on the Overview.</p>}
        {!data.events.length && <p className="muted">No transcript events were retained for this execution.</p>}
        {data.events.map((event) => <article key={event.seq} className={`transcript-event transcript-${event.kind}`}>
          <div className="transcript-event-heading"><strong>{event.kind === 'tool' ? event.tool || 'Tool' : event.kind || event.role || 'Activity'}</strong><time>{event.at ? new Date(event.at).toLocaleTimeString() : ''}</time></div>
          {event.kind === 'tool' || event.kind === 'status' ? <details><summary>Show details</summary><pre>{event.content}</pre></details> : <TranscriptMarkdown content={event.content || ''} />}
        </article>)}
      </>}
  </div>;
  return <div className="run-transcript">
    <div className="transcript-toolbar"><label htmlFor="run-transcript-worker">Worker turn</label>
      <select id="run-transcript-worker" value={option?.key || ''} onChange={(event) => setSelected(event.target.value)}>
        {!options.length && <option value="">No turns yet</option>}
        {options.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
      </select>
      <button type="button" className="btn-secondary" onClick={() => setExpanded(true)}><FiMaximize2 /> Expand</button>
    </div>
    {content}
    {expanded && <Dialog title="Execution transcript" className="large-dialog" onClose={() => setExpanded(false)}>{content}</Dialog>}
  </div>;
}
