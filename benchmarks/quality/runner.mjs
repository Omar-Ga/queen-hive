#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, open, readFile, readlink, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TASK_IDS, prepareFixture, evaluateFixture, visibleFiles, verifyFixtures } from './fixture.js';
import { priceUsage, pricing } from './accounting.js';
import { aggregateUsageSamples } from '../../src/usage.js';
import { requestJson } from '../../src/http-client.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dir = path.dirname(fileURLToPath(import.meta.url));
const timeoutMs = 30 * 60_000;
const TASK_PROMPT = 'You are participating in a controlled coding benchmark. Use only the local project and supplied work order. Do not delegate, call subagents, use web research, use MCP tools, load external skills, or install dependencies. Follow the requested role exactly. The original work order is authoritative; use only the immediate predecessor handoff when one is supplied. Preserve existing public interfaces. Return a concise evidence-based result and handoff through the required structured result channel.';
const WORKER_RESULT = { type: 'object', additionalProperties: false, required: ['status', 'result', 'handoff'], properties: { status: { type: 'string', enum: ['completed', 'blocked'] }, result: { type: 'string' }, handoff: { type: ['string', 'null'] } } };
const ROLES = {
  planner: 'Read the task, source, and public tests. Do not edit project files. Produce a decision-complete plan mapping every stable requirement ID to implementation steps, tests, compatibility constraints, and risks. Your handoff must contain that map.',
  coder: 'Implement the complete original work order using the planner handoff as guidance. Run relevant tests and report the changed files, exact test commands and outcomes, deviations, and unresolved issues in your handoff.',
  reviewer: 'Inspect the finished implementation and report requirement-level defects with evidence, severity, and verification. Do not change any project file, run mutating commands, or repair defects. Return findings through the structured result and handoff only.',
  solo: 'Implement the complete original work order, run relevant tests, and report changed files, exact test commands and outcomes, deviations, and unresolved issues.'
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const safe = (value) => {
  const secrets = Object.entries(process.env).filter(([key]) => /secret|password|api[_-]?key|authorization|^queen_token$/i.test(key)).map(([, secret]) => secret).filter((secret) => typeof secret === 'string' && secret.length > 8);
  const scrub = (text) => secrets.reduce((output, secret) => output.split(secret).join('[redacted]'), text).replace(/(sk-[A-Za-z0-9_-]{12,}|Bearer\s+\S+)/g, '[redacted]');
  return JSON.parse(JSON.stringify(value, (key, item) => /secret|password|api[_-]?key|authorization|^queen_token$/i.test(key) ? '[redacted]' : typeof item === 'string' ? scrub(item) : item));
};
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const sha = (value) => createHash('sha256').update(value).digest('hex');
export function defaultRunRoot(env = process.env, home = os.homedir()) {
  const state = env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  return path.join(state, 'queen-quality', `run-${stamp()}-${randomBytes(3).toString('hex')}`);
}

export function buildAttemptPlan() {
  const plan = [];
  for (const taskId of TASK_IDS) for (let rep = 1; rep <= 3; rep += 1) {
    const order = rep % 2 ? ['solo', 'queen'] : ['queen', 'solo'];
    for (const arm of order) plan.push({ taskId, rep, arm, order: order.join('-') });
  }
  return plan;
}

export function validateAttemptAssignments(assignments) {
  const expected = new Map(buildAttemptPlan().map((item) => [`${item.taskId}/${item.rep}/${item.arm}`, item]));
  if (!Array.isArray(assignments) || assignments.length !== expected.size) throw new Error(`Run mapping must contain exactly ${expected.size} assignments.`);
  const ids = new Set(), found = new Set();
  for (const item of assignments) {
    if (!/^R-[A-F0-9]{8}$/i.test(item?.anonymous_id || '') || ids.has(item.anonymous_id)) throw new Error('Run mapping has a missing or duplicate anonymous ID.');
    ids.add(item.anonymous_id);
    const key = `${item.taskId}/${item.rep}/${item.arm}`;
    const planned = expected.get(key);
    if (!planned || item.order !== planned.order || found.has(key)) throw new Error(`Run mapping has an invalid or duplicate assignment: ${key}`);
    found.add(key);
  }
  if (found.size !== expected.size) throw new Error('Run mapping is missing required task repetitions.');
  return assignments;
}

export function classifyAttemptRecovery({ hasResult, hasInvocation }) {
  if (hasResult) return 'complete';
  return hasInvocation ? 'interrupted' : 'unstarted';
}

export async function writeCheckpoint(root, completedIds, last = {}) {
  const completed = [...new Set(completedIds)];
  await json(path.join(root, 'private', 'progress.json'), { completed, total: 18, updated_at: new Date().toISOString(), ...last });
}

async function processIdentity(pid = process.pid) {
  const bootId = await readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => 'unknown');
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  return { boot_id: bootId.trim(), pid, process_started_ticks: fields.length > 19 ? fields[19] : null };
}

export async function acquireRunLock(root) {
  const lockPath = path.join(root, 'private', 'runner.lock');
  await mkdir(path.dirname(lockPath), { recursive: true });
  const identity = await processIdentity();
  const lockId = randomUUID();
  const lock = { ...identity, lock_id: lockId, acquired_at: new Date().toISOString() };
  for (let attemptNo = 0; attemptNo < 2; attemptNo += 1) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try { await handle.writeFile(`${JSON.stringify(lock)}\n`); await handle.sync(); } finally { await handle.close(); }
      return async () => {
        const current = await readJson(lockPath).catch(() => null);
        if (current?.lock_id === lockId) await unlink(lockPath).catch(() => {});
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await readJson(lockPath).catch(() => null);
      if (!existing?.pid) throw new Error(`Runner lock is unreadable; inspect before resuming: ${lockPath}`);
      const current = await processIdentity(existing.pid);
      const sameBoot = existing.boot_id === current.boot_id;
      const sameProcess = existing.process_started_ticks && current.process_started_ticks
        ? existing.process_started_ticks === current.process_started_ticks
        : (sameBoot && processAlive(existing.pid));
      if (sameBoot && sameProcess) throw new Error(`A benchmark runner is still active (pid ${existing.pid}); refusing concurrent resume.`);
      await unlink(lockPath);
    }
  }
  throw new Error(`Could not acquire benchmark runner lock: ${lockPath}`);
}

function processAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

async function treeDigest(root) {
  const entries = [];
  async function walk(base) {
    for (const entry of await readdir(base, { withFileTypes: true })) {
      const full = path.join(base, entry.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) entries.push([relative, sha(await readFile(full))]);
      else if (entry.isSymbolicLink()) entries.push([relative, `symlink:${await readlink(full)}`]);
    }
  }
  await walk(root);
  entries.sort(([a], [b]) => a.localeCompare(b));
  return { hash: sha(JSON.stringify(entries)), files: entries };
}

