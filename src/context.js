import path from 'node:path';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { ensureWorkspace, referenceWorkspace, refreshWorkspaceIndex, workspaceOutputPath, workspacePath, workspaceSection } from './workspace.js';

const HANDOFF_INLINE_LIMIT = 2_000;
const DEFAULT_HANDOFF = 'Provide a handoff summary of the work done: what you completed and verified, key decisions and file paths, and anything the next worker needs to know. Keep it concise.';

// `job_dir` is Queen's record of the job (data directory). `workspace` is the
// workers' shared scratch folder inside the project and `output` the
// execution's evidence folder inside it.
export function executionPaths({ dataDir, jobId, executionId, projectRoot }) {
  for (const value of [jobId, executionId]) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid job or execution ID.');
  }
  const jobDir = path.join(dataDir, 'jobs', jobId);
  const execution = path.join(jobDir, 'executions', executionId);
  return {
    job_dir: jobDir, execution,
    workspace: workspacePath(projectRoot, jobId),
    work_order: path.join(jobDir, 'snapshot', 'work-order.md'),
    prompt: path.join(execution, 'prompt.md'),
    context: path.join(execution, 'context.json'),
    output: workspaceOutputPath(projectRoot, jobId, executionId),
    result: path.join(execution, 'result.md'),
    handoff: path.join(execution, 'handoff.md'),
    stderr: path.join(execution, 'stderr.log'),
  };
}

export function buildWorkerPrompt({ worker, workOrder = '', workOrderPath, jobId, executionId,
  jobDir, workspace = null, inputs = [], loop = null, position, totalWorkers, nextWorkerName,
  resumed = false, preview = false, workerManifestPath }) {
  const parts = [];
  if (!resumed) parts.push(worker.instructions || '');
  else parts.push(`Continue your existing session for this job. Read the unchanged original work order at ${workOrderPath}. Your frozen worker instructions are at ${workerManifestPath || '[frozen worker manifest path]'}. Apply those instructions to this execution.`);
  // Without a real workspace (previews) the section shows placeholders.
  const shown = workspace || { dir: '[project]/.queen/jobs/[job ID]', output: '[project]/.queen/jobs/[job ID]/outputs/[execution ID]', files: null };
  parts.push(`## Execution context\n\nJob: ${jobId || '[job ID]'}\nExecution: ${executionId || '[execution ID]'}\nWorker: ${worker.name} (${worker.id})\nPosition: ${position ?? '[chain position]'} of ${totalWorkers ?? '[worker count]'}\nRecipient: ${nextWorkerName || 'Queen / final review'}\nQueen's record of this job (read only; snapshots, handoffs): ${jobDir || '[job record folder]'}`);
  parts.push(workspaceSection(shown));
  if (!resumed && Array.isArray(worker.skills) && worker.skills.length) {
    parts.push('## Assigned skills\n\nBefore starting the task, read the SKILL.md file of every skill assigned to you at the paths below. Then apply only the skills that are relevant to the work order, including supporting files they reference. Skill bodies are not reproduced here.\n\n' + worker.skills.map((skill) => {
      const s = typeof skill === 'string' ? { id: skill } : skill;
      return `- **${s.name || s.id}**: ${s.description || 'Assigned skill'}\n  Path: ${s.snapshotPath || `[snapshot skills/${s.id}/SKILL.md]`}`;
    }).join('\n'));
  }
  if (!resumed) parts.push(`## Original work order\n\n${workOrder || (preview ? '[unchanged original work order]' : '')}\n\nDurable original: ${workOrderPath || '[snapshot work-order.md]'}`);
  if (inputs.length) {
    parts.push('## Required input files\n\nUse the complete inline handoffs below without rereading their files. For an excerpt, read the complete referenced handoff before working, even if an earlier session contains related context. Supporting evidence paths may be read as needed.');
    for (const input of inputs) {
      const text = input.handoff || '';
      const large = text.length > HANDOFF_INLINE_LIMIT;
      parts.push(`### ${input.name || input.node_id || 'Worker'} — ${input.purpose || 'upstream context'}\n\nExecution: ${input.execution_id || '[resolved successful execution]'}\n${large ? 'Required file' : 'Handoff file'}: ${input.path || '[published handoff path]'}\n\n${large ? 'Handoff excerpt (first 2,000 characters; read the complete required file):\n\n' : (input.purpose === 'predecessor' ? '## Predecessor handoff\n\n' : 'Handoff:\n\n')}${text ? text.slice(0, HANDOFF_INLINE_LIMIT) : '[handoff content resolved at invocation]'}`);
    }
  }
  if (worker.ending_prompt?.trim()) parts.push(`## Ending instructions\n\n${worker.ending_prompt.trim()}`);
  if (worker.handoff_enabled !== false) parts.push(`## Handoff instructions\n\n${worker.handoff_prompt?.trim() || DEFAULT_HANDOFF}\n\nInclude this content in the completion command specified below. Keep it concise; use file paths for larger supporting evidence.`);
  if (loop) {
    parts.push(`## Repair loop\n\nPass ${loop.pass ?? '[pass]'} of ${loop.max_passes ?? 3} total passes.\nAcceptance criteria:\n${loop.criteria || '[user acceptance criteria]'}\n${loop.is_evaluator ? 'You are the evaluator for this pass. Evaluate the acceptance criteria and the supplied machine-check evidence. Report explicit repair findings when another pass is needed; report blocked when you cannot evaluate or continue. Deliver the execution-bound loop decision through the supplied Queen loop control contract. A generic handoff or completed worker result alone does not accept the job. These loop controls override any generic ending instruction to run queenctl handoff: use CLI queenctl handoff ONLY to repeat with repair findings; use CLI queenctl loop complete ONLY to accept with evaluation evidence. Do not issue both. On acceptance, the completion evidence is also delivered to the next worker; include any needed guidance in it.' : loop.pass > 1 ? 'Address the exact repair feedback supplied for this execution, then verify your changes against the acceptance criteria.' : 'Your work will be evaluated against these acceptance criteria. If it is sent back, you will receive the exact findings to address.'}${loop.is_evaluator ? `\nRepeat recipient: ${loop.target || '[loop target worker]'} (repair findings). Acceptance recipient: ${nextWorkerName || 'Queen / final review'} (continue the suffix or finish the job).` : ''}${loop.guidance ? `\n${loop.guidance}` : ''}`);
  }
  const evaluator = loop?.is_evaluator;
  const command = evaluator ? 'Use the loop commands above.' : nextWorkerName && worker.handoff_enabled !== false
    ? 'Send `queenctl handoff "<summary>"` (or `queenctl handoff -f <report-file>`). This also completes your execution and delivers the handoff.'
    : 'Send `queenctl complete "<summary>"` (or `queenctl complete -f <report-file>`).';
  parts.push(`## Result contract\n\n${command} If blocked, send \`queenctl complete --blocked "<reason>"\` instead. Include what you changed and verified, unresolved issues, and paths to supporting evidence in your output folder. Commands use your injected job, worker, and execution IDs. Wait for a successful receipt; rejected delivery is not completion. Submit one decision only. Completion is staged until your process exits successfully and native session checks pass. Your final chat message may be ordinary prose; do not repeat the decision in a JSON object. These completion instructions override generic final-response formatting instructions. No separate JSON result is required.\n`);
  return parts.filter(Boolean).join('\n\n');
}

