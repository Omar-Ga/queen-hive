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
    '  queenctl submit <work-order.md> [--submission-id <id>]   (from the target directory: opens a job the Queen leads)\n' +
    '  queenctl spawn <job-id> <worker-id> (--from <saved-worker> | --model <adapter>:<model>[@<level>]) [--instructions-file <f>] [--skills <id>,<id> | +<id>,+<id>] [--name <name>] [--peers all|<id>,<id>] [--paths <glob>,<glob>] ["<message>" | -f <file>]\n' +
    '                                                  (add a worker; with a message it starts working at once and its report arrives through wait; --peers lets it talk to those workers, also ones spawned later, default none; --paths: files it may change, checked after each turn; every spawned worker is kept in queenctl workers)\n' +
    '  queenctl send <job-id> <worker> "<message>" [--no-wait]   (wake a worker with a message in its own session; prints its report, or returns at once with --no-wait; answers its pending question if it asked one)\n' +
    '  queenctl wait <job-id> [--quiet | --brief]      (returns with unread worker reports, questions and errors, when no worker is working, or when the job ended; --brief: one readable line per item)\n' +
    '  queenctl report <job-id> <worker>               (that worker\'s latest report again, e.g. after a send whose output you lost)\n' +
    '  queenctl keep <job-id> [--for <N>m|<N>h]        (keep an idle job open for a planned pause; default 2h, at most 48h)\n' +
    '  queenctl forward <job-id> <from-worker> <to-worker> [--note "<text>" | -f <file>] [--no-wait]   (send a worker\'s latest report, word for word, to another worker)\n' +
    '  queenctl close <job-id> [--result "<text>" | -f <file>] [--blocked]   (end the job; the result defaults to the last report; prints tokens per worker)\n' +
    '  queenctl resume                                 (open Queen jobs: workers, their state, unread reports and questions; for picking up after losing context)\n' +
    '  queenctl diff <job-id> [<worker>] [--stat] [--turn <n>]   (what each of a worker\'s turns changed in the target; git targets)\n' +
    '  queenctl verify <job-id> [set "<command>" ["<command>"...] | clear | run]   (commands the service runs in the target after every report, attaching the outcome)\n' +
    '  queenctl room <job-id>                          (the conversation and tokens per worker)\n' +
    '  queenctl room tell <job-id> <worker> "<message>"   (a note to a worker, from queen, that does not wake it)\n' +
    '  queenctl room trust-codex                      (let Codex workers get notes while they work)\n' +
    '  queenctl workers [--archived] | workers show <id> | workers save <job-id> <worker> --as <id> --description "<text>" [--name <name>] [--replace] | workers archive <id> | workers restore <id>\n' +
    '  queenctl skills | skills import <folder>\n' +
    '  queenctl agents | agent show <agent>           (shipped worker roles; listed only when the user turned shipped templates on)\n' +
    '  queenctl settings shipped-templates [on|off]     (the user\'s switch; off by default)\n' +
    '  queenctl status <job-id> [--quiet]\n' +
    '  queenctl cancel <job-id> [--reason <text>]\n' +
    '  queenctl jobs [--status <status>] [--limit <n>]\n' +
    '  queenctl jobs prune [--job <id> | --older-than <days>] [--all-projects] [--dry-run]\n' +
    '  queenctl events <job-id> [--after <seq>] [--limit <n>]\n' +
    '  queenctl summary <job-id>\n' +
    '  queenctl executions <job-id> | execution <job-id> <execution-id>\n' +
    '  queenctl adapters | models [--adapter <type>] [--refresh]\n' +
    '  queenctl doctor\n' +
    '  queenctl service start | stop [--force] | status\n' +
    '  queenctl setup [--harness <ids|all|detected>] [--scope global|local] [--project <dir>] [--copy|--link] [--dir <skills-folder>]... [--yes] [--force]\n' +
    '  queenctl setup --detect | --uninstall\n' +
    '  queenctl personality [show [<id>] | list | use <id>]\n' +
    'Inside a job (workers):\n' +
    '  queenctl ask queen "<question>" | peers | ask <teammate> "<message>" | tell <teammate> "<message>" | read <teammate>   (-f <file> for ask/tell)\n' +
    '  queenctl complete --blocked "<reason>" | -f <file>   (the work cannot be done: ends the job as failed)\n'
  );
  process.exit(2);
}