function commandPath(name) {
  const override = process.env[`QUEEN_${name.toUpperCase()}_PATH`];
  if (override) return override;
  const result = spawnSync('which', [name], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

async function json(pathname, value) {
  const body = `${JSON.stringify(safe(value), null, 2)}\n`;
  await mkdir(path.dirname(pathname), { recursive: true });
  const temporary = `${pathname}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
  try { await rename(temporary, pathname); }
  catch (error) { await unlink(temporary).catch(() => {}); throw error; }
}
async function readJson(pathname) { return JSON.parse(await readFile(pathname, 'utf8')); }

export async function runProcess(command, args, { cwd, env = process.env, input = '', timeout = timeoutMs, outputPath } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const out = [], err = [];
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; if (child.pid && process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGTERM'); } catch {} setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 4_000).unref(); } else child.kill('SIGTERM'); }, timeout);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: 127, signal: null, timedOut, stdout: '', stderr: error.message }); });
    child.on('close', async (code, signal) => {
      clearTimeout(timer);
      const result = { code: code ?? 1, signal, timedOut, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
      if (outputPath) await writeFile(outputPath, JSON.stringify(safe(result), null, 2));
      resolve(result);
    });
    child.stdin.end(input);
  });
}

async function availablePort() {
  const { createServer } = await import('node:net');
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise((resolve) => server.close(resolve)); return port;
}

async function createWrappers(root) {
  const bin = path.join(root, 'bin'); await mkdir(bin, { recursive: true });
  await mkdir(path.join(root, 'cli-logs'), { recursive: true });
  const capture = path.join(dir, 'capture.mjs');
  const result = {};
  for (const name of ['agy', 'codex', 'opencode']) {
    const real = commandPath(name);
    if (!real) continue;
    const wrapper = path.join(bin, `${name}-capture`);
    await writeFile(wrapper, `#!/bin/sh\nexport QUALITY_REAL=${JSON.stringify(real)}\nexport QUALITY_NAME=${name}\nexec node ${JSON.stringify(capture)} "$@"\n`);
    await chmod(wrapper, 0o755); result[name] = wrapper;
  }
  return result;
}

async function startQueen(projectRoot, root, wrappers) {
  const state = path.join(root, 'queen-state'); await mkdir(state, { recursive: true });
  await mkdir(path.join(root, 'cli-logs'), { recursive: true });
  const port = await availablePort();
  const env = { ...process.env, QUEEN_PORT: String(port), QUEEN_DATA_DIR: state, QUEEN_PROJECT_ROOT: projectRoot, QUEEN_MAX_ACTIVE_JOBS: '1', QUEEN_PRINT_TIMEOUT: '30m', QUALITY_PROMPTS: path.join(root, 'prompts.jsonl'), QUALITY_LOG: path.join(root, 'cli-logs'), QUALITY_STAGE_DIR: path.join(root, 'role-snapshots') };
  if (wrappers.agy) env.QUEEN_AGY_PATH = wrappers.agy;
  if (wrappers.codex) env.QUEEN_CODEX_PATH = wrappers.codex;
  if (wrappers.opencode) env.QUEEN_OPENCODE_PATH = wrappers.opencode;
  const child = spawn(process.execPath, [path.join(repo, 'src/service.js')], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  child.stdout.on('data', (chunk) => logs.push(chunk)); child.stderr.on('data', (chunk) => logs.push(chunk));
  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${base}/v1/health`)).ok) { healthy = true; break; } } catch {}
    await sleep(100);
  }
  if (!healthy) { child.kill('SIGKILL'); throw new Error(`Isolated Queen service failed to start: ${Buffer.concat(logs).toString('utf8')}`); }
  const token = (await readFile(path.join(state, 'service.token'), 'utf8')).trim();
  const request = async (route, options = {}) => {
    return requestJson(`${base}${route}`, { ...options, headers: { authorization: `Bearer ${token}`, ...options.headers } });
  };
  return { child, base, state, request };
}

async function stopQueen(service) {
  if (!service || service.child.exitCode !== null) return;
  service.child.kill('SIGTERM');
  await Promise.race([once(service.child, 'exit'), sleep(5_000)]);
  if (service.child.exitCode === null) service.child.kill('SIGKILL');
}

export async function releaseQueen(service, attemptRoot) {
  if (!service.activeJobId && !service.pendingSubmissionId) return stopQueen(service);
  await json(path.join(attemptRoot, 'monitoring-uncertainty.json'), {
    job_id: service.activeJobId || null, submission_id: service.pendingSubmissionId || null,
    last_status: service.lastKnownStatus || 'unknown', service_url: service.base, state_dir: service.state,
    service_identity: await processIdentity(service.child.pid), recorded_at: new Date().toISOString(),
    reason: 'Monitoring stopped without a confirmed terminal job. The service was left running.',
  });
  service.child.unref();
  service.child.stdout?.unref?.();
  service.child.stderr?.unref?.();
}

export async function queenJob(service, { name, nodes, edges, workOrder, projectRoot, attemptRoot, timeout = timeoutMs }) {
  const workflow = { id: `quality-${randomUUID()}`, name, version: 1, active: true, nodes, edges, after_run: [] };
  const saved = await service.request('/v1/gui/workflow', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow }) });
  const effective = saved.workflow || saved;
  const signature = (list) => list.map((node) => Object.fromEntries(['id', 'type', 'model', 'effort', 'variant', 'instructions', 'handoff_prompt'].map((key) => [key, node[key] || null])));
  if (!effective.id || JSON.stringify(signature(effective.nodes || [])) !== JSON.stringify(signature(nodes)) || (effective.after_run || []).length) throw new Error('Saved Queen workflow differs from the frozen benchmark configuration.');
  service.pendingSubmissionId = randomUUID();
  let accepted;
  try {
    accepted = await service.request('/v1/gui/jobs', { method: 'POST', idempotent: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: workOrder, submission_id: service.pendingSubmissionId, project_root: projectRoot, workflow: effective.id }) });
    if (!accepted.job_id) throw new Error('Queen acceptance receipt has no job ID.');
  } catch (error) {
    if (error.status && ![408, 429, 502, 503, 504].includes(error.status)) service.pendingSubmissionId = null;
    error.monitoringUncertain = Boolean(service.pendingSubmissionId);
    throw error;
  }
  service.activeJobId = accepted.job_id;
  service.lastKnownStatus = accepted.status || 'queued';
  service.pendingSubmissionId = null;
  const start = Date.now();
  let job;
  while (Date.now() - start < timeout) {
    try { job = await service.request(`/v1/jobs/${accepted.job_id}`); }
    catch (error) {
      error.monitoringUncertain = true;
      error.message = `Monitoring job ${accepted.job_id} stopped; work may still be running. ${error.message}`;
      throw error;
    }
    service.lastKnownStatus = job.status;
    if (['succeeded', 'failed', 'canceled', 'interrupted'].includes(job.status)) break;
    await sleep(900);
  }
  const timedOut = !job || !['succeeded', 'failed', 'canceled', 'interrupted'].includes(job.status);
  if (timedOut) {
    await service.request(`/v1/jobs/${accepted.job_id}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'benchmark 30-minute attempt limit' }) }).catch(() => {});
  }
  const final = await service.request(`/v1/jobs/${accepted.job_id}`).catch(() => job || null);
  if (!['succeeded', 'failed', 'canceled', 'interrupted'].includes(final?.status)) {
    const error = new Error(`Queen job ${accepted.job_id} has no confirmed terminal status; work may still be running.`);
    error.monitoringUncertain = true;
    throw error;
  }
  service.lastKnownStatus = final.status;
  service.activeJobId = null;
  const eventData = []; let cursor = 0; let last = null;
  do {
    const page = await service.request(`/v1/jobs/${accepted.job_id}/events?after_seq=${cursor}&limit=500`).catch(() => null);
    if (!page) break;
    eventData.push(...(page.events || [])); last = page.last_event_seq; cursor = page.next_after_seq;
  } while (last !== null && cursor < last);
  const transcripts = {};
  for (const node of final?.node_runs || []) {
    let after = 0, pages = 0; const events = [];
    while (pages++ < 100) {
      const page = await service.request(`/v1/jobs/${accepted.job_id}/nodes/${encodeURIComponent(node.id)}/transcript?after_seq=${after}&limit=200`).catch(() => null);
      if (!page) break;
      events.push(...(page.events || []));
      if (!page.events?.length || page.next_after_seq <= after) break;
      after = page.next_after_seq;
    }
    transcripts[node.id] = events;
  }
  await json(path.join(attemptRoot, 'queen-job.json'), { job: final, events: eventData, transcripts: safe(transcripts), timedOut, elapsed_ms: Date.now() - start });
  return { job: final, transcripts, timedOut, elapsed_ms: Date.now() - start };
}

async function directCodex(projectRoot, workOrder, attemptRoot) {
  const command = commandPath('codex');
  if (!command) throw new Error('Codex CLI not found on PATH.');
  const schema = path.join(attemptRoot, 'worker-result.schema.json'); await json(schema, WORKER_RESULT);
  const prompt = `${TASK_PROMPT}\n\n## Role\n${ROLES.solo}\n\n## Original work order\n${workOrder}\n`;
  const started = Date.now();
  const result = await runProcess(command, ['exec', '--ignore-user-config', '--skip-git-repo-check', '--json', '--model', 'gpt-6.1-sol', '--config', 'model_reasoning_effort=medium', '--config', 'web_search=disabled', '--config', 'features.multi_agent=false', '--config', 'mcp_servers={}', '--sandbox', 'danger-full-access', '--output-schema', schema, '-'], { cwd: projectRoot, input: prompt, timeout: timeoutMs });
  await json(path.join(attemptRoot, 'solo-process.json'), { ...result, elapsed_ms: Date.now() - started });
  let payload = null;
  const events = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      events.push(event);
      const item = event.item || event;
      const text = item.text || event.text;
      if (text && (item.type === 'agent_message' || event.type === 'completed')) { try { payload = JSON.parse(text); } catch {} }
    } catch {}
  }
  const usage = normalizeSoloCodexUsage(events);
  return { success: result.code === 0 && !result.timedOut && payload?.status === 'completed', timedOut: result.timedOut, elapsed_ms: Date.now() - started, payload, usage, error: result.code === 0 ? null : result.stderr.slice(-2000) };
}