// The before-run position supplies a mechanism, never a task or judging policy.
export function buildBeforeRunPrompt({ worker, workOrder = '', workOrderPath, jobId, executionId,
  jobDir, workspace = null, outputDir, projectRoot, workflowPath, serviceUrl }) {
  const parts = [worker.instructions || '',
    `## Execution context\n\nPosition: before-run (before the configured workflow starts).\nJob: ${jobId || '[job ID]'}\nExecution: ${executionId || '[execution ID]'}\nAgent: ${worker.name} (${worker.id})\nWorking directory: ${projectRoot || '[target directory]'}\nQueen's record of this job: ${jobDir || '[job record folder]'}\nShared workspace folder: ${workspace?.dir || '[shared workspace folder]'}${workspace?.reference ? `\nEarlier run's workspace (read only): ${workspace.reference.dir}` : ''}\nExecution output folder: ${outputDir || '[execution output folder]'}\nFrozen workflow configuration: ${workflowPath || '[snapshot/workflow.json]'}\nOriginal work order file: ${workOrderPath || '[snapshot/work-order.md]'}\nCLI connection: QUEEN_URL=${serviceUrl || '[service URL]'}; authentication is supplied through QUEEN_TOKEN.\nCLI scope is supplied through QUEEN_JOB_ID, QUEEN_NODE_ID, and QUEEN_EXECUTION_ID.`,
    `## Original work order\n\n${workOrder}`];
  if (worker.skills?.length) parts.push('## Assigned skills\n\n' + worker.skills.map(skill => {
    const s = typeof skill === 'string' ? { id: skill } : skill;
    return `- ${s.name || s.id}: ${s.description || ''}\n  Path: ${s.snapshotPath || `[snapshot skills/${s.id}/SKILL.md]`}`;
  }).join('\n'));
  if (worker.ending_prompt?.trim()) parts.push(`## Configured ending instructions\n\n${worker.ending_prompt.trim()}`);
  if (worker.handoff_prompt?.trim()) parts.push(`## Configured report instructions\n\n${worker.handoff_prompt.trim()}`);
  parts.push(`## Decision commands\n\nqueenctl before-run continue "<report>"\nqueenctl before-run continue -f <report-file>\nqueenctl before-run stop "<report>"\nqueenctl before-run stop -f <report-file>\n\nCONTINUE authorizes starting the configured workflow and delivers the report as its initial handoff. STOP prevents the workflow from starting and returns the report to Queen/the user. Both require nonempty text, at most 20,000 characters; -f reads it from a UTF-8 file relative to the working directory, or an absolute path.\n\nAll commands support --job <id>, --node <id>, --execution <id>, and --submission-id <id>. Scope defaults to the injected environment. A submission ID identifies an idempotent delivery: identical retries return the same receipt; conflicting decisions or content are rejected.\n\nA successful JSON receipt records a pending decision. Queen applies it only after this execution exits successfully and native execution checks pass. Missing decisions and failed executions cannot start the workflow. Ordinary assistant text and JSON responses cannot make or change the decision.`);
  return parts.filter(Boolean).join('\n\n');
}

