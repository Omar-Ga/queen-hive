#!/usr/bin/env node
import { readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { requestJson } from './http-client.js';
import { configCommand } from './cli-config.js';
import { personalityCommand } from './cli-personality.js';
import { setupCommand } from './cli-install.js';
import { serviceCommand } from './cli-service.js';
import { doctorCommand } from './cli-doctor.js';
import { defaultDataDir, findExecutable, isWindows } from './platform.js';

const baseUrl = (process.env.QUEEN_URL || `http://127.0.0.1:${process.env.QUEEN_PORT || 4174}`).replace(/\/$/, '');
const dataDir = path.resolve(process.env.QUEEN_DATA_DIR || defaultDataDir());
const [command, ...args] = process.argv.slice(2);

const TERMINAL_STATUSES = new Set(['succeeded', 'stopped', 'failed', 'canceled', 'interrupted']);

function usage() {
  process.stderr.write(
    'Usage:\n' +
    '  queenctl submit <work-order.md> [--submission-id <id>] [--checks <file.json>] [--workflow <name-or-id>] [--skip-before-run] [--from <job-id>]\n' +
    '  queenctl doctor\n' +
    '  queenctl service start | stop [--force] | status\n' +
    '  queenctl setup [--harness <ids|all|detected>] [--scope global|local] [--project <dir>] [--copy|--link] [--dir <skills-folder>]... [--yes] [--force]\n' +
    '  queenctl setup --detect | --uninstall\n' +
    '  queenctl personality [show [<id>] | list | use <id>]\n' +
    '  queenctl agents | agent show <agent>\n' +
    '  queenctl templates | template show <template> [--adapter <type>]\n' +
    '  queenctl workflows\n' +
    '  queenctl workflow show <workflow> [--brief]\n' +
    '  queenctl workflow create <workflow.json> [--name <name>]\n' +
    '  queenctl workflow create --from <template> [--name <name>] [--model [<worker>=]<adapter>:<model>[@<level>]]...\n' +
    '  queenctl workflow update <workflow> <update.json>\n' +
    '  queenctl workflow validate <workflow.json>\n' +
    '  queenctl workflow preview <workflow> <worker>\n' +
    '  queenctl workflow add <workflow> <agent> [--id <id>] [--name <name>] [--after <worker> | --first] [--model <adapter>:<model>[@<level>]] [--interval <n>]\n' +
    '  queenctl workflow remove <workflow> <worker>\n' +
    '  queenctl workflow move <workflow> <worker> (--after <worker> | --first)\n' +
    '  queenctl workflow set <workflow> <worker> [key=value]... [--agent <agent>] [--instructions-file <f>] [--handoff-file <f>] [--ending-file <f>]\n' +
    '  queenctl workflow loop <workflow> [--from <evaluator> --to <worker>] [--max-passes <n>] [--criteria <text> | --criteria-file <f>] [--checks <f>] | --remove\n' +
    '  queenctl workflow rename <workflow> <name> | default <workflow> | delete <workflow>\n' +
    '  queenctl workflow mode <workflow> chain|room|talkback|led|led-direct   (room: workers talk instead of handing off; talkback: a chain whose workers pass messages and can talk;\n' +
    '                                                       led: the Queen relays between workers; led-direct: led, and workers may also talk to each other)\n' +
    '  queenctl wait <job-id>                          (a Queen-led job also returns, exit 0, when its first worker has reported: status running, awaiting_queen)\n' +
    '  queenctl reply <job-id> <worker> "<message>"   (Queen-led job: write to a worker as a user would; it answers in its own session and the answer is printed)\n' +
    '  queenctl close <job-id> [--result "<text>" | -f <file>] [--blocked]   (Queen-led job: end it; the result defaults to the last report)\n' +
    '  queenctl room trust-codex                      (let Codex teammates get notes while they work)\n' +
    '  queenctl room tell <job-id> <teammate> "<message>"   (a note to a teammate in a running room, from queen)\n' +
    '  queenctl adapters\n' +
    '  queenctl models [--adapter <type>] [--refresh]\n' +
    '  queenctl skills | skills import <folder>\n' +
    '  queenctl jobs [--status <status>] [--limit <n>]\n' +
    '  queenctl jobs prune [--job <id> | --older-than <days>] [--all-projects] [--dry-run]\n' +
    '  queenctl wait <job-id> [--quiet]\n' +
    '  queenctl status <job-id> [--quiet]\n' +
    '  queenctl cancel <job-id> [--reason <text>]\n' +
    '  queenctl events <job-id> [--after <seq>] [--limit <n>]\n' +
    '  queenctl summary <job-id>\n' +
    '  queenctl acceptance <job-id>\n' +
    '  queenctl executions <job-id>\n' +
    '  queenctl execution <job-id> <execution-id>\n' +
    '  queenctl room <job-id>                      (show a team-room conversation)\n' +
    '  queenctl peers | ask <teammate> "<message>" | tell <teammate> "<message>" | read <teammate>   (inside a team-room job; -f <file> for ask/tell)\n' +
    '  queenctl handoff "<text>" [--job <id>] [--node <id>]\n' +
    '  queenctl complete "<summary>" [--blocked] [scope flags]\n' +
    '  queenctl complete -f <file> [--blocked] [scope flags]\n' +
    '  queenctl handoff -f <file> [--job <id>] [--node <id>] [--execution <id>] [--submission-id <id>]\n' +
    '  queenctl loop complete "<evidence>" [--job <id>] [--node <id>] [--execution <id>] [--submission-id <id>]\n' +
    '  queenctl loop complete -f <file> [scope flags]\n' +
    '  queenctl loop repair "<feedback>" | -f <file> [scope flags]\n' +
    '  queenctl before-run continue|stop <report> [scope flags]\n' +
    '  queenctl before-run continue|stop -f <file> [scope flags]\n' +
    '  queenctl workflow add <workflow> --before-run [--id <id>] [--name <name>] [--model <adapter>:<model>[@<level>]] --instructions-file <file>\n'
  );
  process.exit(2);
}

async function request(routePath, options = {}) {
  const token = process.env.QUEEN_TOKEN || (await readFile(path.join(dataDir, 'service.token'), 'utf8')).trim();
  return requestJson(`${baseUrl}${routePath}`, {
    ...options, headers: { ...options.headers, authorization: `Bearer ${token}` },
  });
}

async function resolveWorkflow(selector) {
  const data = await request('/v1/workflows');
  const workflow = (data.workflows || []).find((item) => item.id === selector)
    || (data.workflows || []).find((item) => item.name.toLowerCase() === selector.toLowerCase());
  if (!workflow) throw new Error(`Unknown workflow '${selector}'.`);
  return workflow;
}

async function readJsonFile(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { throw new Error(`Failed to read JSON file '${filename}': ${error.message}`); }
}

async function waitFor(jobId, { quiet = false } = {}) {
  let job;
  let previousStatus = null;
  let previousActivity = null;
  do {
    try { job = await request(`/v1/jobs/${encodeURIComponent(jobId)}`); }
    catch (error) {
      throw new Error(`Monitoring job ${jobId} stopped; last known status: ${job?.status || 'unknown'}. Work may still be running. Resume with queenctl wait ${jobId}. ${error.message}`);
    }
    if (job.status !== previousStatus || (job.activity && job.activity !== previousActivity)) {
      if (!quiet) process.stderr.write(`Job ${job.job_id}: ${job.status}${job.activity ? ` · ${job.activity}` : ''}\n`);
      previousStatus = job.status;
      previousActivity = job.activity;
    }
    if (!TERMINAL_STATUSES.has(job.status) && !job.awaiting_queen) await new Promise((resolve) => setTimeout(resolve, 700));
  } while (!TERMINAL_STATUSES.has(job.status) && !job.awaiting_queen);
  return job;
}

function printAcceptance(accepted, fallbackSubmissionId) {
  process.stdout.write(`${JSON.stringify({
    job_id: accepted.job_id,
    submission_id: accepted.submission_id ?? fallbackSubmissionId,
    status: accepted.status ?? 'queued',
    project_root: accepted.project_root,
    ...(typeof accepted.idempotent_replay === 'boolean' ? { idempotent_replay: accepted.idempotent_replay } : {}),
    ...(accepted.workflow_id ? { workflow_id: accepted.workflow_id } : {}),
    ...(accepted.workflow_name ? { workflow_name: accepted.workflow_name } : {}),
    ...(accepted.workspace_path ? { workspace_path: accepted.workspace_path } : {}),
    ...(accepted.from_job_id ? { from_job_id: accepted.from_job_id } : {}),
  })}\n`);
}

function compactPaths(paths, status) {
  if (!paths || typeof paths !== 'object') return undefined;
  const out = {
    ...(paths.result ? { result: paths.result } : {}),
    ...(paths.output ? { output: paths.output } : {}),
    ...(status === 'failed' && paths.stderr ? { stderr: paths.stderr } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

function compactExecution(ex) {
  if (!ex || typeof ex !== 'object') return ex;
  const paths = compactPaths(ex.paths, ex.status);
  return {
    execution_id: ex.execution_id,
    ...(ex.sequence !== undefined ? { sequence: ex.sequence } : {}),
    ...(ex.node_id ? { node_id: ex.node_id } : {}),
    ...(ex.placement ? { placement: ex.placement } : {}),
    ...(ex.pass !== undefined ? { pass: ex.pass } : {}),
    ...(ex.attempt !== undefined && ex.attempt > 1 ? { attempt: ex.attempt } : {}),
    ...(ex.retries ? { retries: ex.retries } : {}),
    ...(ex.status ? { status: ex.status } : {}),
    ...(ex.decision ? { decision: ex.decision } : {}),
    ...(typeof ex.duration_ms === 'number' ? { duration_ms: ex.duration_ms } : {}),
    ...(ex.error ? { error: String(ex.error).slice(0, 600) } : {}),
    ...(ex.error_category ? { error_category: ex.error_category } : {}),
    ...(paths ? { paths } : {}),
  };
}

function compactBeforeRun(before, jobStatus, brief) {
  if (!before || typeof before !== 'object') return undefined;
  if (before.skipped_at_submission) {
    return { status: 'skipped', skipped_at_submission: true };
  }
  if (jobStatus === 'stopped' || before.status === 'failed' || before.decision === 'stop') {
    return {
      status: before.status,
      ...(before.decision ? { decision: before.decision } : {}),
      ...(before.error ? { error: brief(before.error) } : {}),
      ...(before.paths?.result ? { result_path: before.paths.result } : {}),
    };
  }
  return undefined;
}

function printFinal(job, { compact = false } = {}) {
  if (compact) {
    const last = job.executions?.at(-1);
    const brief = (value) => typeof value === 'string' ? value.slice(0, 600) : value;
    const beforeRun = compactBeforeRun(job.before_run, job.status, brief);
    const finalPaths = last?.paths ? compactPaths(last.paths, last.status) : undefined;
    process.stdout.write(`${JSON.stringify({
      job_id: job.job_id,
      status: job.status,
      ...(job.result != null ? { result: brief(job.result) } : {}),
      ...(typeof job.result === 'string' && job.result.length > 600 ? { result_truncated: true } : {}),
      ...(job.error != null ? { error: brief(job.error) } : {}),
      ...(typeof job.error === 'string' && job.error.length > 600 ? { error_truncated: true } : {}),
      ...(job.project_root ? { project_root: job.project_root } : {}),
      ...(job.job_dir ? { job_dir: job.job_dir } : {}),
      ...(job.workspace_path ? { workspace_path: job.workspace_path } : {}),
      ...(job.acceptance_status && job.acceptance_status !== 'not_configured' ? { acceptance_status: job.acceptance_status } : {}),
      ...(job.loop ? { loop: { status: job.loop.status, pass: job.loop.pass, max_passes: job.loop.max_passes } } : {}),
      ...(beforeRun ? { before_run: beforeRun } : {}),
      ...(job.after_run_warnings?.length ? { after_run_warning_count: job.after_run_warnings.length } : {}),
      ...(last ? {
        final_execution: {
          execution_id: last.execution_id,
          node_id: last.node_id,
          status: last.status,
          ...(finalPaths ? { paths: finalPaths } : {}),
        },
      } : {}),
    })}\n`);
    process.exitCode = job.status === 'succeeded' ? 0 : 1;
    return;
  }
  process.stdout.write(`${JSON.stringify({
    job_id: job.job_id,
    submission_id: job.submission_id,
    status: job.status,
    work_order: job.work_order,
    ...(job.handoff ? { handoff: job.handoff } : {}),
    ...(job.before_run ? { before_run: job.before_run } : {}),
    ...(Array.isArray(job.node_runs) ? { node_runs: job.node_runs } : {}),
    ...(Array.isArray(job.after_run_runs) ? { after_run_runs: job.after_run_runs } : {}),
    ...(Array.isArray(job.after_run_warnings) && job.after_run_warnings.length > 0 ? { after_run_warnings: job.after_run_warnings } : {}),
    result: job.result,
    error: job.error,
    ...(job.acceptance_status ? { acceptance_status: job.acceptance_status } : {}),
    ...(Array.isArray(job.acceptance_results) ? { acceptance_results: job.acceptance_results } : {}),
    workflow_version: job.workflow_version,
    ...(job.job_dir ? { job_dir: job.job_dir } : {}),
    workspace_path: job.workspace_path,
    loop: job.loop,
    active_execution_id: job.active_execution_id,
    ...(Array.isArray(job.executions) ? { executions: job.executions.map(compactExecution) } : {}),
  })}\n`);
  // A job still queued or running is not a failure.
  process.exitCode = job.status === 'succeeded' || !TERMINAL_STATUSES.has(job.status) ? 0 : 1;
}

try {
  if (command === 'submit') {
    const filename = args[0];
    if (!filename || filename.startsWith('-')) usage();
    let submissionId = randomUUID();
    let checksFile = null;
    let workflowSelector = null;
    let skipBeforeRun = false;
    let fromJob = null;
    const seenFlags = new Set();
    for (let i = 1; i < args.length; i++) {
      const flag = args[i];
      if (flag === '--submission-id' || flag === '--checks' || flag === '--workflow' || flag === '--from') {
        const value = args[i + 1];
        if (value === undefined || value === '' || ['--submission-id', '--checks', '--workflow', '--from'].includes(value)) usage();
        if (seenFlags.has(flag)) usage();
        seenFlags.add(flag);
        i++;
        if (flag === '--submission-id') submissionId = value;
        else if (flag === '--checks') checksFile = value;
        else if (flag === '--workflow') workflowSelector = value;
        else if (flag === '--from') fromJob = value;
      } else if (flag === '--skip-before-run' && !seenFlags.has(flag)) {
        seenFlags.add(flag);
        skipBeforeRun = true;
      } else {
        usage();
      }
    }
    const workOrder = await readFile(filename, 'utf8');
    const projectRoot = await realpath(process.cwd());
    let acceptanceChecks;
    if (checksFile) {
      try {
        const checksContent = await readFile(checksFile, 'utf8');
        acceptanceChecks = JSON.parse(checksContent);
        if (!Array.isArray(acceptanceChecks)) throw new Error('Checks JSON must be an array.');
      } catch (err) {
        throw new Error(`Failed to read checks file: ${err.message}`);
      }
    }
    process.stderr.write(`Submission ID ${submissionId}\n`);
    const body = { work_order: workOrder, submission_id: submissionId, project_root: projectRoot };
    if (checksFile) body.acceptance_checks = acceptanceChecks;
    if (workflowSelector) body.workflow = workflowSelector;
    if (skipBeforeRun) body.skip_before_run = true;
    if (fromJob) body.from_job_id = fromJob;
    const accepted = await request('/v1/gui/jobs', {
      method: 'POST',
      idempotent: true,
      validateBody: (receipt) => typeof receipt?.job_id === 'string' && receipt.job_id.length > 0
        && receipt.submission_id === submissionId && receipt.project_root === projectRoot
        && ['queued', 'running', ...TERMINAL_STATUSES].includes(receipt.status),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    process.stderr.write(`Accepted job ${accepted.job_id}\n`);
    process.stderr.write(`Follow with: queenctl wait ${accepted.job_id}\n`);
    printAcceptance(accepted, submissionId);
  } else if (['workflow', 'workflows', 'agents', 'agent', 'templates', 'template', 'jobs', 'skills'].includes(command)) {
    if (await configCommand(command, args, { request, resolveWorkflow, readJsonFile }) === false) usage();
  } else if (command === 'doctor') {
    if (await doctorCommand(args, { baseUrl, dataDir, request }) === false) usage();
  } else if (command === 'service') {
    if (await serviceCommand(args, { baseUrl, dataDir, request }) === false) usage();
  } else if (command === 'setup') {
    if (await setupCommand(args, { dataDir }) === false) usage();
  } else if (command === 'personality') {
    if (await personalityCommand(args, { dataDir }) === false) usage();
  } else if (command === 'adapters' || command === 'models') {
    let adapter = null;
    let refresh = false;
    for (let i = 0; i < args.length; i += 1) {
      if (command === 'models' && args[i] === '--adapter' && args[i + 1] && !args[i + 1].startsWith('-') && !adapter) adapter = args[++i];
      else if (command === 'models' && args[i] === '--refresh' && !refresh) refresh = true;
      else usage();
    }
    const query = new URLSearchParams();
    if (adapter) query.set('type', adapter);
    if (refresh) query.set('refresh', '1');
    const data = await request(`/v1/${command}${query.size ? `?${query}` : ''}`);
    if (command === 'models' && data && typeof data === 'object') {
      const compactModel = (m) => {
        if (!m || typeof m !== 'object' || !m.id) return m;
        const levels = m.efforts?.length ? m.efforts : m.variants?.length ? m.variants : null;
        return levels ? `${m.id}@(${levels.join('|')})` : m.id;
      };
      const out = {};
      for (const [k, v] of Object.entries(data)) {
        if (k === 'cached_at') continue;
        if (k === 'errors' && v && typeof v === 'object' && Object.keys(v).length === 0) continue;
        out[k] = Array.isArray(v) ? v.map(compactModel) : v;
      }
      process.stdout.write(`${JSON.stringify(out)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(data)}\n`);
    }
  } else if (command === 'wait') {
    const quiet = args.includes('--quiet');
    const positional = args.filter((arg) => arg !== '--quiet');
    const jobId = positional[0];
    if (!jobId || jobId.startsWith('-') || positional.length !== 1 || args.length !== (quiet ? 2 : 1)) usage();
    const waited = await waitFor(jobId, { quiet });
    if (!TERMINAL_STATUSES.has(waited.status) && waited.awaiting_queen) {
      // A Queen-led job paused for her: print the report and return; she answers with reply or close.
      process.stdout.write(`${JSON.stringify({ job_id: waited.job_id, status: waited.status, awaiting_queen: waited.awaiting_queen, usage: waited.usage })}\n`);
    } else printFinal(waited, { compact: quiet });
  } else if (command === 'status') {
    const quiet = args.includes('--quiet');
    const positional = args.filter((arg) => arg !== '--quiet');
    const jobId = positional[0];
    if (!jobId || jobId.startsWith('-') || positional.length !== 1 || args.length !== (quiet ? 2 : 1)) usage();
    const job = await request(`/v1/jobs/${encodeURIComponent(jobId)}`);
    printFinal(job, { compact: quiet });
  } else if (command === 'cancel') {
    const jobId = args[0];
    if (!jobId || args[0].startsWith('-')) usage();
    let reason = '';
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--reason' && args[i + 1] !== undefined) reason = args[++i];
      else usage();
    }
    if (reason.length > 5000) {
      process.stderr.write('Cancel reason is too long.\n');
      process.exitCode = 1;
    } else {
      const outcome = await request(`/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      const job = outcome.job || outcome;
      process.stderr.write(`Job ${jobId}: ${job.status || 'canceled'}\n`);
      process.stdout.write(`${JSON.stringify(job)}\n`);
      process.exitCode = job.status === 'succeeded' ? 0 : 1;
    }
  } else if (command === 'events') {
    const jobId = args[0];
    if (!jobId || args[0].startsWith('-')) usage();
    let after = 0;
    let limit = 200;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--after' && args[i + 1] !== undefined) after = Number(args[++i]);
      else if (args[i] === '--limit' && args[i + 1] !== undefined) limit = Number(args[++i]);
      else usage();
    }
    if (!Number.isFinite(after) || after < 0) usage();
    if (!Number.isFinite(limit) || limit < 1) usage();
    const events = await request(`/v1/jobs/${encodeURIComponent(jobId)}/events?after_seq=${Math.floor(after)}&limit=${Math.floor(limit)}`);
    process.stdout.write(`${JSON.stringify(events)}\n`);
  } else if (command === 'summary') {
    const jobId = args[0];
    if (!jobId || args.length !== 1) usage();
    const summary = await request(`/v1/jobs/${encodeURIComponent(jobId)}/summary`);
    const { executions, after_run_runs, job_dir, queue_position, wait_reason, ...rest } = summary;
    if (rest.before_run && typeof rest.before_run === 'object') {
      rest.before_run = compactExecution(rest.before_run);
    }
    if (Array.isArray(rest.after_run_nodes) && rest.after_run_nodes.length === 0) delete rest.after_run_nodes;
    if (Array.isArray(rest.after_run_warnings) && rest.after_run_warnings.length === 0) delete rest.after_run_warnings;
    process.stdout.write(`${JSON.stringify(rest)}\n`);
    process.exitCode = summary.status === 'succeeded' ? 0 : 1;
  } else if (command === 'acceptance') {
    const jobId = args[0];
    if (!jobId || args.length !== 1) usage();
    const job = await request(`/v1/jobs/${encodeURIComponent(jobId)}`);
    const output = {
      job_id: job.job_id,
      status: job.status,
      acceptance_status: job.acceptance_status || 'not_configured',
      acceptance_results: job.acceptance_results || [],
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } else if (command === 'executions' || command === 'execution') {
    const [jobId, executionId] = args;
    if (!jobId || args.length !== (command === 'execution' ? 2 : 1) || (command === 'execution' && !executionId)) usage();
    const route = `/v1/jobs/${encodeURIComponent(jobId)}/executions${executionId ? `/${encodeURIComponent(executionId)}` : ''}`;
    const data = await request(route);
    if (command === 'executions' && Array.isArray(data?.executions)) {
      process.stdout.write(`${JSON.stringify({ ...data, executions: data.executions.map(compactExecution) })}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(data)}\n`);
    }
  } else if (command === 'handoff' || command === 'complete' || (command === 'loop' && ['complete', 'repair'].includes(args[0])) || command === 'before-run') {
    const beforeRun = command === 'before-run';
    if (beforeRun && !['continue', 'stop'].includes(args[0])) usage();
    const complete = command === 'loop' && args[0] === 'complete';
    // `loop repair` is the evaluator's explicit "send it back": a handoff from the evaluator.
    const repair = command === 'loop' && args[0] === 'repair';
    const finish = command === 'complete';
    let blocked = false;
    const controlArgs = complete || repair || beforeRun ? args.slice(1) : args;
    let text = '';
    let jobId = process.env.QUEEN_JOB_ID;
    let nodeId = process.env.QUEEN_NODE_ID;
    let filePath = null;
    let executionId = process.env.QUEEN_EXECUTION_ID;
    let submissionId = randomUUID();
    const seenFlags = new Set();

    for (let i = 0; i < controlArgs.length; i++) {
      const arg = controlArgs[i];
      if (arg === '--blocked' && finish && !blocked) { blocked = true; continue; }
      if (['--job', '--node', '--execution', '--submission-id', '-f', '--file'].includes(arg)) {
        const flag = arg === '-f' ? '--file' : arg;
        const value = controlArgs[++i];
        if (!value || value.startsWith('-') || seenFlags.has(flag)) usage();
        seenFlags.add(flag);
        if (arg === '--job') jobId = value;
        else if (arg === '--node') nodeId = value;
        else if (arg === '--execution') executionId = value;
        else if (arg === '--submission-id') submissionId = value;
        else filePath = value;
      } else if (!arg.startsWith('-')) {
        if (!text) text = arg;
        else text += ' ' + arg;
      } else {
        usage();
      }
    }

    if (filePath) {
      try {
        text = await readFile(path.resolve(process.cwd(), filePath), 'utf8');
      } catch (err) {
        throw new Error(`Failed to read ${complete ? 'evidence' : finish ? 'summary' : 'handoff'} file: ${err.message}`);
      }
    }

    if (!jobId) {
      throw new Error('Missing job ID. Must set QUEEN_JOB_ID environment variable or specify --job <id>.');
    }
    if (!nodeId) {
      throw new Error('Missing node ID. Must set QUEEN_NODE_ID environment variable or specify --node <id>.');
    }
    if (!text || !text.trim()) {
      throw new Error(`${complete ? 'Completion evidence' : finish ? 'Completion summary' : 'Handoff text'} cannot be empty.`);
    }
    if (text.length > 20_000) {
      throw new Error('Control text exceeds the 20,000 character limit.');
    }
    if ((complete || repair || finish || beforeRun) && !executionId) throw new Error('Completion requires QUEEN_EXECUTION_ID or --execution <id>.');

    const body = { submission_id: submissionId, ...(executionId ? { execution_id: executionId } : {}),
      [beforeRun ? 'report' : complete ? 'evidence' : finish ? 'result' : 'handoff']: text.trim(),
      ...(beforeRun ? { decision: args[0] } : {}),
      ...(finish ? { status: blocked ? 'blocked' : 'completed' } : {}) };
    process.stderr.write(`Control submission ID ${submissionId}\n`);
    const receipt = await request(`/v1/jobs/${encodeURIComponent(jobId)}/nodes/${encodeURIComponent(nodeId)}/${beforeRun ? 'before-run-decision' : complete ? 'loop-complete' : finish ? 'complete' : 'handoff'}`, {
      method: 'POST',
      idempotent: Boolean(executionId),
      validateBody: (receipt) => receipt?.ok === true && receipt.job_id === jobId && receipt.node_id === nodeId
        && receipt.submission_id === submissionId
        && (executionId ? receipt.execution_id === executionId : typeof receipt.execution_id === 'string'),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    process.stdout.write(`${JSON.stringify({ ok: true, ...(receipt.execution_id ? { execution_id: receipt.execution_id } : {}) })}\n`);
  } else if (command === 'room' && args[0] === 'trust-codex') {
    // Codex runs Queen's live-delivery hook only once its exact content is trusted.
    const { trustCodexRoomHook } = await import('./codex-hook-trust.js');
    const codexPath = process.env.QUEEN_CODEX_PATH || await findExecutable('codex');
    if (!codexPath) throw new Error('Codex CLI not found (set QUEEN_CODEX_PATH or put codex on PATH).');
    const result = await trustCodexRoomHook({ codexPath, queenctlPath: path.join(dataDir, 'bin', isWindows ? 'queenctl.cmd' : 'queenctl') });
    process.stdout.write(result.changed
      ? `Trusted Queen's team-room hook for Codex in ${result.file} (${result.hash}).\n`
      : 'Codex already trusts Queen\'s team-room hook.\n');
  } else if (command === 'room' && args[0] === 'tell') {
    // The user or the Queen leaves a note for a teammate in a running room.
    const [, jobId, peer, ...rest] = args;
    if (!jobId || !peer || !rest.join(' ').trim()) throw new Error('Usage: queenctl room tell <job-id> <teammate> "<message>"');
    const data = await request(`/v1/jobs/${encodeURIComponent(jobId)}/room/tell`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: peer, text: rest.join(' ').trim() }) });
    process.stdout.write(`${data.message}\n`);
  } else if (command === 'room' && args[0] === 'inbox') {
    // Live-delivery hook, run by the worker CLI between steps. It must never break the
    // worker's step: any failure prints the CLI's "nothing to add" output and exits 0.
    const hookIndex = args.indexOf('--hook');
    const hook = hookIndex >= 0 ? args[hookIndex + 1] : null;
    const empty = hook === 'agy' ? '{}' : '';
    try {
      const jobId = process.env.QUEEN_JOB_ID; const nodeId = process.env.QUEEN_NODE_ID;
      if (!jobId || !nodeId || !process.env.QUEEN_ROOM) { process.stdout.write(empty); }
      else {
        const data = await request(`/v1/jobs/${encodeURIComponent(jobId)}/room/inbox`, { method: 'POST', timeoutMs: 5_000,
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ node_id: nodeId, hook }) });
        process.stdout.write(hook ? (data.hook_output || empty) : (data.notes || ''));
      }
    } catch { process.stdout.write(empty); }
  } else if (command === 'reply' || command === 'close') {
    const [jobId, ...rest] = args;
    if (!jobId || jobId.startsWith('-')) usage();
    const flag = (names) => rest.findIndex((a) => names.includes(a));
    if (command === 'reply') {
      const worker = rest[0];
      let text = rest.slice(1).join(' ');
      const f = rest.findIndex((a) => a === '-f' || a === '--file');
      if (f >= 0) text = await readFile(path.resolve(process.cwd(), rest[f + 1] || ''), 'utf8');
      if (!worker || !text.trim()) throw new Error('Usage: queenctl reply <job-id> <worker> "<message>" (or -f <file>)');
      const roomPath = `/v1/jobs/${encodeURIComponent(jobId)}/room`;
      const started = await request(`${roomPath}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: worker, text: text.trim() }) });
      process.stderr.write(`Sent to ${worker}; waiting for its reply...\n`);
      for (;;) {
        const state = await request(`${roomPath}/ask/${encodeURIComponent(started.ask_id)}?wait=25`, { timeoutMs: 40_000 });
        if (state.state === 'answered') { process.stdout.write(`${state.answer}\n`); break; }
        if (state.state === 'failed') throw new Error(state.error || `${worker} could not reply.`);
      }
    } else {
      const blocked = flag(['--blocked']) >= 0;
      const f = rest.findIndex((a) => a === '-f' || a === '--file');
      const r = rest.findIndex((a) => a === '--result');
      let result;
      if (f >= 0) result = await readFile(path.resolve(process.cwd(), rest[f + 1] || ''), 'utf8');
      else if (r >= 0) result = rest[r + 1];
      const data = await request(`/v1/jobs/${encodeURIComponent(jobId)}/led/close`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...(result !== undefined ? { result } : {}), blocked }) });
      process.stdout.write(`${JSON.stringify(data)}\n`);
    }
  } else if (command === 'ask' || command === 'tell' || command === 'read' || command === 'peers' || command === 'room') {
    const jobId = command === 'room' ? args[0] : process.env.QUEEN_JOB_ID;
    if (!jobId) throw new Error(command === 'room' ? 'Usage: queenctl room <job-id>' : `queenctl ${command} works inside a team-room job (QUEEN_JOB_ID is not set).`);
    const roomPath = `/v1/jobs/${encodeURIComponent(jobId)}/room`;
    if (command === 'room' || command === 'peers') {
      const data = await request(roomPath);
      if (command === 'peers') {
        for (const w of data.team || []) if (w.id !== process.env.QUEEN_NODE_ID) process.stdout.write(`${w.id}\t${w.name}${w.summary ? `\t${w.summary}` : ''}\n`);
      } else {
        for (const m of data.messages || []) process.stdout.write(`${m.at.slice(11, 19)}  ${m.from_id}${m.to_id ? ` -> ${m.to_id}` : ''} [${m.kind}]\n${m.text.replace(/^/gm, '    ')}\n`);
        if (data.spend) process.stdout.write(`\nTokens spent (uncached input + output) by teammates answering ${data.spend.starter || 'the starter'}: ${data.spend.work}${data.spend.budget ? ` of ${data.spend.budget}` : ''} — ${Object.entries(data.spend.by_worker).map(([id, w]) => `${id} ${w.work}`).join(', ') || 'none yet'}\n`);
      }
    } else if (command === 'read') {
      if (!args[0]) throw new Error('Usage: queenctl read <teammate>');
      const data = await request(`${roomPath}/read?peer=${encodeURIComponent(args[0])}`);
      process.stdout.write(`${data.message || `(${args[0]} has not said anything yet)`}\n`);
    } else {
      const [peer, ...rest] = args;
      let text = rest.join(' ');
      const fileIndex = rest.findIndex((a) => a === '-f' || a === '--file');
      if (fileIndex >= 0) {
        if (!rest[fileIndex + 1]) throw new Error(`Usage: queenctl ${command} <teammate> -f <file>`);
        text = await readFile(path.resolve(process.cwd(), rest[fileIndex + 1]), 'utf8');
      }
      if (!peer || !text.trim()) throw new Error(`Usage: queenctl ${command} <teammate> "<message>" (or -f <file>)`);
      const from = process.env.QUEEN_NODE_ID;
      const body = JSON.stringify({ from, to: peer, text: text.trim(), execution_id: process.env.QUEEN_EXECUTION_ID });
      if (command === 'tell') {
        const data = await request(`${roomPath}/tell`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        process.stdout.write(`${data.message}\n`);
      } else {
        // Start (or join) the ask, then long-poll: an answer can take minutes, and
        // rerunning the same ask joins the pending one instead of asking twice.
        const started = await request(`${roomPath}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        process.stderr.write(`Asked ${peer}${started.joined ? ' (joined your pending ask)' : started.cached ? ' (answered a moment ago; cached)' : ''}; waiting for the answer...\n`);
        for (;;) {
          const state = await request(`${roomPath}/ask/${encodeURIComponent(started.ask_id)}?wait=25`, { timeoutMs: 40_000 });
          if (state.state === 'answered') { process.stdout.write(`${state.answer}\n`); break; }
          if (state.state === 'failed') throw new Error(state.error || `${peer} could not answer.`);
        }
      }
    }
  } else {
    usage();
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