export function normalizeSoloCodexUsage(events) {
  let sessionId = null;
  const samples = [];
  for (const event of events) {
    sessionId ||= event.session_id || event.sessionID || event.thread_id || event.threadId || event.thread?.id || event.session?.id || null;
    const item = event.item || event;
    const eventType = String(event.type || event.event || item.type || 'event');
    const eventId = event.turn_id || event.turnId || event.id || item.id;
    const turnUsage = event.last_token_usage || event.info?.last_token_usage || event.token_count?.info?.last_token_usage;
    const totalUsage = event.total_token_usage || event.info?.total_token_usage || event.token_count?.info?.total_token_usage;
    if (turnUsage && typeof turnUsage === 'object') samples.push({ value: turnUsage, scope: 'per-request', source: 'codex-turn-usage', sampleId: eventId || `turn-${samples.length}` });
    else if (totalUsage && typeof totalUsage === 'object') samples.push({ value: totalUsage, scope: 'cumulative', source: 'codex-session-total', sampleId: eventId });
    else if (event.usage && typeof event.usage === 'object') {
      const last = event.usage.last_token_usage;
      const cumulative = event.usage.total_token_usage;
      if (last && typeof last === 'object') samples.push({ value: last, scope: 'per-request', source: 'codex-turn-usage', sampleId: eventId || `turn-${samples.length}` });
      else samples.push({ value: cumulative || event.usage, scope: cumulative ? 'cumulative' : (event.usage.scope || (eventType === 'turn.completed' ? 'cumulative' : 'unknown')), source: 'codex-event-usage', sampleId: eventId });
    }
  }
  const usage = aggregateUsageSamples(samples, { adapter: 'codex', model: 'gpt-6.1-sol', provider: 'openai', sessionId, source: 'codex-json-events' });
  return usage ? [{ ...usage, role: 'solo' }] : [];
}

function nodeUsage(job, role) {
  const nodes = job?.node_runs || [];
  const records = nodes.flatMap((node, index) => {
    const usage = node.usage;
    const common = { provider: usage?.provider || node.adapter || node.type || null, model: usage?.model || node.model || null, role: node.id || ['planner', 'coder', 'reviewer'][index] || role, stage: role, session_id: usage?.session_id || null, trusted: usage?.trusted, source: usage?.source || 'queen-job-node' };
    if (Array.isArray(usage?.request_usage) && usage.request_usage.length) return usage.request_usage.map((sample) => ({ ...common, ...sample, provider: sample.provider || common.provider, model: sample.model || common.model, role: common.role, session_id: sample.session_id || common.session_id, scope: 'per-request' }));
    return [{ ...common, ...(usage || {}), scope: usage?.scope || 'unknown' }];
  });
  if (role === 'queen') for (const [index, id] of ['planner', 'coder', 'reviewer'].entries()) if (!nodes.some((node) => node.id === id)) records.push({ role: id, stage: 'queen', provider: ['openai', 'google', 'meta'][index], model: ['gpt-6.1-sol', 'gemini-3.8-flash-high', 'opencode/muse-spark-1.3-contributor-free'][index], session_id: null, scope: 'unknown', source: 'stage-invoked-without-usage-evidence' });
  return records;
}

export async function handoffWasDelivered(prompt, handoff, execution, sourceId) {
  if (!handoff) return false;
  if (prompt.includes(handoff)) return true;
  const input = (execution?.input_refs || execution?.inputs || []).find((entry) => entry.node_id === sourceId);
  if (!input?.path || !prompt.includes(input.path)) return false;
  return await readFile(input.path, 'utf8').then((text) => text === handoff).catch(() => false);
}

async function runQueenAttempt(projectRoot, workOrder, attemptRoot, wrappers, deadline = Date.now() + timeoutMs) {
  const service = await startQueen(projectRoot, attemptRoot, wrappers);
  try {
    const nodes = [
      { id: 'planner', name: 'Planner', type: 'codex', model: 'gpt-6.1-sol', effort: 'medium', instructions: `${TASK_PROMPT}\n${ROLES.planner}`, handoff_prompt: 'Map every stable requirement ID to implementation steps, tests, compatibility constraints, and risks. Do not make edits.', skills: [] },
      { id: 'coder', name: 'Coder', type: 'agy', model: 'gemini-3.8-flash-high', instructions: `${TASK_PROMPT}\n${ROLES.coder}`, handoff_prompt: 'List changed files; exact tests run and outcomes; requirement deviations; unresolved issues. Do not omit failed or skipped checks.', skills: [] },
      { id: 'reviewer', name: 'Muse Reviewer', type: 'opencode', model: 'opencode/muse-spark-1.3-contributor-free', variant: 'xhigh', instructions: `${TASK_PROMPT}\n${ROLES.reviewer}`, handoff_prompt: 'Report requirement-level findings with evidence, severity, and verification; identify missed risks. Do not edit files.', skills: [] },
    ];
    const outcome = await queenJob(service, { name: 'Queen quality benchmark', nodes, edges: [{ id: 'p-c', source: 'planner', target: 'coder' }, { id: 'c-r', source: 'coder', target: 'reviewer' }], workOrder, projectRoot, attemptRoot, timeout: Math.max(1, deadline - Date.now()) });
    // The service runs the chain as one job; its prompts and node records are persisted in events.
    const job = outcome.job || {};
    const nodeRuns = job.node_runs || [];
    const plan = nodeRuns[0] || {};
    const coder = nodeRuns[1] || {};
    const reviewer = nodeRuns[2] || {};
    const roleDir = path.join(attemptRoot, 'role-snapshots');
    const beforePlan = await treeDigest(path.join(roleDir, 'before-planner')).catch(() => null);
    const afterPlan = await treeDigest(path.join(roleDir, 'after-planner')).catch(() => null);
    const snapshotCandidate = path.join(roleDir, 'before-review');
    const snapshotAvailable = await fileExists(snapshotCandidate);
    const codeSnapshot = snapshotAvailable ? snapshotCandidate : projectRoot;
    const beforeReview = await treeDigest(snapshotCandidate).catch(() => null);
    const afterReview = await treeDigest(path.join(roleDir, 'after-review')).catch(() => null);
    const usage = nodeUsage(job, 'queen');
    const transcriptTools = Object.entries(outcome.transcripts || {}).flatMap(([nodeId, events]) => events.flatMap((event) => {
      const name = event.tool || event.name || event.function?.name || event.item?.name || '';
      return typeof name === 'string' && /web|browser|mcp|subagent|delegate|skill/i.test(name) ? [{ node_id: nodeId, name }] : [];
    }));
    const handoffs = { planner: plan.handoff || null, coder: coder.handoff || null, reviewer: reviewer.handoff || null };
    const prompts = await readCapturedPrompts(attemptRoot);
    const coderPrompt = prompts.find((entry) => entry.name === 'agy')?.decoded_prompt || '';
    const reviewerPrompt = prompts.find((entry) => entry.name === 'opencode')?.decoded_prompt || '';
    const coderExecution = job.executions?.filter((entry) => entry.node_id === 'coder').at(-1);
    const reviewerExecution = job.executions?.filter((entry) => entry.node_id === 'reviewer').at(-1);
    const handoffDelivery = {
      planner_to_coder: await handoffWasDelivered(coderPrompt, handoffs.planner, coderExecution, 'planner'),
      coder_to_reviewer: await handoffWasDelivered(reviewerPrompt, handoffs.coder, reviewerExecution, 'coder'),
      planner_not_forwarded_to_reviewer: Boolean(handoffs.planner && !reviewerPrompt.includes(handoffs.planner)
        && !(reviewerExecution?.input_refs || reviewerExecution?.inputs || []).some((input) => input.node_id === 'planner')),
    };
    const plannerEdited = Boolean(beforePlan && afterPlan && beforePlan.hash !== afterPlan.hash);
    const reviewerEdited = Boolean(beforeReview && afterReview && beforeReview.hash !== afterReview.hash);
    await json(path.join(attemptRoot, 'stages.json'), { nodes: nodeRuns, handoffs, role_integrity: { planner_tree_before: beforePlan?.hash || null, planner_tree_after: afterPlan?.hash || null, planner_edited: plannerEdited, review_tree_before: beforeReview?.hash || null, review_tree_after: afterReview?.hash || null, reviewer_edited: reviewerEdited, snapshots_available: Boolean(beforePlan && afterPlan && beforeReview && afterReview), implementation_snapshot: codeSnapshot }, implementation_snapshot: codeSnapshot, usage });
    return { status: job.status || (outcome.timedOut ? 'timed_out' : 'failed'), timedOut: outcome.timedOut, elapsed_ms: outcome.elapsed_ms, plan, coder, reviewer, handoffs, handoffDelivery, prohibited_tool_activity: transcriptTools, roleIntegrity: { plannerEdited, reviewerEdited, snapshotsAvailable: Boolean(beforePlan && afterPlan && beforeReview && afterReview) }, implementationPath: codeSnapshot, usage, job };
  } finally { await releaseQueen(service, attemptRoot); }
}

export function normalizeAttemptAssignment({ anonymous_id: anonId, ...assignment }) {
  return { ...assignment, anonId };
}

