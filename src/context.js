import path from 'node:path';

// Where Queen keeps its record of one worker turn, in the data directory (never inside
// the target): the job folder, and per execution the exact prompt and the worker's
// stderr log.
export function executionPaths({ dataDir, jobId, executionId }) {
  for (const value of [jobId, executionId]) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid job or execution ID.');
  }
  const jobDir = path.join(dataDir, 'jobs', jobId);
  const execution = path.join(jobDir, 'executions', executionId);
  return {
    job_dir: jobDir, execution,
    work_order: path.join(jobDir, 'snapshot', 'work-order.md'),
    prompt: path.join(execution, 'prompt.md'),
    stderr: path.join(execution, 'stderr.log'),
  };
}