async function request(routePath, options = {}) {
  const token = process.env.QUEEN_TOKEN || (await readFile(path.join(dataDir, 'service.token'), 'utf8')).trim();
  return requestJson(`${baseUrl}${routePath}`, {
    ...options, headers: { ...options.headers, authorization: `Bearer ${token}` },
  });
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
    if (job.queen_room && job.status === 'running') {
      // A Queen-led job stays open: return what is waiting for the Queen instead.
      let inbox;
      try { inbox = await request(`/v1/jobs/${encodeURIComponent(jobId)}/room/queen?wait=25`, { timeoutMs: 40_000 }); }
      catch (error) { throw new Error(`Monitoring job ${jobId} stopped; last known status: ${job.status}. Work may still be running. Resume with queenctl wait ${jobId}. ${error.message}`); }
      if (inbox.reports.length || inbox.questions.length || inbox.errors.length || inbox.idle) return { ...job, queen_inbox: inbox };
    } else if (!TERMINAL_STATUSES.has(job.status)) await new Promise((resolve) => setTimeout(resolve, 700));
  } while (!TERMINAL_STATUSES.has(job.status));
  return job;
}

// What the service attached to a report (files changed, allowed-path breaches,
// verification), printed after the worker's own words.
function verifyLine(v) {
  if (!v) return null;
  if (v.skipped) return `Verification skipped: ${v.skipped}.`;
  if (v.error) return `Verification: ${v.error}`;
  const each = (v.commands || []).map((r) => `${r.command} -> ${r.timed_out ? 'timed out' : r.exit}${r.summary ? ` (${r.summary})` : ''}`).join('; ');
  return `Verification ${v.passed ? 'passed' : `FAILED at \`${v.failed}\``}: ${each}${v.log ? `; log ${v.log}` : ''}`;
}
function serviceNotes(meta) {
  if (!meta) return '';
  const lines = [];
  const c = meta.changes;
  if (meta.retried_after) lines.push(`Started again once after: ${meta.retried_after}`);
  if (meta.error) lines.push(`Error kind: ${meta.error.category}${meta.error.resets_at ? `; quota resets ${meta.error.resets_at}; job kept open until ${meta.error.kept_until}` : ''}`);
  if (c?.unavailable) lines.push(`Changes: not recorded (${c.unavailable}).`);
  else if (c) lines.push(c.files ? `Changes: ${c.files} file(s): ${c.paths.join(', ')}${c.files > c.paths.length ? ', ...' : ''} (${c.diff})${c.overlapped ? `; ${c.overlapped.join(', ')} worked at the same time` : ''}.` : 'Changes: no files changed.');
  if (c?.outside_paths) lines.push(`OUTSIDE ALLOWED PATHS (${c.allowed_paths.join(', ')}): ${c.outside_paths.join(', ')}`);
  const v = meta.verify;
  if (v) {
    lines.push(verifyLine(v));
    if (v.changed_files) lines.push(`VERIFICATION CHANGED FILES (${v.changed_count}): ${v.changed_files.join(', ')}`);
    if (v.tail) lines.push(v.tail.replace(/^/gm, '    '));
  }
  return lines.length ? `\n[Queen service]\n${lines.join('\n')}\n` : '';
}
// `wait --brief`: what is waiting for the Queen, one line per item, then the end of each report.
function briefInbox(job, inbox) {
  const out = [`job ${job.job_id} ${job.status}${inbox.working?.length ? ` · working: ${inbox.working.join(', ')}` : ''}${inbox.verifying ? ' · verifying' : ''}${inbox.idle ? ' · idle (nobody working)' : ''}`];
  const facts = (item) => {
    const bits = [];
    const c = item.changes;
    if (c && !c.unavailable) bits.push(c.files ? `${c.files} file(s): ${c.paths.slice(0, 5).join(', ')}${c.files > 5 ? ', ...' : ''}` : 'no files changed');
    if (c?.outside_paths) bits.push(`OUTSIDE ALLOWED PATHS: ${c.outside_paths.join(', ')}`);
    if (c?.overlapped) bits.push(`overlapped with ${c.overlapped.join(', ')}`);
    const v = item.verify;
    if (v?.skipped) bits.push('verify skipped (no changes)');
    else if (v?.error) bits.push(`verify ERROR: ${v.error}`);
    else if (v) bits.push(`verify ${v.passed ? 'PASS' : 'FAIL'}: ${(v.commands || []).map((r) => `${r.command.split(' ').slice(0, 3).join(' ')}=${r.exit}${r.summary ? ` (${r.summary})` : ''}`).join(', ')}`);
    if (v?.changed_files) bits.push(`VERIFY CHANGED: ${v.changed_files.slice(0, 5).join(', ')}`);
    if (item.retried_after) bits.push('started again once');
    return bits.length ? ` · ${bits.join(' · ')}` : '';
  };
  const tail = (text, n = 12) => text.trimEnd().split('\n').slice(-n).map((l) => `    ${l}`).join('\n');
  for (const r of inbox.reports || []) out.push(`REPORT ${r.worker}${facts(r)}\n${tail(r.text)}`);
  for (const q of inbox.questions || []) out.push(`QUESTION ${q.worker}: ${q.text}`);
  for (const e of inbox.errors || []) out.push(`ERROR ${e.worker}${e.error ? ` [${e.error.category}${e.error.resets_at ? `, resets ${e.error.resets_at}` : ''}]` : ''}${facts(e)}: ${e.text.slice(0, 600)}`);
  return `${out.join('\n')}\n`;
}

function printAcceptance(accepted, fallbackSubmissionId) {
  process.stdout.write(`${JSON.stringify({
    job_id: accepted.job_id,
    submission_id: accepted.submission_id ?? fallbackSubmissionId,
    status: accepted.status ?? 'queued',
    project_root: accepted.project_root,
    ...(typeof accepted.idempotent_replay === 'boolean' ? { idempotent_replay: accepted.idempotent_replay } : {}),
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

function printFinal(job, { compact = false } = {}) {
  const brief = (value) => typeof value === 'string' ? value.slice(0, 600) : value;
  if (compact) {
    process.stdout.write(`${JSON.stringify({
      job_id: job.job_id,
      status: job.status,
      ...(job.result != null ? { result: brief(job.result) } : {}),
      ...(typeof job.result === 'string' && job.result.length > 600 ? { result_truncated: true } : {}),
      ...(job.error != null ? { error: brief(job.error) } : {}),
      ...(typeof job.error === 'string' && job.error.length > 600 ? { error_truncated: true } : {}),
      ...(job.project_root ? { project_root: job.project_root } : {}),
      ...(job.job_dir ? { job_dir: job.job_dir } : {}),
      ...(job.usage ? { usage: job.usage } : {}),
    })}\n`);
    process.exitCode = job.status === 'succeeded' ? 0 : 1;
    return;
  }
  process.stdout.write(`${JSON.stringify({
    job_id: job.job_id,
    submission_id: job.submission_id,
    status: job.status,
    work_order: job.work_order,
    ...(Array.isArray(job.node_runs) ? { node_runs: job.node_runs } : {}),
    result: job.result,
    error: job.error,
    ...(job.job_dir ? { job_dir: job.job_dir } : {}),
    ...(job.usage ? { usage: job.usage } : {}),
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
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--submission-id' && args[i + 1] && !args[i + 1].startsWith('--') && i === args.indexOf('--submission-id')) submissionId = args[++i];
      else if (['--workflow', '--checks', '--skip-before-run', '--from', '--skills'].includes(args[i])) throw new Error(`${args[i]} was removed with workflows: a job is a work order you lead. Spawn its workers with queenctl spawn.`);
      else usage();
    }
    const workOrder = await readFile(filename, 'utf8');
    const projectRoot = await realpath(process.cwd());
    process.stderr.write(`Submission ID ${submissionId}\n`);
    const body = { work_order: workOrder, submission_id: submissionId, project_root: projectRoot };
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
    process.stderr.write(`Spawn workers with: queenctl spawn ${accepted.job_id} <worker> ...\n`);
    printAcceptance(accepted, submissionId);
  } else if (['agents', 'agent', 'jobs', 'skills', 'workers', 'settings'].includes(command)) {
    if (await configCommand(command, args, { request }) === false) usage();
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
    const brief = args.includes('--brief');
    const quiet = args.includes('--quiet') || brief;
    const positional = args.filter((arg) => arg !== '--quiet' && arg !== '--brief');
    const jobId = positional[0];
    const flags = args.filter((a) => a === '--quiet' || a === '--brief');
    if (!jobId || jobId.startsWith('-') || positional.length !== 1 || new Set(flags).size !== flags.length || args.length !== 1 + flags.length) usage();
    const waited = await waitFor(jobId, { quiet });
    if (brief && !TERMINAL_STATUSES.has(waited.status) && waited.queen_inbox) process.stdout.write(briefInbox(waited, waited.queen_inbox));
    else if (brief) process.stdout.write(`job ${waited.job_id} ${waited.status}${waited.error ? `: ${String(waited.error).slice(0, 600)}` : ''}${waited.result ? `\n${String(waited.result).slice(0, 1200)}` : ''}\n`);
    else if (!TERMINAL_STATUSES.has(waited.status) && waited.queen_inbox) {
      // A Queen-led job has something for her (or nothing left running): she answers with send, spawn or close.
      const { reports, questions, errors, working, verifying, idle } = waited.queen_inbox;
      process.stdout.write(`${JSON.stringify({ job_id: waited.job_id, status: waited.status, reports, questions, errors, working, ...(verifying ? { verifying } : {}), idle })}\n`);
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
    const { executions, job_dir, queue_position, wait_reason, ...rest } = summary;
    process.stdout.write(`${JSON.stringify(rest)}\n`);
    process.exitCode = summary.status === 'succeeded' ? 0 : 1;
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
  } else if (command === 'complete') {
    // A worker's only report command: the work cannot be done. Everything else is the
    // final message of its turn, which the Queen reads.
    let blocked = false; let text = ''; let filePath = null;
    let jobId = process.env.QUEEN_JOB_ID; let nodeId = process.env.QUEEN_NODE_ID; let executionId = process.env.QUEEN_EXECUTION_ID;
    let submissionId = randomUUID();
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--blocked') blocked = true;
      else if (['--job', '--node', '--execution', '--submission-id', '-f', '--file'].includes(arg)) {
        const value = args[++i];
        if (!value || value.startsWith('-')) usage();
        if (arg === '--job') jobId = value; else if (arg === '--node') nodeId = value; else if (arg === '--execution') executionId = value;
        else if (arg === '--submission-id') submissionId = value; else filePath = value;
      } else if (!arg.startsWith('-')) text = text ? `${text} ${arg}` : arg;
      else usage();
    }
    if (!blocked) throw new Error('Only complete --blocked exists: end your turn with your report to the Queen. The Queen decides when the work is done.');
    if (filePath) text = await readFile(path.resolve(process.cwd(), filePath), 'utf8');
    if (!jobId || !nodeId || !executionId) throw new Error('Missing job scope: QUEEN_JOB_ID, QUEEN_NODE_ID and QUEEN_EXECUTION_ID are set inside a worker.');
    if (!text.trim()) throw new Error('Give the reason the work cannot be done.');
    if (text.length > 20_000) throw new Error('The reason exceeds the 20,000 character limit.');
    const receipt = await request(`/v1/jobs/${encodeURIComponent(jobId)}/nodes/${encodeURIComponent(nodeId)}/complete`, {
      method: 'POST', idempotent: true,
      validateBody: (r) => r?.ok === true && r.submission_id === submissionId && r.execution_id === executionId,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ submission_id: submissionId, execution_id: executionId, result: text.trim(), status: 'blocked' }),
    });
    process.stdout.write(`${JSON.stringify({ ok: true, execution_id: receipt.execution_id })}\n`);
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
  } else if (command === 'reply' || command === 'send' || command === 'spawn' || command === 'close') {
    const [jobId, ...rest] = args;
    if (!jobId || jobId.startsWith('-')) usage();
    const flag = (names) => rest.findIndex((a) => names.includes(a));
    if (command !== 'close') {
      // Options take one value; what is left is the worker and the message.
      const options = {}; const words = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--no-wait') options.noWait = true;
        else if (['-f', '--file', '--model', '--agent', '--instructions-file', '--name', '--peers', '--from', '--skills', '--paths'].includes(rest[i])) { options[rest[i]] = rest[i + 1]; i += 1; }
        else words.push(rest[i]);
      }
      const worker = words[0];
      let text = words.slice(1).join(' ');
      const file = options['-f'] ?? options['--file'];
      if (file !== undefined) text = await readFile(path.resolve(process.cwd(), file || ''), 'utf8');
      const roomPath = `/v1/jobs/${encodeURIComponent(jobId)}/room`;
      const post = (route, body) => request(`${roomPath}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      let started;
      const skills = options['--skills'] === undefined ? undefined : options['--skills'].split(',').map((s) => s.trim()).filter(Boolean);
      if (command === 'spawn') {
        const spec = options['--model'] || '';
        const match = /^([a-z]+):(.+?)(?:@([a-z]+))?$/.exec(spec);
        const spawnUsage = 'Usage: queenctl spawn <job-id> <worker-id> (--from <saved-worker> | --model <adapter>:<model>[@<level>]) [--agent <agent> | --instructions-file <f>] [--skills <id>,<id> | +<id>] [--name <name>] [--peers all|<id>,<id>] ["<message>" | -f <file>]';
        if (!worker || (spec && !match) || (!spec && !options['--from'])) throw new Error(spawnUsage);
        const [, type, model, level] = match || [];
        let instructions;
        let name = options['--name'];
        if (options['--agent']) { const agent = await request(`/v1/catalog/agents/${encodeURIComponent(options['--agent'])}`); instructions = agent.instructions || agent.agent?.instructions || ''; name ||= agent.name || agent.agent?.name; }
        if (options['--instructions-file']) instructions = await readFile(path.resolve(process.cwd(), options['--instructions-file']), 'utf8');
        const peers = options['--peers'] === undefined ? [] : options['--peers'] === 'all' ? 'all' : options['--peers'].split(',').map((p) => p.trim()).filter(Boolean);
        // The level is an effort for Codex and Claude Code and a variant for OpenCode; the service maps it.
        // With --from, anything not given comes from the saved worker.
        const config = match ? { type, model, ...(level ? { level } : {}) } : {};
        const paths = options['--paths'] === undefined ? undefined : options['--paths'].split(',').map((p) => p.trim()).filter(Boolean);
        started = await post('spawn', { id: worker, ...(name ? { name } : {}), ...config, ...(instructions !== undefined ? { instructions } : {}), peers,
          ...(options['--from'] ? { from: options['--from'] } : {}), ...(skills ? { skills } : {}), ...(paths ? { paths } : {}), ...(text.trim() ? { text: text.trim() } : {}) });
        const shown = { spawned: started.spawned, name: started.name,
          ...(started.saved_as ? { saved_as: started.saved_as, ...(started.saved_name && started.saved_name !== started.saved_as ? { saved_name: started.saved_name } : {}), ...(started.saved_used ? { saved_used: started.saved_used } : {}) } : {}),
          ...(started.saved_ok !== undefined ? { saved_ok: started.saved_ok } : {}), ...(started.saved_avg_work_tokens !== undefined ? { saved_avg_work_tokens: started.saved_avg_work_tokens } : {}),
          ...(started.skills?.length ? { skills: started.skills } : {}), ...(started.paths ? { paths: started.paths } : {}), ...(started.pending_peers ? { pending_peers: started.pending_peers } : {}) };
        process.stdout.write(`${JSON.stringify({ ...shown, state: started.ask_id ? 'working' : 'asleep' })}\n`);
      } else {
        // Skills are set when a worker is spawned; a worker's skills never change mid-session.
        if (skills) throw new Error('A worker\'s skills are set when it is spawned (queenctl spawn --skills); send takes none.');
        if (!worker || !text.trim()) throw new Error(`Usage: queenctl ${command} <job-id> <worker> "<message>" (or -f <file>) [--no-wait]`);
        started = await post('ask', { to: worker, text: text.trim() });
        if (started.answered_question) process.stdout.write(`${JSON.stringify({ answered_question: true, worker })}\n`);
        else if (options.noWait) process.stdout.write(`${JSON.stringify({ sent: true, worker, state: 'working' })}\n`);
        else {
          process.stderr.write(`Sent to ${worker}; waiting for its reply...\n`);
          for (;;) {
            const state = await request(`${roomPath}/ask/${encodeURIComponent(started.ask_id)}?wait=25`, { timeoutMs: 40_000 });
            if (state.state === 'answered') { process.stdout.write(`${state.answer}\n${serviceNotes(state.meta)}`); break; }
            if (state.state === 'failed') throw new Error(`${state.error || `${worker} could not reply.`}\n${serviceNotes(state.meta)}`.trimEnd());
          }
        }
      }
    } else {
      const blocked = flag(['--blocked']) >= 0;
      const f = rest.findIndex((a) => a === '-f' || a === '--file');
      const r = rest.findIndex((a) => a === '--result');
      let result;
      if (f >= 0) result = await readFile(path.resolve(process.cwd(), rest[f + 1] || ''), 'utf8');
      else if (r >= 0) result = rest[r + 1];
      await request(`/v1/jobs/${encodeURIComponent(jobId)}/led/close`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...(result !== undefined ? { result } : {}), blocked }) });
      // The job ends a moment after the close is accepted: report how it ended and what each worker cost.
      let job;
      for (let i = 0; i < 100; i++) { job = await request(`/v1/jobs/${encodeURIComponent(jobId)}`); if (TERMINAL_STATUSES.has(job.status)) break; await new Promise((r) => setTimeout(r, 200)); }
      const room = await request(`/v1/jobs/${encodeURIComponent(jobId)}/room`).catch(() => null);
      const workers = (job.node_runs || []).map((n) => ({ id: n.id, model: `${n.type}:${n.model}${n.effort || n.variant ? `@${n.effort || n.variant}` : ''}`, status: n.status, work_tokens: room?.spend?.by_worker?.[n.id]?.work ?? 0, turns: room?.spend?.by_worker?.[n.id]?.turns ?? 0 }));
      process.stdout.write(`${JSON.stringify({ job_id: jobId, status: job.status, ...(job.error ? { error: String(job.error).slice(0, 600) } : {}), work_tokens: room?.spend?.work ?? 0, workers })}\n`);
      process.exitCode = job.status === 'succeeded' || blocked ? 0 : 1;
    }
  } else if (command === 'forward') {
    const [jobId, from, to, ...rest] = args;
    if (!jobId || !from || !to || [jobId, from, to].some((a) => a.startsWith('-'))) throw new Error('Usage: queenctl forward <job-id> <from-worker> <to-worker> [--note "<text>" | -f <file>] [--no-wait]');
    let note; let noWait = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--no-wait') noWait = true;
      else if (rest[i] === '--note') note = rest[++i];
      else if (rest[i] === '-f' || rest[i] === '--file') note = await readFile(path.resolve(process.cwd(), rest[++i] || ''), 'utf8');
      else throw new Error(`Unknown option ${rest[i]}. Usage: queenctl forward <job-id> <from-worker> <to-worker> [--note "<text>" | -f <file>] [--no-wait]`);
    }
    const roomPath = `/v1/jobs/${encodeURIComponent(jobId)}/room`;
    const started = await request(`${roomPath}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to, forward_from: from, ...(note !== undefined ? { text: note } : {}) }) });
    if (started.answered_question) process.stdout.write(`${JSON.stringify({ forwarded: from, to, answered_question: true })}\n`);
    else if (noWait) process.stdout.write(`${JSON.stringify({ forwarded: from, to, state: 'working' })}\n`);
    else {
      process.stderr.write(`Forwarded ${from}'s report to ${to}; waiting for its reply...\n`);
      for (;;) {
        const state = await request(`${roomPath}/ask/${encodeURIComponent(started.ask_id)}?wait=25`, { timeoutMs: 40_000 });
        if (state.state === 'answered') { process.stdout.write(`${state.answer}\n${serviceNotes(state.meta)}`); break; }
        if (state.state === 'failed') throw new Error(`${state.error || `${to} could not reply.`}\n${serviceNotes(state.meta)}`.trimEnd());
      }
    }
  } else if (command === 'keep') {
    const [jobId, ...rest] = args;
    if (!jobId || jobId.startsWith('-')) usage();
    let spec = '2h';
    for (let i = 0; i < rest.length; i++) { if (rest[i] === '--for' && rest[i + 1]) spec = rest[++i]; else usage(); }
    const m = /^(\d+)(m|h)$/.exec(spec);
    if (!m) throw new Error('Usage: queenctl keep <job-id> [--for <N>m|<N>h]   (default 2h, at most 48h)');
    const data = await request(`/v1/jobs/${encodeURIComponent(jobId)}/led/keep`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ for_ms: Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 60_000) }) });
    process.stdout.write(`${JSON.stringify(data)}\n`);
  } else if (command === 'report') {
    const [jobId, worker] = args;
    if (!jobId || !worker || args.length !== 2) throw new Error('Usage: queenctl report <job-id> <worker>   (that worker\'s latest report, again)');
    const data = await request(`/v1/jobs/${encodeURIComponent(jobId)}/room/read?peer=${encodeURIComponent(worker)}`);
    process.stdout.write(`${data.message || `(${worker} has not reported yet)`}\n`);
  } else if (command === 'resume') {
    if (args.length) usage();
    const data = await request('/v1/resume');
    process.stdout.write(`${JSON.stringify(data, null, 1)}\n`);
    if (!data.open.length) process.stderr.write('No open Queen jobs.\n');
  } else if (command === 'diff') {
    const [jobId, ...rest] = args;
    if (!jobId || jobId.startsWith('-')) usage();
    let worker = null; let stat = false; let turn = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--stat') stat = true;
      else if (rest[i] === '--turn') { turn = Number(rest[++i]); if (!Number.isInteger(turn) || turn < 1) usage(); }
      else if (!rest[i].startsWith('-') && !worker) worker = rest[i];
      else usage();
    }
    const query = new URLSearchParams({ ...(worker ? { worker } : {}), ...(stat ? { stat: '1' } : {}) });
    const data = await request(`/v1/jobs/${encodeURIComponent(jobId)}/diff${query.size ? `?${query}` : ''}`);
    const turns = data.turns.filter((t) => turn === null || t.turn === turn);
    if (!turns.length) process.stdout.write(`No turns${worker ? ` by ${worker}` : ''}${turn ? ` numbered ${turn}` : ''} yet.\n`);
    for (const t of turns) {
      process.stdout.write(`### ${t.worker} turn ${t.turn} (${t.status}${t.started_at ? `, ${t.started_at.slice(11, 19)}` : ''})\n`);
      if (t.unavailable) { process.stdout.write(`No diff: ${t.unavailable}\n\n`); continue; }
      if (t.overlapped) process.stdout.write(`Note: ${t.overlapped.join(', ')} worked at the same time; their edits may be included.\n`);
      if (t.outside_paths) process.stdout.write(`Outside its allowed paths: ${t.outside_paths.join(', ')}\n`);
      if (!t.files?.length) { process.stdout.write('No files changed.\n\n'); continue; }
      process.stdout.write(`${(stat ? t.stat : t.patch) || ''}${t.truncated ? '\n[... diff truncated]' : ''}\n`);
    }
  } else if (command === 'verify') {
    const [jobId, sub, ...rest] = args;
    if (!jobId || jobId.startsWith('-')) usage();
    const route = `/v1/jobs/${encodeURIComponent(jobId)}/verify`;
    if (!sub) process.stdout.write(`${JSON.stringify(await request(route))}\n`);
    else if (sub === 'set') {
      if (!rest.length) throw new Error('Usage: queenctl verify <job-id> set "<command>" ["<command>"...]');
      process.stdout.write(`${JSON.stringify(await request(route, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commands: rest }) }))}\n`);
    } else if (sub === 'clear') process.stdout.write(`${JSON.stringify(await request(route, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clear: true }) }))}\n`);
    else if (sub === 'run') {
      process.stderr.write('Running the verification commands...\n');
      const data = await request(`${route}/run`, { method: 'POST', timeoutMs: 3_600_000 });
      process.stdout.write(`${JSON.stringify(data)}\n`);
      process.exitCode = data.passed ? 0 : 1;
    } else usage();
  } else if (command === 'ask' || command === 'tell' || command === 'read' || command === 'peers' || command === 'room') {
    const jobId = command === 'room' ? args[0] : process.env.QUEEN_JOB_ID;
    if (!jobId) throw new Error(command === 'room' ? 'Usage: queenctl room <job-id>' : `queenctl ${command} works inside a team-room job (QUEEN_JOB_ID is not set).`);
    const roomPath = `/v1/jobs/${encodeURIComponent(jobId)}/room`;
    if (command === 'room' || command === 'peers') {
      const data = await request(command === 'peers' && process.env.QUEEN_NODE_ID ? `${roomPath}?for=${encodeURIComponent(process.env.QUEEN_NODE_ID)}` : roomPath);
      if (command === 'peers') {
        for (const w of data.team || []) if (w.id !== process.env.QUEEN_NODE_ID) process.stdout.write(`${w.id}\t${w.name}${w.summary ? `\t${w.summary}` : ''}\n`);
      } else {
        for (const m of data.messages || []) process.stdout.write(`${m.at.slice(11, 19)}  ${m.from_id}${m.to_id ? ` -> ${m.to_id}` : ''} [${m.kind}]\n${m.text.replace(/^/gm, '    ')}\n`);
        if (data.spend) process.stdout.write(`\nTokens spent (uncached input + output): ${data.spend.work} — ${Object.entries(data.spend.by_worker).map(([id, w]) => `${id} ${w.work}`).join(', ') || 'none yet'}\n`);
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