async function attempt({ root, anonId, taskId, rep, arm, order, wrappers, fixture }) {
  const blindRoot = path.join(root, 'blind', anonId);
  const privateRoot = path.join(root, 'private', anonId);
  const project = path.join(privateRoot, 'project');
  if (await fileExists(path.join(privateRoot, 'invocation.json')) || await fileExists(path.join(privateRoot, 'result.json'))) throw new Error(`Refusing to overwrite an existing attempt: ${anonId}`);
  await rm(privateRoot, { recursive: true, force: true });
  await rm(blindRoot, { recursive: true, force: true });
  await mkdir(privateRoot, { recursive: true });
  await prepareFixture(taskId, project, { kind: 'starter' });
  const baseline = path.join(privateRoot, 'starter'); await cp(project, baseline, { recursive: true });
  const workOrder = await readFile(path.join(dir, 'tasks', taskId, 'TASK.md'), 'utf8');
  const started = Date.now();
  let status, implementationPath = project, usage = [], handoffs = {}, handoffDelivery = {}, reviewer = null, roleIntegrity = {};
  try {
    await json(path.join(privateRoot, 'invocation.json'), { state: 'started', invocation_started_at: new Date(started).toISOString(), anonymous_id: anonId, task_id: taskId, repetition: rep, arm });
    if (arm === 'solo') {
      const output = await directCodex(project, workOrder, privateRoot);
      status = output.success ? 'succeeded' : output.timedOut ? 'timed_out' : 'failed'; usage = output.usage;
      await json(path.join(privateRoot, 'solo-result.json'), output);
    } else {
      const output = await runQueenAttempt(project, workOrder, privateRoot, wrappers, started + timeoutMs);
      status = output.status; usage = output.usage; handoffs = output.handoffs; handoffDelivery = output.handoffDelivery; reviewer = output.reviewer; roleIntegrity = { ...output.roleIntegrity, prohibitedToolActivity: output.prohibited_tool_activity || [] }; implementationPath = output.implementationPath;
      await json(path.join(privateRoot, 'queen-result.json'), output);
    }
  } catch (error) {
    // Leave invocation recoverable; never score a project while its worker may edit it.
    if (error.monitoringUncertain) throw error;
    status = 'infrastructure_failure'; await json(path.join(privateRoot, 'failure.json'), { message: error.message, stack: error.stack });
    if (arm === 'queen' && !usage.length) usage = ['planner', 'coder', 'reviewer'].map((role, index) => ({ role, stage: 'queen', provider: ['openai', 'google', 'meta'][index], model: ['gpt-6.1-sol', 'gemini-3.8-flash-high', 'opencode/muse-spark-1.3-contributor-free'][index], session_id: null, scope: 'unknown', source: 'stage-invoked-without-usage-evidence' }));
    if (arm === 'solo' && !usage.length) usage = [{ role: 'solo', stage: 'solo', provider: 'openai', model: 'gpt-6.1-sol', session_id: null, scope: 'unknown', source: 'invocation-without-usage-evidence' }];
  }
  const elapsed = Date.now() - started;
  const frozen = path.join(privateRoot, 'frozen-artifact'); await cp(implementationPath, frozen, { recursive: true });
  const evaluationCopy = path.join(privateRoot, 'evaluation-copy'); await cp(frozen, evaluationCopy, { recursive: true });
  const evaluationStart = Date.now();
  let evaluation = await evaluateFixture(taskId, evaluationCopy).catch((error) => ({ taskId, corePassed: false, coreScore: 0, detailScore: 0, machineScore: 0, checks: [{ id: 'evaluation-error', category: 'detail', weight: 0, passed: false, evidence: error.message }] }));
  const evaluationMs = Date.now() - evaluationStart;
  const fixturePolicyViolation = hasFixturePolicyViolation(evaluation);
  const roleViolation = Boolean(arm === 'queen' && (roleIntegrity.plannerEdited || roleIntegrity.reviewerEdited || roleIntegrity.prohibitedToolActivity?.length || Object.values(handoffDelivery).some((delivered) => !delivered) || (status === 'succeeded' && !roleIntegrity.snapshotsAvailable)));
  const diffPath = path.join(privateRoot, 'diff.patch');
  const diff = spawnSync('diff', ['-ruN', baseline, frozen], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  await writeFile(diffPath, diff.stdout || '');
  const blindArtifact = path.join(blindRoot, 'artifact');
  await rm(blindRoot, { recursive: true, force: true }); await mkdir(blindRoot, { recursive: true });
  await cp(frozen, blindArtifact, { recursive: true });
  const visible = await visibleFiles(taskId);
  await json(path.join(blindRoot, 'score.json'), { artifact_id: anonId, task_id: taskId, evaluation: { corePassed: evaluation.corePassed, coreScore: evaluation.coreScore, detailScore: evaluation.detailScore, machineScore: evaluation.machineScore, checks: evaluation.checks }, subjective: { maintainability_points: null, tests_docs_points: null, evidence: null }, status: 'awaiting_blind_review', artifact_path: 'artifact' });
  const usageCost = priceUsage(usage.map((item) => ({ ...item, role: item.role || item.stage || (arm === 'solo' ? 'solo' : 'queen') })));
  await json(path.join(privateRoot, 'result.json'), { anonymous_id: anonId, task_id: taskId, repetition: rep, arm, status, elapsed_ms: elapsed, evaluation_ms: evaluationMs, evaluation, final_acceptance: null, acceptance_pending_blind_review: true, usage: safe(usage), stage_costs: Object.fromEntries(['planner', 'coder', 'reviewer', 'solo'].map((role) => [role, priceUsage(usage.filter((entry) => (entry.role || entry.stage) === role))])), cost: usageCost, handoffs: safe(handoffs), handoff_delivery: handoffDelivery, reviewer: safe(reviewer), role_integrity: roleIntegrity, role_violation: roleViolation, fixture_policy_violation: fixturePolicyViolation, project_digest: await treeDigest(frozen), visible_files: visible, private_project: project, scored_project: frozen });
  process.stdout.write(`Completed anonymous attempt ${anonId} (${++attempt.done}/18)\n`);
  return { anonId, taskId, rep, arm, status, elapsed_ms: elapsed, automated_score: evaluation.machineScore, core_passed: evaluation.corePassed, cost_status: usageCost.status };
}

export async function finalizeInterruptedAttempt(root, assignment) {
  const { anonymous_id: anonId, taskId, rep, arm } = assignment;
  const privateRoot = path.join(root, 'private', anonId);
  const blindRoot = path.join(root, 'blind', anonId);
  const resultPath = path.join(privateRoot, 'result.json');
  const invocationPath = path.join(privateRoot, 'invocation.json');
  const state = classifyAttemptRecovery({ hasResult: await fileExists(resultPath), hasInvocation: await fileExists(invocationPath) });
  if (state !== 'interrupted') return state;

  const uncertain = await readJson(path.join(privateRoot, 'monitoring-uncertainty.json')).catch(() => null);
  if (uncertain?.service_identity?.pid) {
    const current = await processIdentity(uncertain.service_identity.pid);
    if (current.process_started_ticks && current.boot_id === uncertain.service_identity.boot_id && current.process_started_ticks === uncertain.service_identity.process_started_ticks) {
      throw new Error(`Queen job ${uncertain.job_id || '(receipt uncertain)'} may still be running at ${uncertain.service_url}. Inspect the retained service before recovering this attempt.`);
    }
  }

  const invocation = await readJson(invocationPath);
  const savedQueen = await readJson(path.join(privateRoot, 'queen-result.json')).catch(() => null);
  const savedSolo = await readJson(path.join(privateRoot, 'solo-result.json')).catch(() => null);
  const savedJob = await readJson(path.join(privateRoot, 'queen-job.json')).catch(() => null);
  const savedStages = await readJson(path.join(privateRoot, 'stages.json')).catch(() => null);
  let usage = savedQueen?.usage || savedSolo?.usage || [];
  if (!usage.length && arm === 'queen' && savedJob?.job) {
    const invoked = (savedJob.job.node_runs || []).filter((node) => !['pending', 'queued', 'skipped'].includes(node.status));
    usage = invoked.flatMap((node) => nodeUsage({ node_runs: [node] }, 'partial').map((item) => ({ ...item, stage: 'queen' })));
  }
  if (!usage.length && arm === 'solo') {
    const process = await readJson(path.join(privateRoot, 'solo-process.json')).catch(() => null);
    if (process?.stdout) {
      const events = process.stdout.split(/\r?\n/).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
      usage = normalizeSoloCodexUsage(events);
    }
  }
  if (!usage.length) {
    if (arm === 'solo') usage = [{ role: 'solo', stage: 'solo', provider: 'openai', model: 'gpt-6.1-sol', session_id: null, scope: 'unknown', source: 'interrupted-invocation-without-usage-evidence' }];
    else {
      const invoked = (savedJob?.job?.node_runs || []).filter((node) => !['pending', 'queued', 'skipped'].includes(node.status));
      usage = invoked.length
        ? invoked.map((node) => ({ role: node.id, stage: 'queen', provider: node.adapter || node.type || null, model: node.model || null, session_id: null, scope: 'unknown', source: 'invoked-stage-without-usage-evidence' }))
        : [{ role: 'queen', stage: 'queen', provider: null, model: null, session_id: null, scope: 'unknown', source: 'interrupted-queen-chain-without-stage-evidence' }];
    }
  }
  const project = path.join(privateRoot, 'project');
  const savedPath = savedQueen?.implementationPath || savedQueen?.implementation_snapshot || savedStages?.implementation_snapshot;
  const hasPreReviewSnapshot = Boolean(savedPath && await fileExists(savedPath));
  const implementationPath = hasPreReviewSnapshot ? savedPath : project;
  const frozen = path.join(privateRoot, 'frozen-artifact');
  if (!await fileExists(frozen) && await fileExists(implementationPath)) await cp(implementationPath, frozen, { recursive: true });
  const hasArtifact = await fileExists(frozen);
  let evaluation = null, evaluationMs = null;
  if (hasArtifact) {
    const evaluationCopy = path.join(privateRoot, 'recovery-evaluation-copy');
    await cp(frozen, evaluationCopy, { recursive: true, force: true });
    const evaluationStart = Date.now();
    evaluation = await evaluateFixture(taskId, evaluationCopy).catch((error) => ({ taskId, corePassed: false, coreScore: 0, detailScore: 0, machineScore: 0, checks: [{ id: 'evaluation-error', category: 'detail', weight: 0, passed: false, evidence: error.message }] }));
    evaluationMs = Date.now() - evaluationStart;
    const existingArtifact = path.join(blindRoot, 'artifact');
    if (!await fileExists(existingArtifact)) await cp(frozen, existingArtifact, { recursive: true });
    if (!await fileExists(path.join(blindRoot, 'score.json'))) {
      await json(path.join(blindRoot, 'score.json'), { artifact_id: anonId, task_id: taskId, evaluation: { corePassed: evaluation.corePassed, coreScore: evaluation.coreScore, detailScore: evaluation.detailScore, machineScore: evaluation.machineScore, checks: evaluation.checks }, subjective: { maintainability_points: null, tests_docs_points: null, evidence: null }, status: 'awaiting_blind_review', artifact_path: 'artifact', recovery_status: 'partial_interrupted_attempt' });
    }
  }
  const entries = await readdir(privateRoot, { withFileTypes: true });
  const recoveredStatus = hasArtifact ? 'interrupted' : 'infrastructure_failure';
  await json(path.join(privateRoot, 'recovery.json'), { status: hasArtifact ? 'interrupted_finalized' : 'infrastructure_failure_finalized', reason: hasArtifact ? 'Invocation marker exists but no completed result was persisted when resume began.' : 'Invocation marker exists but no project or frozen artifact survived recovery.', invocation_started_at: invocation.invocation_started_at, recovered_at: new Date().toISOString(), replayed: false, artifact_provenance: !hasArtifact ? 'artifact unavailable; no score or quality claim' : arm === 'queen' && !hasPreReviewSnapshot ? 'uncertain project fallback; reviewer may have changed files, therefore role violation is recorded' : 'saved participant project or pre-review snapshot', retained_evidence_files: entries.filter((entry) => entry.isFile()).map((entry) => entry.name).filter((name) => !['recovery.json', 'result.json'].includes(name)) });
  const usageCost = priceUsage(usage.map((item) => ({ ...item, role: item.role || item.stage || (arm === 'solo' ? 'solo' : 'queen') })));
  const roleIntegrity = savedQueen?.roleIntegrity || savedStages?.role_integrity || { snapshotsAvailable: false, plannerEdited: null, reviewerEdited: null };
  await json(resultPath, {
    anonymous_id: anonId, task_id: taskId, repetition: rep, arm, status: recoveredStatus, elapsed_ms: null, evaluation_ms: evaluationMs, evaluation,
    final_acceptance: null, acceptance_pending_blind_review: true, recovery_status: 'partial_interrupted_attempt',
    artifact_provenance: arm === 'queen' && !hasPreReviewSnapshot ? 'uncertain project fallback' : 'saved participant project or pre-review snapshot',
    usage: safe(usage),
    stage_costs: Object.fromEntries(['planner', 'coder', 'reviewer', 'solo'].map((role) => [role, priceUsage(usage.filter((entry) => (entry.role || entry.stage) === role))])),
    cost: usageCost, handoffs: savedQueen?.handoffs || {}, handoff_delivery: savedQueen?.handoffDelivery || {}, reviewer: savedQueen?.reviewer || null,
    role_integrity: roleIntegrity, role_violation: arm === 'queen' && !hasPreReviewSnapshot ? true : null,
    fixture_policy_violation: evaluation ? hasFixturePolicyViolation(evaluation) : null, project_digest: hasArtifact ? await treeDigest(frozen) : null, visible_files: await visibleFiles(taskId), private_project: project, scored_project: hasArtifact ? frozen : null,
  });
  return recoveredStatus;
}

async function makeReferenceCheck() {
  const result = await verifyFixtures();
  const failed = !Array.isArray(result) || result.length !== TASK_IDS.length || result.some((row) => !row.starterCoreFailed || row.referencePassed !== true || row.referencePublicTestStatus !== 0);
  if (failed) throw new Error(`Fixture verification failed: ${JSON.stringify(result)}`);
  return result;
}

async function filesUnder(root) {
  const files = [];
  async function walk(base) {
    for (const entry of await readdir(base, { withFileTypes: true })) {
      const full = path.join(base, entry.name);
      if (entry.isDirectory()) await walk(full); else if (entry.isFile()) files.push(full);
    }
  }
  await walk(root); return files;
}

async function frozenInputs() {
  const paths = [path.join(repo, 'package.json'), path.join(repo, 'package-lock.json'), path.join(repo, 'src/service.js'), path.join(repo, 'src/proc.js'), path.join(repo, 'src/usage.js'), ...['agy', 'codex', 'opencode'].map((name) => path.join(repo, 'src/adapters', `${name}.js`)), path.join(dir, 'README.md'), path.join(dir, 'fixture.js'), path.join(dir, 'evaluate-one.mjs'), path.join(dir, 'accounting.js'), path.join(dir, 'pricing.json'), path.join(dir, 'runner.mjs'), path.join(dir, 'capture.mjs'), ...await filesUnder(path.join(dir, 'tasks')), ...await filesUnder(path.join(dir, 'references'))];
  const records = [];
  for (const file of [...new Set(paths)].sort()) records.push([path.relative(repo, file).split(path.sep).join('/'), sha(await readFile(file))]);
  return { files: records, hash: sha(JSON.stringify(records)) };
}

async function verifyFrozen(root) {
  const saved = await readJson(path.join(root, 'private', 'freeze.json'));
  const current = await frozenInputs();
  if (saved.hash !== current.hash) throw new Error('Frozen task specs, evaluator, prompts, and prices changed after preflight. Start a new run directory and preflight again.');
}

async function refreshHarnessFreeze(root) {
  const preflight = await readJson(path.join(root, 'preflight.json'));
  if (preflight.status !== 'passed' || preflight.paid_execution_probe !== 'passed') throw new Error('A successful existing paid preflight is required to refresh the harness freeze.');
  if (await fileExists(path.join(root, 'private', 'progress.json'))) throw new Error('Cannot refresh a run that has scored attempt progress. Preserve its results and use a new run directory.');
  const privateRoot = path.join(root, 'private');
  if ((await readdir(privateRoot, { withFileTypes: true })).some((entry) => entry.isDirectory() && /^R-[A-F0-9]+$/i.test(entry.name))) throw new Error('Cannot refresh a run with attempt artifacts, even without progress.json. Preserve its results and use a new run directory.');
  const previous = await readJson(path.join(privateRoot, 'freeze.json'));
  const current = await frozenInputs();
  const previousFiles = new Map(previous.files || []);
  const currentFiles = new Map(current.files || []);
  const paths = [...new Set([...previousFiles.keys(), ...currentFiles.keys()])].sort();
  const changed = paths.filter((file) => previousFiles.get(file) !== currentFiles.get(file));
  if (changed.length !== 1 || changed[0] !== 'benchmarks/quality/runner.mjs') throw new Error(`Freeze refresh only permits the benchmark runner to change; detected: ${changed.join(', ') || 'no changes'}`);
  const evidenceRoot = path.join(privateRoot, 'infrastructure-evidence');
  if (await fileExists(evidenceRoot)) throw new Error(`Infrastructure evidence already exists; inspect it before refreshing: ${evidenceRoot}`);
  await mkdir(evidenceRoot, { recursive: true });
  for (const file of ['manifest.json', 'mapping.json', 'freeze.json']) await cp(path.join(privateRoot, file), path.join(evidenceRoot, file));
  await json(path.join(evidenceRoot, 'refresh.json'), { recorded_at: new Date().toISOString(), reason: 'Harness-only fix for attempt assignment identity; existing paid preflight retained.', previous_freeze_hash: previous.hash, refreshed_freeze_hash: current.hash, changed_frozen_files: changed, preserved_setup: ['manifest.json', 'mapping.json'], scored_attempts_started: false });
  await json(path.join(evidenceRoot, 'attempt-start-failure.json'), { observed_error: 'TypeError: path argument was undefined at attempt() in benchmarks/quality/runner.mjs:279, called from runAll() at line 464.', evidence_source: 'run failure reported by benchmark operator', scored_attempts_started: false, recovery: 'Mapped anonymous_id to attempt anonId; no participant model launch occurred.' });
  await json(path.join(privateRoot, 'freeze.json'), current);
  return { previousHash: previous.hash, currentHash: current.hash, changed };
}

async function readCapturedPrompts(root) {
  const content = await readFile(path.join(root, 'prompts.jsonl'), 'utf8').catch(() => '');
  return content.trim() ? content.trim().split('\n').map((line) => {
    const entry = JSON.parse(line);
    return { ...entry, decoded_prompt: decodeCapturedPrompt(entry.name, entry.prompt) };
  }) : [];
}

export function decodeCapturedPrompt(name, wireInput) {
  if (name !== 'agy') return wireInput;
  const messages = [];
  for (const line of String(wireInput).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.event !== 'user') continue;
    const content = event.message?.content;
    if (typeof content === 'string') messages.push(content);
    else if (Array.isArray(content)) messages.push(content.map((part) => typeof part === 'string' ? part : part?.text || '').join(''));
  }
  return messages.length ? messages.join('\n') : wireInput;
}

