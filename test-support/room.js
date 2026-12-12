// A stand-in Queen for tests that exercise the service itself (queueing, cancel,
// restart, process cleanup, transcripts): open a job, spawn one worker with a message,
// and close the job when its report (or its error) arrives. `request` is the
// harness's authenticated request; it may return `{ response, body }` or `{ status, body }`.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export const SOLO_WORKER = { id: 'w1', name: 'Solo', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do the work.' };

export async function openJob(request, { workOrder = '## Objective\n\ntest\n', submissionId, projectRoot } = {}) {
  const { body } = await request('/v1/gui/jobs', json({ work_order: workOrder, ...(submissionId ? { submission_id: submissionId } : {}), ...(projectRoot ? { project_root: projectRoot } : {}) }));
  if (!body.job_id) throw new Error(`submit failed: ${JSON.stringify(body)}`);
  return body.job_id;
}

// Waits until the job is running and its room is open for the Queen.
export async function roomOpen(request, jobId, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const { body } = await request(`/v1/jobs/${jobId}`);
    if (body.status === 'running' && body.activity === 'Waiting for the Queen') return true;
    if (!['queued', 'running'].includes(body.status)) return false;
    await sleep(40);
  }
  return false;
}

export async function spawnWorker(request, jobId, worker = SOLO_WORKER, text = 'Do the work.') {
  const { body } = await request(`/v1/jobs/${jobId}/room/spawn`, json({ ...worker, ...(text ? { text } : {}) }));
  return body;
}

// The Queen's loop for one worker: wait for its report or error, then close.
export async function closeWhenDone(request, jobId, { ms = 60_000 } = {}) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const { body: job } = await request(`/v1/jobs/${jobId}`);
    if (!['queued', 'running'].includes(job.status)) return job.status;
    const { body: inbox } = await request(`/v1/jobs/${jobId}/room/queen?wait=2`);
    if (inbox.errors?.length) { await request(`/v1/jobs/${jobId}/led/close`, json({ result: inbox.errors[0].text, blocked: true })); return 'blocked'; }
    if (inbox.reports?.length) { await request(`/v1/jobs/${jobId}/led/close`, json({ result: inbox.reports.at(-1).text })); return 'closed'; }
  }
  return 'timeout';
}

// A one-worker job, as the old single-worker workflow ran it. Returns the job ID at
// once; the job reaches a terminal state on its own (unless `close` is false).
export async function soloJob(request, { worker = SOLO_WORKER, message = 'Do the work.', close = true, ...submit } = {}) {
  const jobId = await openJob(request, submit);
  (async () => {
    if (!(await roomOpen(request, jobId, 60_000))) return;
    await spawnWorker(request, jobId, worker, message);
    if (close) await closeWhenDone(request, jobId, { ms: 120_000 });
  })().catch(() => {});
  return jobId;
}

// Runs workers one after another in an open job, as a Queen that relays nothing would:
// each gets `message` and reports; the first error closes the job as not done, and
// after the last report the job is closed with it.
export async function runWorkers(request, jobId, workers, { message = 'Do the work.', ms = 60_000 } = {}) {
  if (!(await roomOpen(request, jobId, ms))) return 'not-open';
  let last = null;
  for (const worker of workers) {
    const spawned = await spawnWorker(request, jobId, worker, message);
    if (!spawned.ask_id) { await request(`/v1/jobs/${jobId}/led/close`, json({ result: spawned.error || 'spawn refused', blocked: true })); return 'refused'; }
    const end = Date.now() + ms;
    for (;;) {
      if (Date.now() > end) return 'timeout';
      const { body: job } = await request(`/v1/jobs/${jobId}`);
      if (!['queued', 'running'].includes(job.status)) return job.status;
      const { body: inbox } = await request(`/v1/jobs/${jobId}/room/queen?wait=2`);
      if (inbox.errors?.length) { await request(`/v1/jobs/${jobId}/led/close`, json({ result: inbox.errors[0].text, blocked: true })); return 'blocked'; }
      const report = inbox.reports?.find((r) => r.worker === worker.id);
      if (report) { last = report.text; break; }
    }
  }
  await request(`/v1/jobs/${jobId}/led/close`, json({ result: last || 'No worker reported.' }));
  return 'closed';
}