async function writeOwned(file, text) {
  const staging = `${file}.tmp`;
  await writeFile(staging, text, { mode: 0o600 });
  await rename(staging, file);
}

export async function prepareExecutionContext(options) {
  const paths = executionPaths(options);
  await mkdir(path.dirname(paths.work_order), { recursive: true, mode: 0o700 });
  await mkdir(paths.execution, { recursive: true, mode: 0o700 });
  const { dir, output } = await ensureWorkspace(options.projectRoot, options.jobId, options.executionId);
  const { files, truncated } = await refreshWorkspaceIndex({ dataDir: options.dataDir, projectRoot: options.projectRoot, jobId: options.jobId,
    current: { executionId: options.executionId, workerName: options.worker.name } });
  const reference = options.reference
    ? await referenceWorkspace({ dataDir: options.dataDir, projectRoot: options.reference.projectRoot, jobId: options.reference.jobId }) : null;
  const workspace = { dir, output, files, truncated, reference };
  // Submission writes the canonical brief; exclusive creation also supports legacy jobs.
  try { await writeFile(paths.work_order, options.workOrder || '', { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const buildPrompt = options.placement === 'before-run' ? buildBeforeRunPrompt : buildWorkerPrompt;
  const prompt = buildPrompt({ ...options, workOrderPath: paths.work_order,
    workflowPath: path.join(paths.job_dir, 'snapshot', 'workflow.json'),
    jobDir: paths.job_dir, workspace, outputDir: paths.output,
    workerManifestPath: path.join(paths.job_dir, 'snapshot', 'workers', options.worker.id, 'manifest.json') });
  const inputs = options.inputs || [];
  await writeOwned(paths.prompt, prompt);
  await writeOwned(paths.context, JSON.stringify({ execution_id: options.executionId, node_id: options.worker.id,
    placement: options.placement || 'chain',
    inputs: inputs.map(({ handoff, ...reference }) => reference), loop: options.loop || null,
    resumed: Boolean(options.resumed), paths }, null, 2));
  return { prompt, paths, inputs, env: { QUEEN_JOB_DIR: paths.job_dir,
    QUEEN_WORKSPACE_DIR: workspace.dir,
    QUEEN_EXECUTION_ID: options.executionId, QUEEN_OUTPUT_DIR: paths.output } };
}

export async function publishExecutionOutputs({ dataDir, jobId, executionId, projectRoot, result, handoff }) {
  const paths = executionPaths({ dataDir, jobId, executionId, projectRoot });
  if (typeof result !== 'string' || !result.trim()) throw new Error('Cannot publish an empty worker result.');
  await mkdir(paths.execution, { recursive: true, mode: 0o700 });
  await writeOwned(paths.result, result);
  if (typeof handoff === 'string' && handoff.trim()) await writeOwned(paths.handoff, handoff);
  return paths;
}