async function fileExists(file) { return stat(file).then(() => true).catch(() => false); }

async function preflight(root, { confirm = false } = {}) {
  if (!confirm) throw new Error('Preflight executes paid real-model probes. Re-run with --confirm-paid-preflight.');
  const fixtureResults = await makeReferenceCheck();
  await mkdir(path.join(root, 'private'), { recursive: true });
  await json(path.join(root, 'private', 'freeze.json'), await frozenInputs());
  for (const tool of ['codex', 'agy', 'opencode']) if (!commandPath(tool)) throw new Error(`Required CLI is unavailable: ${tool}`);
  const catalogSpecs = [['codex', ['debug', 'models'], 'gpt-6.1-sol'], ['agy', ['models'], 'gemini-3.8-flash'], ['opencode', ['models'], 'opencode/muse-spark-1.3-contributor-free']];
  const catalogs = {}, cliVersions = {};
  for (const [tool, argv, expected] of catalogSpecs) {
    const result = await runProcess(commandPath(tool), argv, { cwd: root, timeout: 60_000 });
    if (result.code !== 0 || !result.stdout.includes(expected)) throw new Error(`${tool} model catalog did not confirm the required model ${expected}.`);
    catalogs[tool] = { required_model_found: true, selected_model: expected };
    const version = await runProcess(commandPath(tool), ['--version'], { cwd: root, timeout: 20_000 });
    if (version.code !== 0) throw new Error(`${tool} CLI version could not be verified.`);
    cliVersions[tool] = (version.stdout || version.stderr).trim().split(/\r?\n/)[0].slice(0, 200);
  }
  const flagChecks = [
    ['codex', ['exec', '--help'], ['--ignore-user-config', '--output-schema', '--config']],
    ['agy', ['--help'], ['--disable-slash-commands']],
    ['opencode', ['run', '--help'], ['--pure']],
  ];
  const capabilities = {};
  for (const [tool, argv, required] of flagChecks) {
    const result = await runProcess(commandPath(tool), argv, { cwd: root, timeout: 30_000 });
    const missing = required.filter((flag) => !result.stdout.includes(flag) && !result.stderr.includes(flag));
    if (result.code !== 0 || missing.length) throw new Error(`${tool} lacks required isolated noninteractive flags: ${missing.join(', ')}`);
    capabilities[tool] = { verified_flags: required };
  }
  const wrappers = await createWrappers(root);
  const probeDir = path.join(root, 'private', 'probe-project'); await mkdir(probeDir, { recursive: true });
  await writeFile(path.join(probeDir, 'README.md'), 'Probe project.\n');
  const probeOrder = 'Read README.md, create PROBE.txt with its exact contents, then read PROBE.txt back and include its contents in your structured result. Preserve README.md. This is a runtime and result-channel check only.';
  const solo = await directCodex(probeDir, probeOrder, path.join(root, 'private', 'probe-solo'));
  if (!solo.success || (await readFile(path.join(probeDir, 'PROBE.txt'), 'utf8').catch(() => '')) !== 'Probe project.\n') throw new Error(`Direct Codex structured probe failed: ${solo.error || 'expected artifact missing'}`);
  const queenRoot = path.join(root, 'private', 'probe-queen');
  const queenProject = path.join(queenRoot, 'project'); await mkdir(queenProject, { recursive: true });
  await writeFile(path.join(queenProject, 'README.md'), 'Probe project.\n');
  const queen = await runQueenAttempt(queenProject, probeOrder, queenRoot, wrappers, Date.now() + 10 * 60_000);
  const nodes = queen.job?.node_runs || [];
  const exact = nodes.length === 3 && nodes[0].model === 'gpt-6.1-sol' && nodes[0].effort === 'medium'
    && nodes[1].model === 'gemini-3.8-flash-high'
    && nodes[2].model === 'opencode/muse-spark-1.3-contributor-free' && (nodes[2].variant || nodes[2].effort) === 'xhigh';
  const prompts = await readCapturedPrompts(path.join(root, 'private', 'probe-queen'));
  const coderPrompt = prompts.find((entry) => entry.name === 'agy')?.decoded_prompt || '';
  const handoffDelivered = Boolean(queen.handoffs.planner && coderPrompt.includes(queen.handoffs.planner));
  const resultsStructured = nodes.length === 3 && nodes.every((node) => node.status === 'succeeded' && typeof node.result === 'string' && node.result.trim());
  const reviewerPrompt = prompts.find((entry) => entry.name === 'opencode')?.decoded_prompt || '';
  const immediateHandoffOnly = Boolean(queen.handoffs.coder && reviewerPrompt.includes(queen.handoffs.coder) && !reviewerPrompt.includes(queen.handoffs.planner));
  const probeCreated = (await readFile(path.join(queenProject, 'PROBE.txt'), 'utf8').catch(() => '')) === 'Probe project.\n';
  const rolesClean = queen.roleIntegrity.snapshotsAvailable && !queen.roleIntegrity.plannerEdited && !queen.roleIntegrity.reviewerEdited;
  if (queen.status !== 'succeeded' || !exact || !handoffDelivered || !immediateHandoffOnly || !resultsStructured || !probeCreated || !rolesClean) {
    throw new Error(`Queen probe failed: ${JSON.stringify({ status: queen.status, exact, handoffDelivered, immediateHandoffOnly, resultsStructured, probeCreated, rolesClean })}`);
  }
  const checks = { status: 'passed', paid_execution_probe: 'passed', requested: ['gpt-6.1-sol/medium', 'gemini-3.8-flash-high', 'opencode/muse-spark-1.3-contributor-free/xhigh'], catalogs, cli_versions: cliVersions, capabilities, direct_codex_structured_result: true, queen_models_and_efforts_exact: true, noninteractive_execution: true, structured_results: true, immediate_handoffs_only: true, planner_and_reviewer_read_only: true, smoke_usage: queen.usage, fixture_results: fixtureResults, limitations: ['Benchmark prompts disable delegation, web research, MCP and external skills at the task-policy level. Codex ignores user configuration and disables configured web/MCP/multi-agent features; AGY/OpenCode preserve their authenticated CLI profiles and are checked for role violations. No universal OS-level filesystem sandbox is imposed on the read-only roles.'], timestamp: new Date().toISOString() };
  await json(path.join(root, 'preflight.json'), checks);
  process.stdout.write(`Paid model probes passed; the 18-run suite is ready. Pricing snapshot ${pricing.snapshot_date}.\n`);
  process.stdout.write(`Use QUALITY_RUN_DIR=${root} for the scored run.\n`);
  return checks;
}

function expectedManifest(root) {
  return { benchmark: 'quality-per-api-equivalent-dollar', repetitions: 3, tasks: TASK_IDS, models: { solo: 'gpt-6.1-sol/medium', planner: 'gpt-6.1-sol/medium', coder: 'gemini-3.8-flash-high', reviewer: 'opencode/muse-spark-1.3-contributor-free/xhigh' }, timeout_per_attempt_ms: timeoutMs, sequence: 'sequential', storage_root: root, checkpoint_schema: 1 };
}

function validateResumeManifest(manifest, root) {
  const expected = expectedManifest(root);
  for (const [key, value] of Object.entries(expected)) if (JSON.stringify(manifest?.[key]) !== JSON.stringify(value)) throw new Error(`Resume manifest mismatch at ${key}; this run cannot be resumed with the current benchmark configuration.`);
}

async function checkSuccessfulPreflight(root) {
  const preflight = await readJson(path.join(root, 'preflight.json')).catch(() => null);
  if (preflight?.status !== 'passed' || preflight.paid_execution_probe !== 'passed') throw new Error(`A successful paid preflight is required at ${path.join(root, 'preflight.json')}.`);
  await verifyFrozen(root);
}

async function writeScoreSheet(root, assignments) {
  const scorePath = path.join(root, 'blind', 'score-sheet.json');
  if (await fileExists(scorePath)) return;
  const scores = Object.fromEntries(assignments.map(({ anonymous_id }) => [anonymous_id, { maintainability_points: null, tests_docs_points: null, evidence: '', handoff_fidelity: { omitted_requirements: [], lost_discoveries: [], unsupported_claims: [], resulting_defects: [] }, reviewer_quality: { true_positives: [], false_positives: [], missed_defects: [] }, audit_complete: false }]));
  const pending = await readJson(path.join(root, 'blind', 'pending-human-scores.json')).catch(() => null);
  for (const [id, score] of Object.entries(pending?.scored_artifacts || {})) if (scores[id]) scores[id] = { ...scores[id], ...score, handoff_fidelity: score.handoff_fidelity || scores[id].handoff_fidelity, reviewer_quality: score.reviewer_quality || scores[id].reviewer_quality };
  await json(scorePath, { instructions: 'Blindly score each artifact: maintainability 0–10 and tests/documentation 0–10. Record handoff/reviewer findings separately using evidence. Do not inspect private/ or ask for model/arm identity. The implementation artifact may incidentally contain model or workflow clues; if found, record that blinding was compromised and do not infer missing identity from private files.', scores });
}

export async function runAssignments(root, assignments, wrappers = {}) {
  const checkpointPath = path.join(root, 'private', 'progress.json');
  const completed = new Set();
  if (!await fileExists(checkpointPath)) await writeCheckpoint(root, []);
  for (const item of assignments) {
    const result = await readJson(path.join(root, 'private', item.anonymous_id, 'result.json')).catch(() => null);
    if (result?.anonymous_id === item.anonymous_id) completed.add(item.anonymous_id);
  }
  for (const item of assignments) {
    const privateRoot = path.join(root, 'private', item.anonymous_id);
    const recovery = classifyAttemptRecovery({ hasResult: await fileExists(path.join(privateRoot, 'result.json')), hasInvocation: await fileExists(path.join(privateRoot, 'invocation.json')) });
    let status;
    if (recovery === 'complete') {
      const result = await readJson(path.join(privateRoot, 'result.json'));
      if (result.anonymous_id !== item.anonymous_id || result.task_id !== item.taskId || result.repetition !== item.rep || result.arm !== item.arm) throw new Error(`Persisted result does not match assignment ${item.anonymous_id}; preserving it and stopping.`);
      status = result.status;
    } else if (recovery === 'interrupted') status = await finalizeInterruptedAttempt(root, item);
    else status = (await attempt({ root, ...normalizeAttemptAssignment(item), wrappers })).status;
    completed.add(item.anonymous_id);
    await writeCheckpoint(root, assignments.filter((assignment) => completed.has(assignment.anonymous_id)).map((assignment) => assignment.anonymous_id), { last_completed_id: item.anonymous_id, last_status: status });
    process.stdout.write(`Checkpointed ${completed.size}/18 attempts (${status}).\n`);
  }
  await writeScoreSheet(root, assignments);
  process.stdout.write('Eighteen assignments are checkpointed. Blind artifacts and score sheet are available; no arm, model, or price data was printed.\n');
}

async function runAll(root, confirm, resume = false) {
  if (!confirm) throw new Error(`${resume ? 'Resuming' : 'Running'} a quality suite can launch real model calls. Pass --confirm-real-runs to continue.`);
  await makeReferenceCheck();
  await checkSuccessfulPreflight(root);
  const manifestPath = path.join(root, 'private', 'manifest.json');
  const mappingPath = path.join(root, 'private', 'mapping.json');
  let assignments;
  if (resume) {
    const manifest = await readJson(manifestPath).catch(() => null);
    if (!manifest) throw new Error(`Resume state is missing ${manifestPath}; this run was not checkpointed by a resumable runner.`);
    validateResumeManifest(manifest, root);
    assignments = validateAttemptAssignments(await readJson(mappingPath).catch(() => null));
  } else {
    if (await fileExists(manifestPath) || await fileExists(mappingPath) || await fileExists(path.join(root, 'private', 'progress.json'))) throw new Error('This run already has assignment state. Use `resume <run-dir>` to continue it; the mapping will not be replaced.');
    const manifest = { ...expectedManifest(root), created_at: new Date().toISOString(), pricing_snapshot: pricing.snapshot_date };
    assignments = buildAttemptPlan().map((item) => ({ anonymous_id: `R-${randomBytes(4).toString('hex').toUpperCase()}`, ...item }));
    await json(manifestPath, manifest);
    await json(mappingPath, assignments);
  }
  const wrappers = await createWrappers(root);
  await runAssignments(root, assignments, wrappers);
}

export function assessRoleIntegrity(beforePlanner, afterPlanner, beforeReviewer, afterReviewer, { completed = false } = {}) {
  const snapshotsAvailable = Boolean(beforePlanner && afterPlanner && beforeReviewer && afterReviewer);
  const plannerEdited = Boolean(beforePlanner && afterPlanner && beforePlanner !== afterPlanner);
  const reviewerEdited = Boolean(beforeReviewer && afterReviewer && beforeReviewer !== afterReviewer);
  return { snapshotsAvailable, plannerEdited, reviewerEdited, violation: plannerEdited || reviewerEdited || (completed && !snapshotsAvailable) };
}

export function attemptAcceptable({ status, corePassed, score, roleViolation = false, fixturePolicyViolation = false }) {
  return status === 'succeeded' && corePassed === true && Number.isFinite(score) && score >= 85 && !roleViolation && !fixturePolicyViolation;
}

export function hasFixturePolicyViolation(evaluation) {
  return evaluation?.checks?.find((check) => check.id === 'PROTECTED')?.passed !== true;
}

export function frozenInputsMatch(expected, actual) { return Boolean(expected?.hash && actual?.hash && expected.hash === actual.hash); }

export function aggregateInterval(rows, field) {
  const values = rows.map((row) => row.cost?.[field]).filter(Boolean);
  if (values.length !== rows.length || values.some((value) => !Number.isFinite(value.min) || !Number.isFinite(value.max))) return null;
  return { min: values.reduce((sum, value) => sum + value.min, 0), max: values.reduce((sum, value) => sum + value.max, 0), complete: values.every((value) => value.complete !== false) };
}

export function qualifyTask({ solo, queen }) {
  const median = (list) => list.map((row) => row.score).sort((a, b) => a - b)[Math.floor(list.length / 2)];
  if (solo.length !== 3 || queen.length !== 3) return { win: false, reason: 'incomplete repetitions' };
  const soloMedian = median(solo), queenMedian = median(queen);
  if (!queen.every((row) => row.acceptable === true)) return { win: false, reason: 'Queen did not produce three acceptable completions', soloMedian, queenMedian };
  if (queenMedian < soloMedian - 3) return { win: false, reason: 'Queen median score was more than three points below solo', soloMedian, queenMedian };
  const soloCost = aggregateInterval(solo, 'standard_api_equivalent_usd');
  const queenCost = aggregateInterval(queen, 'standard_api_equivalent_usd');
  if (!soloCost || !queenCost) return { win: false, reason: 'API-equivalent cost inconclusive', soloMedian, queenMedian };
  if (queenCost.max < soloCost.min) return { win: true, reason: 'Queen cost interval is lower', soloMedian, queenMedian, soloCost, queenCost };
  if (queenCost.min > soloCost.max) return { win: false, reason: 'Queen cost interval is higher', soloMedian, queenMedian, soloCost, queenCost };
  return { win: false, reason: 'API-equivalent cost ranges overlap', soloMedian, queenMedian, soloCost, queenCost };
}

async function renderReport(root) {
  const mapping = await readJson(path.join(root, 'private', 'mapping.json'));
  const scores = await readJson(path.join(root, 'blind', 'score-sheet.json')).catch(() => ({ scores: {} }));
  const rows = [];
  for (const map of mapping) {
    const result = await readJson(path.join(root, 'private', map.anonymous_id, 'result.json'));
    const human = scores.scores?.[map.anonymous_id] || {};
    const score = Number.isFinite(result.evaluation?.machineScore) ? result.evaluation.machineScore + (human.maintainability_points ?? 0) + (human.tests_docs_points ?? 0) : Number.NaN;
    const roleViolation = Boolean(result.role_violation);
    const fixturePolicyViolation = result.fixture_policy_violation === true || hasFixturePolicyViolation(result.evaluation);
    rows.push({ ...result, human, score, fixture_policy_violation: fixturePolicyViolation, acceptable: attemptAcceptable({ status: result.status, corePassed: result.evaluation?.corePassed, score, roleViolation, fixturePolicyViolation }) });
  }
  const scoreValid = rows.length === 18 && rows.every((row) => Number.isFinite(row.human.maintainability_points) && row.human.maintainability_points >= 0 && row.human.maintainability_points <= 10 && Number.isFinite(row.human.tests_docs_points) && row.human.tests_docs_points >= 0 && row.human.tests_docs_points <= 10 && row.human.audit_complete === true && row.human.handoff_fidelity && row.human.reviewer_quality);
  if (!scoreValid) throw new Error(`Blind scores and qualitative audit must be complete for all 18 attempts before unblinding. See ${path.join(root, 'blind', 'score-sheet.json')}`);
  const arms = ['solo', 'queen'];
  const summary = Object.fromEntries(arms.map((arm) => {
    const selected = rows.filter((row) => row.arm === arm);
    const durations = selected.map((row) => row.elapsed_ms).filter(Number.isFinite).sort((a, b) => a - b);
    const evalDurations = selected.map((row) => row.evaluation_ms).filter(Number.isFinite).sort((a, b) => a - b);
    const scoreValues = selected.map((row) => row.score).filter(Number.isFinite).sort((a, b) => a - b);
    const apiCost = aggregateInterval(selected, 'standard_api_equivalent_usd');
    const contributorCost = aggregateInterval(selected, 'contributor_equivalent_usd');
    const actualCosts = selected.map((row) => row.cost?.actual_provider_reported_usd).filter(Boolean);
    const successes = selected.filter((row) => row.acceptable).length;
    return [arm, { attempts: selected.length, acceptable: successes, pass_rate: selected.length ? selected.filter((row) => row.evaluation?.corePassed === true).length / selected.length : null, median_score: scoreValues.length ? scoreValues[scoreValues.length >> 1] : null, min_score: scoreValues[0] ?? null, max_score: scoreValues.at(-1) ?? null, elapsed_ms: durations.length ? { min: durations[0], median: durations[durations.length >> 1], max: durations.at(-1) } : null, evaluation_overhead_ms: evalDurations.length ? { min: evalDurations[0], median: evalDurations[evalDurations.length >> 1], max: evalDurations.at(-1) } : null, standard_api_equivalent_usd: apiCost, contributor_equivalent_usd: contributorCost, actual_provider_reported_usd: actualCosts.length === selected.length && actualCosts.every((cost) => cost.complete) ? { amount: actualCosts.reduce((sum, cost) => sum + cost.amount, 0), records: actualCosts.reduce((sum, cost) => sum + cost.records, 0), complete: true } : null, cost_per_acceptable_completion: apiCost && successes ? { min: apiCost.min / successes, max: apiCost.max / successes, complete: apiCost.complete } : null }];
  }));
  const queenWins = TASK_IDS.map((taskId) => {
    const solo = rows.filter((row) => row.task_id === taskId && row.arm === 'solo');
    const queen = rows.filter((row) => row.task_id === taskId && row.arm === 'queen');
    const decision = qualifyTask({ solo: solo.map((row) => ({ score: row.score, acceptable: row.acceptable, cost: row.cost })), queen: queen.map((row) => ({ score: row.score, acceptable: row.acceptable, cost: row.cost })) });
    return { task_id: taskId, ...decision };
  });
  const data = { generated_at: new Date().toISOString(), pricing_snapshot: pricing.snapshot_date, pricing_sources: pricing.sources, scoring_complete: scoreValid, scoring: 'core 60 + detailed behavior/compatibility 20 + blinded human maintainability 10 + tests/documentation 10; minimum 85 and all core requirements pass', summary, task_results: queenWins, attempts: rows.map((row) => ({ anonymous_id: row.anonymous_id, task_id: row.task_id, repetition: row.repetition, configuration: row.arm, status: row.status, recovery_status: row.recovery_status || null, artifact_provenance: row.artifact_provenance || null, infrastructure_failure: row.status === 'infrastructure_failure' ? row.status : null, elapsed_ms: row.elapsed_ms, evaluation_ms: row.evaluation_ms, machine_score: row.evaluation?.machineScore ?? null, human_score: row.human.maintainability_points + row.human.tests_docs_points, total_score: Number.isFinite(row.score) ? row.score : null, core_passed: row.evaluation?.corePassed ?? null, acceptable: row.acceptable, cost: row.cost, stage_costs: row.stage_costs, role_integrity: row.role_integrity, role_violation: row.role_violation, fixture_policy_violation: row.fixture_policy_violation, usage_evidence: row.usage, handoff_delivery: row.handoff_delivery, handoff_fidelity: row.human.handoff_fidelity, reviewer_quality: row.human.reviewer_quality, supplemental_spec_findings: row.human.supplemental_spec_findings || [] })), handoff_and_review_analysis: rows.map((row) => ({ anonymous_id: row.anonymous_id, planner_handoff: row.handoffs?.planner || null, coder_handoff: row.handoffs?.coder || null, reviewer_report: row.reviewer?.result || null, handoff_fidelity: row.human.handoff_fidelity, reviewer_quality: row.human.reviewer_quality, supplemental_spec_findings: row.human.supplemental_spec_findings || [], role_integrity: row.role_integrity })), attempt_counts: rows.length, pilot_note: 'Three repetitions per arm are a pilot, not proof of broad statistical superiority.' };
  await json(path.join(root, 'report.json'), data);
  const amount = (value) => value ? value.min === value.max ? `$${value.min.toFixed(4)}` : `$${value.min.toFixed(4)}–$${value.max.toFixed(4)}` : 'inconclusive';
  const count = (values) => Array.isArray(values) ? values.length : 'not audited';
  const markdown = [`# Quality per API-equivalent dollar`, '', `Generated ${data.generated_at}; pricing snapshot ${pricing.snapshot_date}.`, '', `| Configuration | Attempts | Core pass rate | Median score | Elapsed min / median / max | Standard API-equivalent USD | Contributor equivalent USD | Acceptable completions | Cost per acceptable |`, `|---|---:|---:|---:|---|---:|---:|---:|---:|`, ...arms.map((arm) => { const row = summary[arm]; const duration = row.elapsed_ms ? `${row.elapsed_ms.min}/${row.elapsed_ms.median}/${row.elapsed_ms.max} ms` : '—'; return `| ${arm} | ${row.attempts} | ${row.pass_rate === null ? '—' : `${(row.pass_rate * 100).toFixed(0)}%`} | ${row.median_score ?? 'pending'} | ${duration} | ${amount(row.standard_api_equivalent_usd)} | ${amount(row.contributor_equivalent_usd)} | ${row.acceptable} | ${amount(row.cost_per_acceptable_completion)} |`; }), '', 'Evaluation overhead is measured separately and excluded from participant elapsed time. Actual provider charges appear separately in `report.json` only when coverage is complete.', '', '## Per-task workflow result', '', ...queenWins.map((row) => `- ${row.task_id}: ${row.workflow_win ? 'workflow win' : row.reason}`), '', '## Handoff and review audit', '', ...rows.filter((row) => row.arm === 'queen').map((row) => `- ${row.anonymous_id}: handoff omissions ${count(row.human.handoff_fidelity.omitted_requirements)}, lost discoveries ${count(row.human.handoff_fidelity.lost_discoveries)}, unsupported claims ${count(row.human.handoff_fidelity.unsupported_claims)}, resulting defects ${count(row.human.handoff_fidelity.resulting_defects)}; reviewer true positives ${count(row.human.reviewer_quality.true_positives)}, false positives ${count(row.human.reviewer_quality.false_positives)}, missed defects ${count(row.human.reviewer_quality.missed_defects)}.`), '', 'Per-attempt usage evidence, incomplete categories, role checks, and pricing provenance are in `report.json`.', 'Three repetitions per arm are a pilot and do not establish broad statistical superiority.', ''];
  await writeFile(path.join(root, 'report.md'), markdown.join('\n'));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const root = path.resolve(process.env.QUALITY_RUN_DIR || defaultRunRoot());
  if (command === 'verify') {
    const result = await makeReferenceCheck(); process.stdout.write(`Fixture verification passed: ${JSON.stringify(result)}\n`); return;
  }
  if (command === 'preflight') { await mkdir(root, { recursive: true }); await preflight(root, { confirm: args.includes('--confirm-paid-preflight') }); return; }
  if (command === 'refresh-freeze') { const runRoot = path.resolve(args[0] || root); const result = await refreshHarnessFreeze(runRoot); process.stdout.write(`Harness freeze refreshed: ${JSON.stringify(result)}\n`); return; }
  if (command === 'run' || command === 'resume') {
    const requestedRoot = command === 'resume' ? (args.find((arg) => !arg.startsWith('--')) || process.env.QUALITY_RUN_DIR) : root;
    if (!requestedRoot) throw new Error('Resume requires an existing run directory: `resume <run-dir> --confirm-real-runs`.');
    const runRoot = path.resolve(requestedRoot);
    await mkdir(runRoot, { recursive: true });
    const releaseLock = await acquireRunLock(runRoot);
    try { await runAll(runRoot, args.includes('--confirm-real-runs'), command === 'resume'); }
    finally { await releaseLock(); }
    return;
  }
  if (command === 'report') { const runRoot = path.resolve(args[0] || root); await renderReport(runRoot); process.stdout.write(`Report updated in ${runRoot}\n`); return; }
  process.stderr.write('Usage: node benchmarks/quality/runner.mjs verify|preflight --confirm-paid-preflight|run --confirm-real-runs|resume <run-dir> --confirm-real-runs|refresh-freeze <run-dir>|report <run-dir>\n'); process.exitCode = 2;
}

attempt.done = 0;
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`${error.stack || error.message}\n`); process.exitCode = 1; });
}
