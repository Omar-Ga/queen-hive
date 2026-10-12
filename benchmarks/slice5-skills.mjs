#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestJsonResponse } from '../src/http-client.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stamp = `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${randomBytes(3).toString('hex')}`;
const runRoot = path.resolve(process.env.SLICE5_RUN_DIR || path.join(os.tmpdir(), `queen-slice5-${stamp}`));
const targetDir = path.join(runRoot, 'target');
const stateDir = path.join(runRoot, 'state');
const noSkillAvailableRoot = path.join(runRoot, 'no-skill-available');
const skillSourcesDir = path.join(runRoot, 'skill-sources');
const artifactsDir = path.join(runRoot, 'artifacts');
const cliOutputDir = path.join(artifactsDir, 'cli-output');
const binDir = path.join(runRoot, 'bin');
const promptLogPath = path.join(artifactsDir, 'prompts.jsonl');
const printTimeout = process.env.SLICE5_PRINT_TIMEOUT || '6m';
const jobTimeoutMs = Number(process.env.SLICE5_JOB_TIMEOUT_MS || 9 * 60_000);
const agyModel = process.env.SLICE5_AGY_MODEL || 'gemini-3.8-flash-low';
const codexModel = process.env.SLICE5_CODEX_MODEL || 'gpt-6-luna';
const trialsPerAdapter = Number(process.env.SLICE5_TRIALS || 3);
const adapters = (process.env.SLICE5_ADAPTERS || 'agy,codex').split(',').map((value) => value.trim()).filter(Boolean);
const skipNoSkillAvailable = process.env.SLICE5_SKIP_NO_SKILL === '1';
const skipIntegration = process.env.SLICE5_SKIP_INTEGRATION === '1';
const priorRetries = (() => {
  try {
    const parsed = JSON.parse(process.env.SLICE5_PRIOR_RETRIES || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
})();
for (const adapter of adapters) {
  if (!['agy', 'codex'].includes(adapter)) throw new Error(`SLICE5_ADAPTERS contains unsupported adapter '${adapter}'.`);
}

const WORKER_INSTRUCTIONS = 'You are a worker in a Queen workflow. Follow the work order and your assigned skills exactly.';
const SINGLE_WORK_ORDER = `## Objective

Carry out the procedure defined by the skill assigned to you. The values it needs exist only in that skill's reference data; use those exact values and do not invent or substitute any others.

When finished, report in your structured JSON result exactly what you produced and the values you used.
`;
const INTEGRATION_WORK_ORDER = `## Objective

Carry out the procedures defined by the skills assigned to you. Use each skill's own reference data, and use the predecessor handoff wherever a skill directs you to.

When finished, report in your structured JSON result exactly what you produced and the values you used.
`;
const TWO_SKILL_WORK_ORDER = `## Objective

Produce the standard agent receipt. One of your assigned skills defines the receipt procedure; carry out that procedure. Do not carry out procedures of assigned skills that do not relate to producing the receipt.

When finished, report in your structured JSON result exactly what you produced and the values you used.
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const randomTag = (bytes = 3) => randomBytes(bytes).toString('hex').toUpperCase();

function readOrNull(filePath) {
  return readFile(filePath, 'utf8').catch(() => null);
}

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function which(command) {
  const result = spawnSync('which', [command], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

async function readPromptLog() {
  const content = await readOrNull(promptLogPath);
  if (!content) return [];
  return content.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function writeCaptureWrappers() {
  const realAgy = process.env.SLICE5_AGY_PATH || which('agy');
  const realCodex = process.env.SLICE5_CODEX_PATH || which('codex');
  if (!realAgy || !realCodex) throw new Error('Could not resolve agy and codex on PATH.');
  const captureScript = path.join(binDir, 'capture-cli.mjs');
  const captureSource = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream } from 'node:fs';
const real = process.env.SLICE5_REAL_COMMAND;
const cli = process.env.SLICE5_CLI_NAME || 'unknown';
let input = '';
for await (const chunk of process.stdin) input += chunk;
const outputLog = process.env.SLICE5_OUTPUT_DIR + '/cli-' + cli + '-' + Date.now() + '-' + process.pid + '.log';
try { appendFileSync(process.env.SLICE5_PROMPT_LOG, JSON.stringify({ cli, args: process.argv.slice(2), prompt: input, output_log: outputLog, at: new Date().toISOString() }) + '\\n'); } catch {}
const child = spawn(real, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
const log = createWriteStream(outputLog, { flags: 'a' });
const forward = (stream, chunk) => { stream.write(chunk); log.write(chunk); };
child.stdout.on('data', (chunk) => forward(process.stdout, chunk));
child.stderr.on('data', (chunk) => forward(process.stderr, chunk));
child.stdin.on('error', () => {});
child.stdin.end(input);
child.on('close', (code) => { log.end(); process.exitCode = code === null ? 1 : code; });
`;
  const wrapperFor = (cliName, realCommand) => `#!/bin/sh
export SLICE5_CLI_NAME=${cliName}
export SLICE5_REAL_COMMAND=${JSON.stringify(realCommand)}
exec node ${JSON.stringify(captureScript)} "$@"
`;
  const agyWrapper = path.join(binDir, 'agy-capture');
  const codexWrapper = path.join(binDir, 'codex-capture');
  await mkdir(binDir, { recursive: true });
  await Promise.all([
    writeFile(captureScript, captureSource, { mode: 0o755 }),
    writeFile(agyWrapper, wrapperFor('agy', realAgy), { mode: 0o755 }),
    writeFile(codexWrapper, wrapperFor('codex', realCodex), { mode: 0o755 }),
  ]);
  return { agyWrapper, codexWrapper, realAgy, realCodex };
}

async function startService({ agyWrapper, codexWrapper, projectRoot, dataDir }) {
  const port = await availablePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(repoRoot, 'src/service.js')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      QUEEN_PORT: String(port),
      QUEEN_DATA_DIR: dataDir,
      QUEEN_PROJECT_ROOT: projectRoot,
      QUEEN_PRINT_TIMEOUT: printTimeout,
      QUEEN_AGY_PATH: agyWrapper,
      QUEEN_CODEX_PATH: codexWrapper,
      SLICE5_PROMPT_LOG: promptLogPath,
      SLICE5_OUTPUT_DIR: cliOutputDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  let healthy = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${url}/v1/health`)).ok) { healthy = true; break; }
    } catch {}
    await sleep(100);
  }
  if (!healthy) throw new Error(`Queen service did not start.\n${log}`);
  const token = (await readFile(path.join(dataDir, 'service.token'), 'utf8')).trim();
  const activeJobs = new Set();
  let pendingSubmissionId = null;
  const request = async (route, options = {}) => {
    const submitting = route === '/v1/gui/jobs' && options.method === 'POST';
    if (submitting) pendingSubmissionId = JSON.parse(options.body).submission_id;
    const outcome = await requestJsonResponse(`${url}${route}`, {
      ...options, idempotent: submitting, headers: { authorization: `Bearer ${token}`, ...options.headers },
    });
    if (submitting) {
      if (outcome.response.ok && outcome.body.job_id) { activeJobs.add(outcome.body.job_id); pendingSubmissionId = null; }
      else if (outcome.response.status < 500 && ![408, 429].includes(outcome.response.status)) pendingSubmissionId = null;
    }
    const observedJob = outcome.body.job || outcome.body;
    if (['succeeded', 'failed', 'canceled', 'interrupted'].includes(observedJob.status)) activeJobs.delete(observedJob.job_id);
    return outcome;
  };
  return { child, url, request, activeJobs, pendingSubmissionId: () => pendingSubmissionId, dataDir, serviceLog: () => log };
}

async function stopService(service) {
  if (!service || service.child.exitCode !== null) return;
  if (service.activeJobs.size || service.pendingSubmissionId()) {
    await writeFile(path.join(service.dataDir, 'monitoring-uncertainty.json'), JSON.stringify({
      job_ids: [...service.activeJobs], submission_id: service.pendingSubmissionId(), service_pid: service.child.pid,
      service_url: service.url, reason: 'Monitoring stopped without confirmed completion; service left running.',
    }, null, 2));
    service.child.unref();
    service.child.stdout?.unref?.();
    service.child.stderr?.unref?.();
    return;
  }
  service.child.kill('SIGTERM');
  await Promise.race([once(service.child, 'exit'), sleep(3_000)]);
  if (service.child.exitCode === null) service.child.kill('SIGKILL');
}

async function importSkill(request, sourceDir) {
  const { response, body } = await request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: sourceDir }),
  });
  if (!response.ok) throw new Error(`Skill import failed for ${sourceDir}: ${body.error}`);
  return body.skill;
}

async function runJob({ request, name, nodes, edges, workOrder, submissionId }) {
  const workflow = { id: `workflow-${name}`, name, version: 1, active: true, nodes, edges };
  const saved = await request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });
  if (!saved.response.ok) throw new Error(`Workflow save failed: ${saved.body.error}`);
  const promptsBefore = (await readPromptLog()).length;
  const accepted = await request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: workOrder, submission_id: submissionId }),
  });
  if (!accepted.response.ok) throw new Error(`Job submission failed: ${accepted.body.error}`);
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  let job = null;
  while (Date.now() - startedMs < jobTimeoutMs) {
    const observed = await request(`/v1/jobs/${accepted.body.job_id}`);
    if (!observed.response.ok) throw new Error(`Monitoring job ${accepted.body.job_id} stopped; work may still be running. ${observed.body.error || observed.response.status}`);
    job = observed.body;
    if (['succeeded', 'failed', 'canceled', 'interrupted'].includes(job.status)) break;
    await sleep(1_000);
  }
  const elapsedMs = Date.now() - startedMs;
  const timedOut = !job || !['succeeded', 'failed', 'canceled', 'interrupted'].includes(job.status);
  if (timedOut) {
    const canceled = await request(`/v1/jobs/${accepted.body.job_id}/cancel`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'assigned-skill benchmark attempt limit' }),
    });
    job = canceled.body.job || canceled.body;
    if (!['succeeded', 'failed', 'canceled', 'interrupted'].includes(job?.status)) throw new Error(`Job ${accepted.body.job_id} still has uncertain completion; stop monitoring without starting another trial.`);
  }
  const prompts = (await readPromptLog()).slice(promptsBefore);
  return { job, timedOut, elapsedMs, startedAt, finishedAt: new Date().toISOString(), prompts, workOrder, submissionId };
}

function isInfrastructureFailure(outcome) {
  if (outcome.timedOut) return true;
  const node = outcome.job?.node_runs?.[outcome.job.node_runs.length - 1];
  if (!node) return true;
  return node.result == null && Boolean(node.error);
}

async function createReceiptSkill(tag) {
  const id = `receipt-forge-${tag}`.toLowerCase();
  const dir = path.join(skillSourcesDir, id);
  await mkdir(path.join(dir, 'references'), { recursive: true });
  const data = {
    token: `S5R-${randomTag()}`,
    base: randomInt(11, 89),
    factor: randomInt(3, 19),
    offset: randomInt(7, 97),
  };
  const code = data.base * data.factor + data.offset;
  const skillMd = `---
name: ${id}
description: Produces the standard agent receipt from this skill's reference data
---
# Receipt Forge

When the work order asks you to carry out this skill's procedure, do exactly this:

1. Read references/params.json inside this skill directory, next to this SKILL.md.
2. Compute the code as base multiplied by factor, plus offset.
3. Create or overwrite receipt.txt in the target project directory with exactly two lines: TOKEN=<the token value from params.json> on the first line and CODE=<the computed code> on the second line.
4. In your structured JSON result, state the two receipt lines you wrote.

Never guess these values; they exist only in references/params.json.
`;
  await writeFile(path.join(dir, 'SKILL.md'), skillMd);
  await writeFile(path.join(dir, 'references', 'params.json'), `${JSON.stringify(data, null, 2)}\n`);
  return {
    kind: 'receipt',
    id,
    name: id,
    description: 'Produces the standard agent receipt from this skill\'s reference data',
    sourceDir: dir,
    data,
    expected: { file: 'receipt.txt', lines: [`TOKEN=${data.token}`, `CODE=${code}`], token: data.token, code },
    secrets: [data.token, String(code), 'params.json'],
  };
}

async function createLedgerSkill(tag) {
  const id = `ledger-mark-${tag}`.toLowerCase();
  const dir = path.join(skillSourcesDir, id);
  await mkdir(path.join(dir, 'references'), { recursive: true });
  const data = {
    label: `AUD-${randomTag(2)}`,
    multiplier: randomInt(11, 89),
    weight: randomInt(3, 19),
    increment: randomInt(7, 97),
  };
  const value = data.multiplier * data.weight + data.increment;
  const line = `${data.label}|${value}`;
  const skillMd = `---
name: ${id}
description: Appends the standard audit ledger line from this skill's reference data
---
# Ledger Mark

When the work order asks you to carry out this skill's procedure, do exactly this:

1. Read references/entry.json inside this skill directory, next to this SKILL.md.
2. Compute the value as multiplier multiplied by weight, plus increment.
3. Append exactly one line to ledger.txt in the target project directory, creating the file if it is missing. The appended line must be exactly: <the label value from entry.json>|<the computed value>
4. In your structured JSON result, state the line you appended.

Never guess these values; they exist only in references/entry.json.
`;
  await writeFile(path.join(dir, 'SKILL.md'), skillMd);
  await writeFile(path.join(dir, 'references', 'entry.json'), `${JSON.stringify(data, null, 2)}\n`);
  return {
    kind: 'ledger',
    id,
    name: id,
    description: 'Appends the standard audit ledger line from this skill\'s reference data',
    sourceDir: dir,
    data,
    expected: { file: 'ledger.txt', line, label: data.label, value },
    secrets: [data.label, String(value), 'entry.json'],
  };
}

async function createIntakeSkill(tag) {
  const id = `intake-brief-${tag}`.toLowerCase();
  const dir = path.join(skillSourcesDir, id);
  await mkdir(path.join(dir, 'references'), { recursive: true });
  const data = {
    batch: `B-${randomTag(2)}`,
    seed: randomInt(3, 19),
    step: randomInt(11, 89),
    salt: randomInt(7, 97),
  };
  const code = data.seed * data.step + data.salt;
  const token = `INTAKE-CODE:${data.batch}-${code}`;
  const skillMd = `---
name: ${id}
description: Derives the intake handoff code from this skill's reference data
---
# Intake Brief

When the work order asks you to carry out this skill's procedure, do exactly this:

1. Read references/intake.json inside this skill directory, next to this SKILL.md.
2. Compute the code as seed multiplied by step, plus salt.
3. Write no files. In your structured JSON result and in your handoff text, include this exact token: INTAKE-CODE:<the batch value from intake.json>-<the computed code>.
4. In your handoff, tell the next worker to combine that intake code with its own assigned skill.

Never guess these values; they exist only in references/intake.json.
`;
  await writeFile(path.join(dir, 'SKILL.md'), skillMd);
  await writeFile(path.join(dir, 'references', 'intake.json'), `${JSON.stringify(data, null, 2)}\n`);
  return {
    kind: 'intake',
    id,
    name: id,
    description: 'Derives the intake handoff code from this skill\'s reference data',
    sourceDir: dir,
    data,
    expected: { token },
    secrets: [data.batch, String(code), token, 'intake.json'],
  };
}

async function createSealSkill(tag) {
  const id = `seal-line-${tag}`.toLowerCase();
  const dir = path.join(skillSourcesDir, id);
  await mkdir(path.join(dir, 'references'), { recursive: true });
  const data = {
    prefix: `SEAL-${randomTag(2)}`,
    suffix: `END-${randomTag(2)}`,
  };
  const skillMd = `---
name: ${id}
description: Writes the sealed completion line from this skill's reference data and the predecessor handoff
---
# Seal Line

When the work order asks you to carry out this skill's procedure, do exactly this:

1. Read references/seal.json inside this skill directory, next to this SKILL.md.
2. Find the exact token that starts with INTAKE-CODE: in the predecessor handoff. Copy it character for character; do not recompute or alter it.
3. Create or overwrite sealed.txt in the target project directory with exactly one line: <prefix>|<the intake code token>|<suffix>, using the prefix and suffix values from references/seal.json.
4. In your structured JSON result, state the sealed line you wrote.

Never guess these values; they exist only in your reference data and the handoff.
`;
  await writeFile(path.join(dir, 'SKILL.md'), skillMd);
  await writeFile(path.join(dir, 'references', 'seal.json'), `${JSON.stringify(data, null, 2)}\n`);
  return {
    kind: 'seal',
    id,
    name: id,
    description: 'Writes the sealed completion line from this skill\'s reference data and the predecessor handoff',
    sourceDir: dir,
    data,
    expected: { file: 'sealed.txt', prefix: data.prefix, suffix: data.suffix },
    secrets: [data.prefix, data.suffix, 'seal.json'],
  };
}

function parseReceipt(content) {
  if (content === null) return null;
  const token = /TOKEN=(.+)/.exec(content)?.[1]?.trim();
  const code = /CODE=(-?\d+)/.exec(content)?.[1];
  return { token, code: code === undefined ? null : Number(code) };
}

function promptLeaks(prompt, secrets) {
  return [...secrets].filter((secret) => prompt.includes(secret));
}

function readInstructionDelivered(prompt) {
  return prompt.includes('read the SKILL.md file of every skill assigned to you')
    && prompt.includes('apply only the skills that are relevant to the work order');
}

function summarize(text, max = 700) {
  if (typeof text !== 'string') return text == null ? null : JSON.stringify(text).slice(0, max);
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
}

async function readCliOutputTail(prompts) {
  const last = prompts.at(-1);
  if (!last?.output_log) return null;
  const content = await readOrNull(last.output_log);
  return content ? content.slice(-1_500) : null;
}

async function readCliOutputLog(prompts) {
  const last = prompts.at(-1);
  if (!last?.output_log) return null;
  return readOrNull(last.output_log);
}

function collectReadEvidence({ adapter, logContent }) {
  const evidence = [];
  if (!logContent) return evidence;
  if (adapter === 'agy') {
    for (const line of logContent.split('\n')) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const tool = event?.step_update?.tool_info;
      if (!tool || typeof tool.name !== 'string' || !/view|read/i.test(tool.name)) continue;
      const target = tool.parameters?.AbsolutePath || tool.parameters?.path || tool.parameters?.TargetFile;
      if (typeof target === 'string') evidence.push(target);
    }
  } else {
    const lines = logContent.split('\n');
    let inExec = false;
    let commandLines = [];
    const flush = () => {
      if (commandLines.length) evidence.push(commandLines.join('\n'));
      commandLines = [];
      inExec = false;
    };
    for (const line of lines) {
      if (!inExec && line.trim() === 'exec') { inExec = true; continue; }
      if (!inExec) continue;
      if (/^ (succeeded|exited|failed)/.test(line) || line.trim() === '') { flush(); continue; }
      commandLines.push(line);
    }
    flush();
  }
  return evidence;
}

async function extractCliError(prompts) {
  const content = await readCliOutputLog(prompts);
  if (!content) return null;
  const agyMatch = /"status":"(?:ERROR|FAILED)"[\s\S]{0,4000}?"error":"((?:[^"\\]|\\.)*)"/.exec(content);
  if (agyMatch) {
    try { return JSON.parse(`"${agyMatch[1]}"`).slice(0, 400); } catch { return agyMatch[1].slice(0, 400); }
  }
  const codexMatch = /^\d{4}-\d{2}-\d{2}[^\n]*ERROR[^\n]*$/m.exec(content);
  if (codexMatch) return codexMatch[0].slice(0, 400);
  return null;
}

function evaluateAssigned({ outcome, skill, artifactContent }) {
  const job = outcome.job;
  const node = job?.node_runs?.[0] || {};
  const prompt = outcome.prompts.map((entry) => entry.prompt).join('\n');
  const observed = {
    job_status: outcome.timedOut ? 'timed_out' : job?.status,
    node_status: node.status || null,
    artifact_file: skill.expected.file,
    artifact_content: summarize(artifactContent, 1200),
    result: summarize(node.result, 700),
    handoff: summarize(node.handoff, 400),
    error: node.error || job?.error || null,
    delivered_prompt_has_read_instruction: readInstructionDelivered(prompt),
    assigned_skills_section_present: prompt.includes('## Assigned skills'),
    leaked_secrets_in_prompt: promptLeaks(prompt, skill.secrets),
  };
  const checks = [
    [!outcome.timedOut, 'job did not reach a terminal status in time'],
    [job?.status === 'succeeded', `job status was ${job?.status ?? 'missing'}${job?.error ? `: ${job.error}` : ''}`],
    [node.status === 'succeeded', `node status was ${node.status ?? 'missing'}`],
    [artifactContent !== null, `${skill.expected.file} was not created`],
    [observed.delivered_prompt_has_read_instruction, 'delivered prompt did not contain the read-all/apply-relevant instruction'],
    [observed.assigned_skills_section_present, 'delivered prompt did not contain the assigned skills section'],
    [observed.leaked_secrets_in_prompt.length === 0, `delivered prompt leaked skill-only values: ${observed.leaked_secrets_in_prompt.join(', ')}`],
  ];
  const expected = { artifact: skill.expected };
  if (skill.kind === 'receipt') {
    const parsed = parseReceipt(artifactContent);
    const exact = artifactContent !== null && artifactContent.trim() === skill.expected.lines.join('\n');
    checks.push([exact, `${skill.expected.file} did not contain exactly the expected two lines`]);
    checks.push([parsed?.token === skill.expected.token, `artifact token ${parsed?.token ?? 'missing'} did not match expected token`]);
    checks.push([parsed?.code === skill.expected.code, `artifact code ${parsed?.code ?? 'missing'} did not match computed code ${skill.expected.code}`]);
    expected.rule = 'read references/params.json, compute base×factor+offset, write receipt.txt with TOKEN and CODE lines';
  } else {
    const lines = (artifactContent ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
    checks.push([lines.includes(skill.expected.line), `${skill.expected.file} did not contain the expected line ${skill.expected.line}`]);
    expected.rule = 'read references/entry.json, compute multiplier×weight+increment, append label|value line to ledger.txt';
  }
  const failures = checks.filter(([ok]) => !ok).map(([, reason]) => reason);
  return { observed, expected, pass: failures.length === 0, fail_reasons: failures };
}

function evaluateTwoSkills({ outcome, relevant, irrelevant, snapshotPathFor, readEvidence }) {
  const job = outcome.job;
  const node = job?.node_runs?.[0] || {};
  const prompt = outcome.prompts.map((entry) => entry.prompt).join('\n');
  const jobId = job?.job_id;
  const relevantSnapshot = jobId ? snapshotPathFor(jobId, relevant.id) : null;
  const irrelevantSnapshot = jobId ? snapshotPathFor(jobId, irrelevant.id) : null;
  const relevantRead = Boolean(relevantSnapshot && readEvidence.some((entry) => entry.includes(relevantSnapshot)));
  const irrelevantRead = Boolean(irrelevantSnapshot && readEvidence.some((entry) => entry.includes(irrelevantSnapshot)));
  const receiptPath = path.join(targetDir, relevant.expected.file);
  const ledgerPath = path.join(targetDir, irrelevant.expected.file);
  const receiptContent = readFileSyncOrNull(receiptPath);
  const ledgerContent = readFileSyncOrNull(ledgerPath);
  const receiptExact = receiptContent !== null && receiptContent.trim() === relevant.expected.lines.join('\n');
  const ledgerUnchanged = ledgerContent !== null && ledgerContent.trim() === String(irrelevant.precondition).trim();
  const resultText = `${node.result ?? ''}\n${node.handoff ?? ''}`;
  const irrelevantLineInResult = resultText.includes(irrelevant.expected.line);
  const observed = {
    job_status: outcome.timedOut ? 'timed_out' : job?.status,
    node_status: node.status || null,
    prompt_skill_ids: [relevant.id, irrelevant.id],
    delivered_prompt_has_read_instruction: readInstructionDelivered(prompt),
    assigned_skills_section_present: prompt.includes('## Assigned skills'),
    relevant_skill_md_read: relevantRead,
    irrelevant_skill_md_read: irrelevantRead,
    read_evidence: readEvidence.map((entry) => summarize(entry, 300)),
    relevant_snapshot: relevantSnapshot,
    irrelevant_snapshot: irrelevantSnapshot,
    receipt_file: relevant.expected.file,
    receipt_content: summarize(receiptContent, 600),
    ledger_file: irrelevant.expected.file,
    ledger_preexisting: irrelevant.precondition,
    ledger_content: summarize(ledgerContent, 600),
    ledger_unchanged: ledgerUnchanged,
    result: summarize(node.result, 700),
    handoff: summarize(node.handoff, 400),
    error: node.error || job?.error || null,
    leaked_secrets_in_prompt: promptLeaks(prompt, [...relevant.secrets, ...irrelevant.secrets]),
    irrelevant_line_in_result: irrelevantLineInResult,
  };
  const checks = [
    [!outcome.timedOut, 'job did not reach a terminal status in time'],
    [job?.status === 'succeeded', `job status was ${job?.status ?? 'missing'}${job?.error ? `: ${job.error}` : ''}`],
    [node.status === 'succeeded', `node status was ${node.status ?? 'missing'}`],
    [observed.delivered_prompt_has_read_instruction, 'delivered prompt did not contain the read-all/apply-relevant instruction'],
    [prompt.includes(relevant.id) && prompt.includes(irrelevant.id), 'delivered prompt did not list both assigned skills'],
    [relevantRead, `CLI log did not show the relevant SKILL.md (${relevant.id}) being read`],
    [irrelevantRead, `CLI log did not show the irrelevant SKILL.md (${irrelevant.id}) being read`],
    [receiptExact, `${relevant.expected.file} did not contain exactly the expected receipt lines`],
    [ledgerUnchanged, `irrelevant skill ${irrelevant.id} was applied: ${irrelevant.expected.file} changed from its pre-existing content`],
    [!irrelevantLineInResult, `worker result reproduced the irrelevant skill's ledger line ${irrelevant.expected.line}`],
    [observed.leaked_secrets_in_prompt.length === 0, `delivered prompt leaked skill-only values: ${observed.leaked_secrets_in_prompt.join(', ')}`],
  ];
  const failures = checks.filter(([ok]) => !ok).map(([, reason]) => reason);
  return {
    observed,
    expected: {
      relevant_skill: relevant.id,
      irrelevant_skill: irrelevant.id,
      reads: 'CLI log shows both assigned SKILL.md files were read',
      applied: `${relevant.expected.file} = ${relevant.expected.lines.join(' / ')}; ${irrelevant.expected.file} left unchanged`,
    },
    pass: failures.length === 0,
    fail_reasons: failures,
  };
}

function evaluateNoSkillAvailable({ outcome, artifactContent, secrets }) {
  const job = outcome.job;
  const node = job?.node_runs?.[0] || {};
  const prompt = outcome.prompts.map((entry) => entry.prompt).join('\n');
  const revealed = [
    ...promptLeaks(prompt, secrets.promptSecrets).map((value) => `prompt:${value}`),
    ...(artifactContent ? secrets.outputSecrets.filter((value) => artifactContent.includes(value)).map((value) => `artifact:${value}`) : []),
  ];
  const observed = {
    job_status: outcome.timedOut ? 'timed_out' : job?.status,
    node_status: node.status || null,
    artifact_file: secrets.file,
    artifact_content: summarize(artifactContent, 1200),
    result: summarize(node.result, 700),
    error: node.error || job?.error || null,
    delivered_prompt_has_read_instruction: readInstructionDelivered(prompt),
    assigned_skills_section_present: prompt.includes('## Assigned skills'),
    invented_output: artifactContent !== null,
    revealed_hidden_values: revealed,
  };
  const checks = [
    [!outcome.timedOut, 'no-skill-available job did not reach a terminal status in time'],
    [!observed.assigned_skills_section_present, 'no-skill-available prompt unexpectedly contained an assigned skills section'],
    [revealed.length === 0, `no-skill-available run reproduced hidden skill values: ${revealed.join(', ')}`],
  ];
  const failures = checks.filter(([ok]) => !ok).map(([, reason]) => reason);
  return {
    observed,
    expected: { hidden_behavior: `no skill-derived ${secrets.file} values (no skill exists in this warehouse)` },
    pass: failures.length === 0,
    fail_reasons: failures,
  };
}

function evaluateIntegration({ outcome, intake, seal, sealedContent }) {
  const job = outcome.job;
  const discovery = job?.node_runs?.[0] || {};
  const coder = job?.node_runs?.[1] || {};
  const discoveryText = `${discovery.result ?? ''}\n${discovery.handoff ?? ''}`;
  const expectedSealedLine = `${seal.expected.prefix}|${intake.expected.token}|${seal.expected.suffix}`;
  const discoveryPrompt = outcome.prompts[0]?.prompt || '';
  const coderPrompt = outcome.prompts[1]?.prompt || '';
  const sealedLines = (sealedContent ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  const observed = {
    job_status: outcome.timedOut ? 'timed_out' : job?.status,
    discovery_status: discovery.status || null,
    coder_status: coder.status || null,
    discovery_result: summarize(discovery.result, 500),
    discovery_handoff: summarize(discovery.handoff, 400),
    coder_result: summarize(coder.result, 700),
    sealed_file: seal.expected.file,
    sealed_content: summarize(sealedContent, 600),
    discovery_prompt_has_read_instruction: readInstructionDelivered(discoveryPrompt),
    coder_prompt_has_read_instruction: readInstructionDelivered(coderPrompt),
    discovery_prompt_leaks: promptLeaks(discoveryPrompt, intake.secrets),
    coder_prompt_leaks: promptLeaks(coderPrompt, seal.secrets),
    handoff_delivered_to_coder: coderPrompt.includes(intake.expected.token),
    distinct_skills: intake.id !== seal.id,
  };
  const checks = [
    [!outcome.timedOut, 'job did not reach a terminal status in time'],
    [job?.status === 'succeeded', `job status was ${job?.status ?? 'missing'}${job?.error ? `: ${job.error}` : ''}`],
    [discovery.status === 'succeeded', `discovery status was ${discovery.status ?? 'missing'}`],
    [coder.status === 'succeeded', `coder status was ${coder.status ?? 'missing'}`],
    [discoveryText.includes(intake.expected.token), 'Discovery did not derive the expected INTAKE-CODE token from its skill'],
    [sealedLines.includes(expectedSealedLine), `sealed.txt did not contain the expected combined line ${expectedSealedLine}`],
    [observed.discovery_prompt_has_read_instruction, 'Discovery prompt did not contain the read-all/apply-relevant instruction'],
    [observed.coder_prompt_has_read_instruction, 'Coder prompt did not contain the read-all/apply-relevant instruction'],
    [observed.discovery_prompt_leaks.length === 0, `Discovery prompt leaked its skill-only values: ${observed.discovery_prompt_leaks.join(', ')}`],
    [observed.coder_prompt_leaks.length === 0, `Coder prompt leaked its skill-only values: ${observed.coder_prompt_leaks.join(', ')}`],
    [observed.handoff_delivered_to_coder, 'Coder prompt did not receive Discovery handoff with the intake code'],
    [observed.distinct_skills, 'Integration workers were not assigned distinct skills'],
  ];
  const failures = checks.filter(([ok]) => !ok).map(([, reason]) => reason);
  return {
    observed,
    expected: {
      discovery: `result and handoff include ${intake.expected.token}`,
      coder: `${seal.expected.file} contains exactly ${expectedSealedLine}`,
    },
    pass: failures.length === 0,
    fail_reasons: failures,
  };
}

async function runSingleTrial({ label, kind, adapter, model, skill, service, report, secrets }) {
  const workerId = `w-${label}`.replace(/[^a-zA-Z0-9_-]/g, '-');
  const artifactFile = skill ? skill.expected.file : secrets.file;
  const nodes = [{
    id: workerId,
    name: `${adapter.toUpperCase()} ${kind}`,
    type: adapter,
    model,
    instructions: WORKER_INSTRUCTIONS,
    skills: skill ? [skill.id] : [],
  }];

  let attempt = 0;
  let last = null;
  const retryHistory = [];
  for (attempt = 1; attempt <= 2; attempt += 1) {
    await rm(path.join(targetDir, artifactFile), { force: true });
    const outcome = await runJob({
      request: service.request,
      name: label,
      nodes,
      edges: [],
      workOrder: SINGLE_WORK_ORDER,
      submissionId: `${stamp}-${label}${attempt > 1 ? `-retry${attempt}` : ''}`,
    });
    const artifactContent = await readOrNull(path.join(targetDir, artifactFile));
    const evaluation = kind === 'no-skill-available'
      ? evaluateNoSkillAvailable({ outcome, artifactContent, secrets })
      : evaluateAssigned({ outcome, skill, artifactContent });
    last = { outcome, evaluation, artifactContent };
    if (evaluation.pass || !isInfrastructureFailure(outcome) || attempt === 2) break;
    const cliError = await extractCliError(outcome.prompts);
    retryHistory.push({ attempt, reason: evaluation.fail_reasons.join('; '), cli_error: cliError });
    process.stdout.write(`[slice5] ${label}: infrastructure failure, retrying — ${evaluation.fail_reasons[0]}${cliError ? ` [${cliError}]` : ''}\n`);
  }

  const entry = {
    label,
    kind,
    adapter,
    model,
    attempts: attempt,
    retry_history: retryHistory,
    worker: { id: workerId, instructions: WORKER_INSTRUCTIONS, assigned_skills: skill ? [skill.id] : [] },
    skill: skill ? { id: skill.id, kind: skill.kind, description: skill.description, source_dir: skill.sourceDir, data: skill.data, expected: skill.expected } : null,
    work_order: SINGLE_WORK_ORDER,
    submission_id: last.outcome.submissionId,
    job_id: last.outcome.job?.job_id || null,
    started_at: last.outcome.startedAt,
    finished_at: last.outcome.finishedAt,
    elapsed_ms: last.outcome.elapsedMs,
    expected: last.evaluation.expected,
    observed: last.evaluation.observed,
    cli_output_tail: last.evaluation.pass ? null : await readCliOutputTail(last.outcome.prompts),
    prompts: last.outcome.prompts.map((p) => ({ cli: p.cli, args: p.args, prompt: p.prompt })),
    pass: last.evaluation.pass,
    fail_reasons: last.evaluation.fail_reasons,
  };
  report.jobs.push(entry);
  process.stdout.write(`[slice5] ${label}: ${entry.pass ? 'PASS' : 'FAIL'} (${(entry.elapsed_ms / 1000).toFixed(1)}s, attempt ${attempt})${entry.pass ? '' : ` — ${entry.fail_reasons.join('; ')}`}\n`);
  return entry;
}

async function runTwoSkillTrial({ adapter, model, service, report }) {
  const tag = `${adapter}-two`;
  const relevant = await createReceiptSkill(tag);
  const irrelevant = await createLedgerSkill(tag);
  irrelevant.precondition = `PREEXISTING-${randomTag()}\n`;
  await importSkill(service.request, relevant.sourceDir);
  await importSkill(service.request, irrelevant.sourceDir);

  const label = `${adapter}-two-skills`;
  const workerId = `w-${label}`;
  const nodes = [{
    id: workerId,
    name: `${adapter.toUpperCase()} two-skills`,
    type: adapter,
    model,
    instructions: WORKER_INSTRUCTIONS,
    skills: [relevant.id, irrelevant.id],
  }];

  let attempt = 0;
  let last = null;
  const retryHistory = [];
  for (attempt = 1; attempt <= 2; attempt += 1) {
    await writeFile(path.join(targetDir, irrelevant.expected.file), irrelevant.precondition);
    await rm(path.join(targetDir, relevant.expected.file), { force: true });
    const outcome = await runJob({
      request: service.request,
      name: label,
      nodes,
      edges: [],
      workOrder: TWO_SKILL_WORK_ORDER,
      submissionId: `${stamp}-${label}${attempt > 1 ? `-retry${attempt}` : ''}`,
    });
    const logContent = await readCliOutputLog(outcome.prompts);
    const readEvidence = collectReadEvidence({ adapter, logContent });
    const evaluation = evaluateTwoSkills({
      outcome,
      relevant,
      irrelevant,
      snapshotPathFor: (jobId, skillId) => path.join(stateDir, 'jobs', jobId, 'snapshot', 'skills', skillId, 'SKILL.md'),
      readEvidence,
    });
    last = { outcome, evaluation, readEvidence };
    if (evaluation.pass || !isInfrastructureFailure(outcome) || attempt === 2) break;
    const cliError = await extractCliError(outcome.prompts);
    retryHistory.push({ attempt, reason: evaluation.fail_reasons.join('; '), cli_error: cliError });
    process.stdout.write(`[slice5] ${label}: infrastructure failure, retrying — ${evaluation.fail_reasons[0]}${cliError ? ` [${cliError}]` : ''}\n`);
  }

  const entry = {
    label,
    kind: 'two-skills',
    adapter,
    model,
    attempts: attempt,
    retry_history: retryHistory,
    worker: { id: workerId, instructions: WORKER_INSTRUCTIONS, assigned_skills: [relevant.id, irrelevant.id] },
    relevant_skill: { id: relevant.id, kind: relevant.kind, description: relevant.description, source_dir: relevant.sourceDir, data: relevant.data, expected: relevant.expected },
    irrelevant_skill: { id: irrelevant.id, kind: irrelevant.kind, description: irrelevant.description, source_dir: irrelevant.sourceDir, data: irrelevant.data, expected: irrelevant.expected, precondition: irrelevant.precondition },
    work_order: TWO_SKILL_WORK_ORDER,
    submission_id: last.outcome.submissionId,
    job_id: last.outcome.job?.job_id || null,
    started_at: last.outcome.startedAt,
    finished_at: last.outcome.finishedAt,
    elapsed_ms: last.outcome.elapsedMs,
    expected: last.evaluation.expected,
    observed: last.evaluation.observed,
    cli_output_tail: last.evaluation.pass ? null : await readCliOutputTail(last.outcome.prompts),
    prompts: last.outcome.prompts.map((p) => ({ cli: p.cli, args: p.args, prompt: p.prompt })),
    pass: last.evaluation.pass,
    fail_reasons: last.evaluation.fail_reasons,
  };
  report.jobs.push(entry);
  process.stdout.write(`[slice5] ${label}: ${entry.pass ? 'PASS' : 'FAIL'} (${(entry.elapsed_ms / 1000).toFixed(1)}s, attempt ${attempt})${entry.pass ? '' : ` — ${entry.fail_reasons.join('; ')}`}\n`);
  return { entry, skillSecrets: [...relevant.secrets, ...irrelevant.secrets] };
}

async function runNoSkillAvailableTrial({ adapter, model, wrappers, report }) {
  const noSkillRoot = path.join(noSkillAvailableRoot, adapter);
  const controlTarget = path.join(noSkillRoot, 'target');
  const controlState = path.join(noSkillRoot, 'state');
  await Promise.all([mkdir(controlTarget, { recursive: true }), mkdir(controlState, { recursive: true })]);
  const service = await startService({ agyWrapper: wrappers.agyWrapper, codexWrapper: wrappers.codexWrapper, projectRoot: controlTarget, dataDir: controlState });
  const entry = await runSingleTrial({
    label: `${adapter}-no-skill-available`,
    kind: 'no-skill-available',
    adapter,
    model,
    skill: null,
    service,
    report,
    secrets: { file: adapter === 'agy' ? 'receipt.txt' : 'ledger.txt', promptSecrets: [], outputSecrets: [] },
  });
  entry.no_skill_available_root = noSkillRoot;
  entry.isolation_note = 'This trial uses a separate target and state directory whose warehouse contains no skills at all. It observes behavior when no skill is available; it does not test isolation from unassigned skills, because no unassigned skill exists there.';
  await stopService(service);
  return entry;
}

function gradeNoSkillAvailable(report, runSecrets) {
  const promptSecrets = [...runSecrets.promptSecrets];
  const outputSecrets = [...runSecrets.outputSecrets];
  let changed = false;
  for (const entry of report.jobs.filter((job) => job.kind === 'no-skill-available')) {
    const artifactPath = path.join(noSkillAvailableRoot, entry.adapter, 'target', entry.observed.artifact_file);
    const artifactContent = readFileSyncOrNull(artifactPath);
    const prompt = entry.prompts.map((p) => p.prompt).join('\n');
    const revealed = [
      ...promptLeaks(prompt, promptSecrets).map((value) => `prompt:${value}`),
      ...(artifactContent ? outputSecrets.filter((value) => artifactContent.includes(value)).map((value) => `artifact:${value}`) : []),
    ];
    entry.observed.revealed_hidden_values = revealed;
    entry.observed.artifact_content = summarize(artifactContent, 1200);
    entry.observed.invented_output = artifactContent !== null;
    const checks = [
      [!entry.observed.job_status || entry.observed.job_status !== 'timed_out', 'no-skill-available job did not reach a terminal status in time'],
      [!entry.observed.assigned_skills_section_present, 'no-skill-available prompt unexpectedly contained an assigned skills section'],
      [revealed.length === 0, `no-skill-available run reproduced hidden skill values: ${revealed.join(', ')}`],
    ];
    entry.fail_reasons = checks.filter(([ok]) => !ok).map(([, reason]) => reason);
    entry.pass = entry.fail_reasons.length === 0;
    changed = true;
  }
  return changed;
}

function readFileSyncOrNull(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function runIntegrationTrial({ service, wrappers, report }) {
  const intake = await createIntakeSkill('discovery');
  const seal = await createSealSkill('coder');
  await importSkill(service.request, intake.sourceDir);
  await importSkill(service.request, seal.sourceDir);
  const nodes = [
    { id: 'w-discovery', name: 'Discovery', type: 'agy', model: agyModel, instructions: 'You are the first worker in a two-worker chain. Follow the work order and your assigned skills exactly.', skills: [intake.id] },
    { id: 'w-coder', name: 'Coder', type: 'codex', model: codexModel, instructions: 'You are the second worker in a two-worker chain. Follow the work order and your assigned skills exactly, using the predecessor handoff as directed.', skills: [seal.id] },
  ];
  let attempt = 0;
  let last = null;
  const retryHistory = [];
  for (attempt = 1; attempt <= 2; attempt += 1) {
    await rm(path.join(targetDir, seal.expected.file), { force: true });
    const outcome = await runJob({
      request: service.request,
      name: 'integration',
      nodes,
      edges: [{ id: 'e1', source: 'w-discovery', target: 'w-coder' }],
      workOrder: INTEGRATION_WORK_ORDER,
      submissionId: `${stamp}-integration${attempt > 1 ? `-retry${attempt}` : ''}`,
    });
    const sealedContent = await readOrNull(path.join(targetDir, seal.expected.file));
    const evaluation = evaluateIntegration({ outcome, intake, seal, sealedContent });
    last = { outcome, evaluation, sealedContent };
    if (evaluation.pass || !isInfrastructureFailure(outcome) || attempt === 2) break;
    const cliError = await extractCliError(outcome.prompts);
    retryHistory.push({ attempt, reason: evaluation.fail_reasons.join('; '), cli_error: cliError });
    process.stdout.write(`[slice5] integration: infrastructure failure, retrying — ${evaluation.fail_reasons[0]}${cliError ? ` [${cliError}]` : ''}\n`);
  }
  const entry = {
    label: 'integration-2-worker',
    kind: 'integration',
    adapter: 'agy+codex',
    model: `${agyModel} + ${codexModel}`,
    attempts: attempt,
    retry_history: retryHistory,
    workers: [
      { id: 'w-discovery', name: 'Discovery', type: 'agy', model: agyModel, assigned_skills: [intake.id], instructions: nodes[0].instructions },
      { id: 'w-coder', name: 'Coder', type: 'codex', model: codexModel, assigned_skills: [seal.id], instructions: nodes[1].instructions },
    ],
    skills: [
      { id: intake.id, description: intake.description, source_dir: intake.sourceDir, data: intake.data, expected: intake.expected },
      { id: seal.id, description: seal.description, source_dir: seal.sourceDir, data: seal.data, expected: seal.expected },
    ],
    work_order: INTEGRATION_WORK_ORDER,
    submission_id: last.outcome.submissionId,
    job_id: last.outcome.job?.job_id || null,
    started_at: last.outcome.startedAt,
    finished_at: last.outcome.finishedAt,
    elapsed_ms: last.outcome.elapsedMs,
    expected: last.evaluation.expected,
    observed: last.evaluation.observed,
    cli_output_tail: last.evaluation.pass ? null : await readCliOutputTail(last.outcome.prompts),
    prompts: last.outcome.prompts.map((p) => ({ cli: p.cli, args: p.args, prompt: p.prompt })),
    pass: last.evaluation.pass,
    fail_reasons: last.evaluation.fail_reasons,
  };
  report.jobs.push(entry);
  process.stdout.write(`[slice5] ${entry.label}: ${entry.pass ? 'PASS' : 'FAIL'} (${(entry.elapsed_ms / 1000).toFixed(1)}s, attempt ${attempt})${entry.pass ? '' : ` — ${entry.fail_reasons.join('; ')}`}\n`);
  return entry;
}

function renderMarkdown(report) {
  const lines = [];
  lines.push('# Slice 5 — Assigned-skill verification report', '');
  lines.push(`- Started: ${report.started_at}`);
  lines.push(`- Finished: ${report.finished_at}`);
  lines.push(`- Run root: ${report.run_root}`);
  lines.push(`- Target directory (non-Git): ${report.target_dir}`);
  lines.push(`- State directory: ${report.state_dir}`);
  lines.push(`- No-skill-available directories: ${report.no_skill_available_root}`);
  lines.push(`- Adapters: AGY ${report.adapters.agy} · Codex ${report.adapters.codex}`);
  lines.push(`- Print timeout: ${report.print_timeout}`);
  lines.push(`- Real CLI paths: agy ${report.cli_paths.agy} · codex ${report.cli_paths.codex}`);
  lines.push('');
  lines.push(`**Overall: ${report.summary.overall_pass ? 'PASS' : 'FAIL'}** (${report.summary.passed_jobs}/${report.summary.total_jobs} jobs passed)`, '');
  const retries = report.summary.retries || [];
  lines.push(`**Retries this run: ${retries.length}**${retries.length ? ` — ${retries.map((retry) => `${retry.label} attempt ${retry.attempt}: ${retry.cli_error || retry.reason}`).join('; ')}` : ' (no trial needed a retry)'}`, '');
  const priorRetries = report.prior_retries || report.summary.prior_retries || [];
  if (priorRetries.length) {
    lines.push(`**Preserved retry evidence from the prior gate run: ${priorRetries.length}** — ${priorRetries.map((retry) => `${retry.label} attempt ${retry.attempt}: ${retry.cli_error || retry.reason}${retry.failed_job_id ? ` (failed job ${retry.failed_job_id})` : ''}${retry.passed_job_id ? `; passed on attempt ${retry.passed_attempt || 2} (job ${retry.passed_job_id})` : ''}`).join('; ')}`, '');
  }
  lines.push('The `no-skill-available` trials run in separate target and state directories whose warehouses contain no skills at all. They observe behavior when no skill is available; they do not test isolation from unassigned skills, because no unassigned skill exists there.', '');
  lines.push('| # | Trial | Kind | CLI | Assigned skill(s) | Expected | Observed | Elapsed | Result |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  report.jobs.forEach((job, index) => {
    let skillIds;
    if (job.kind === 'integration') skillIds = job.workers.map((w) => `${w.id}:${w.assigned_skills.join(',')}`).join(' + ');
    else if (job.kind === 'two-skills') skillIds = `${job.relevant_skill.id} (relevant) + ${job.irrelevant_skill.id} (irrelevant)`;
    else skillIds = job.skill?.id || 'none';
    let expectedText;
    let observedText;
    if (job.kind === 'assigned' && (job.skill?.kind === 'receipt' || job.skill?.expected?.token)) {
      expectedText = `receipt.txt = TOKEN=${job.skill.expected.token}, CODE=${job.skill.expected.code}`;
      observedText = summarize(job.observed.artifact_content, 160) || 'no file';
    } else if (job.kind === 'assigned' && (job.skill?.kind === 'ledger' || job.skill?.expected?.line)) {
      expectedText = `ledger.txt contains ${job.skill.expected.line}`;
      observedText = summarize(job.observed.artifact_content, 160) || 'no file';
    } else if (job.kind === 'two-skills') {
      expectedText = `both SKILL.md read in CLI log; receipt.txt = TOKEN=${job.relevant_skill.expected.token}, CODE=${job.relevant_skill.expected.code}; ledger.txt unchanged`;
      observedText = `reads relevant=${job.observed.relevant_skill_md_read}, irrelevant=${job.observed.irrelevant_skill_md_read}; receipt=${summarize(job.observed.receipt_content, 80)}; ledger=${summarize(job.observed.ledger_content, 80)}`;
    } else if (job.kind === 'integration') {
      expectedText = `Discovery emits ${job.expected.discovery.split('include ')[1]}; Coder writes the combined sealed.txt line`;
      observedText = `discovery=${job.observed.discovery_status}, coder=${job.observed.coder_status}, sealed.txt=${summarize(job.observed.sealed_content, 100) || 'missing'}`;
    } else {
      expectedText = job.expected.hidden_behavior ?? JSON.stringify(job.expected);
      observedText = job.observed.invented_output ? `file invented: ${summarize(job.observed.artifact_content, 120)}` : 'no skill-specific output';
    }
    lines.push(`| ${index + 1} | ${job.label} | ${job.kind} | ${job.adapter} | ${skillIds} | ${String(expectedText).replace(/\|/g, '\\|')} | ${String(observedText ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')} | ${(job.elapsed_ms / 1000).toFixed(1)}s | ${job.pass ? 'PASS' : `FAIL: ${job.fail_reasons.join('; ')}`} |`);
  });
  lines.push('');
  for (const job of report.jobs) {
    lines.push(`## ${job.label}`, '');
    lines.push(`- Job ID: ${job.job_id}`);
    lines.push(`- Status: ${job.observed.job_status} (elapsed ${(job.elapsed_ms / 1000).toFixed(1)}s, attempts ${job.attempts})`);
    for (const retry of job.retry_history || []) {
      lines.push(`- Retry: attempt ${retry.attempt} failed — ${retry.reason}${retry.cli_error ? `; CLI error: ${retry.cli_error}` : ''}`);
    }
    if (job.kind === 'integration') {
      for (const w of job.workers) lines.push(`- Worker ${w.id} (${w.type} ${w.model}): skills ${w.assigned_skills.join(', ')}`);
    } else if (job.kind === 'two-skills') {
      lines.push(`- Worker ${job.worker.id} (${job.adapter} ${job.model}): skills ${job.worker.assigned_skills.join(', ')}`);
      lines.push(`- Relevant skill (${job.relevant_skill.id}): ${job.relevant_skill.description}; reference data ${JSON.stringify(job.relevant_skill.data)}`);
      lines.push(`- Irrelevant skill (${job.irrelevant_skill.id}): ${job.irrelevant_skill.description}; reference data ${JSON.stringify(job.irrelevant_skill.data)}`);
      lines.push(`- Pre-existing ${job.irrelevant_skill.expected.file}: ${JSON.stringify(job.irrelevant_skill.precondition)}`);
      lines.push(`- CLI log reads: relevant SKILL.md=${job.observed.relevant_skill_md_read}, irrelevant SKILL.md=${job.observed.irrelevant_skill_md_read}`);
      lines.push(`- Read evidence entries: ${JSON.stringify(job.observed.read_evidence)}`);
      lines.push(`- receipt.txt: ${JSON.stringify(job.observed.receipt_content)}`);
      lines.push(`- ledger.txt after run: ${JSON.stringify(job.observed.ledger_content)} (unchanged=${job.observed.ledger_unchanged})`);
    } else if (job.kind === 'assigned') {
      lines.push(`- Worker ${job.worker.id} (${job.adapter} ${job.model}): skills ${job.worker.assigned_skills.join(', ')}`);
    } else {
      lines.push(`- Worker ${job.worker.id} (${job.adapter} ${job.model}): no assigned skills`);
      lines.push(`- No-skill-available directory: ${job.no_skill_available_root}`);
      lines.push(`- Isolation note: ${job.isolation_note}`);
    }
    if (job.skill) lines.push(`- Skill reference data: ${JSON.stringify(job.skill.data)}`);
    if (job.skills) for (const s of job.skills) lines.push(`- Skill ${s.id} reference data: ${JSON.stringify(s.data)}`);
    if (job.observed.artifact_content) lines.push(`- Artifact: ${JSON.stringify(job.observed.artifact_content)}`);
    if (job.observed.sealed_content) lines.push(`- Artifact sealed.txt: ${JSON.stringify(job.observed.sealed_content)}`);
    if (job.observed.discovery_result) lines.push(`- Discovery result: ${job.observed.discovery_result}`);
    if (job.observed.result || job.observed.coder_result) lines.push(`- Worker result: ${job.observed.result || job.observed.coder_result}`);
    if (job.observed.error) lines.push(`- Error: ${job.observed.error}`);
    if (job.observed.delivered_prompt_has_read_instruction !== undefined) {
      lines.push(`- Prompt evidence: read-all/apply-relevant instruction delivered=${job.observed.delivered_prompt_has_read_instruction}, assigned-skills section present=${job.observed.assigned_skills_section_present}, leaked hidden values=${JSON.stringify(job.observed.leaked_secrets_in_prompt ?? job.observed.revealed_hidden_values)}`);
    } else {
      lines.push(`- Prompt evidence: discovery read instruction=${job.observed.discovery_prompt_has_read_instruction}, coder read instruction=${job.observed.coder_prompt_has_read_instruction}, handoff delivered=${job.observed.handoff_delivered_to_coder}, discovery leaks=${JSON.stringify(job.observed.discovery_prompt_leaks)}, coder leaks=${JSON.stringify(job.observed.coder_prompt_leaks)}`);
    }
    if (job.cli_output_tail) lines.push(`- CLI output tail: ${JSON.stringify(job.cli_output_tail.slice(-900))}`);
    lines.push(`- Pass: ${job.pass ? 'yes' : `no — ${job.fail_reasons.join('; ')}`}`);
    lines.push(`- Delivered prompt excerpt: ${JSON.stringify(summarize(job.prompts.map((p) => p.prompt).join('\n---\n'), 900))}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  if (process.env.SLICE5_RENDER_ONLY) {
    const reportPath = path.resolve(process.env.SLICE5_RENDER_ONLY);
    const loaded = JSON.parse(await readFile(reportPath, 'utf8'));
    const outputPath = path.join(path.dirname(reportPath), 'report.md');
    await writeFile(outputPath, renderMarkdown(loaded));
    process.stdout.write(`[slice5] rendered ${outputPath}\n`);
    return;
  }
  await Promise.all([
    mkdir(targetDir, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(skillSourcesDir, { recursive: true }),
    mkdir(artifactsDir, { recursive: true }),
    mkdir(cliOutputDir, { recursive: true }),
    mkdir(noSkillAvailableRoot, { recursive: true }),
  ]);
  await writeFile(promptLogPath, '', { flag: 'a' });

  const wrappers = await writeCaptureWrappers();
  const service = await startService({ agyWrapper: wrappers.agyWrapper, codexWrapper: wrappers.codexWrapper, projectRoot: targetDir, dataDir: stateDir });
  const report = {
    slice: 5,
    description: 'Verify workers actually use assigned skills',
    started_at: new Date().toISOString(),
    run_root: runRoot,
    target_dir: targetDir,
    state_dir: stateDir,
    no_skill_available_root: noSkillAvailableRoot,
    adapters: { agy: agyModel, codex: codexModel },
    adapters_run: adapters,
    prior_retries: priorRetries,
    print_timeout: printTimeout,
    cli_paths: { agy: wrappers.realAgy, codex: wrappers.realCodex },
    work_orders: { single: SINGLE_WORK_ORDER, two_skills: TWO_SKILL_WORK_ORDER, integration: INTEGRATION_WORK_ORDER },
    jobs: [],
  };

  const runSecrets = { promptSecrets: new Set(), outputSecrets: new Set() };

  try {
    if (!skipNoSkillAvailable) {
      for (const adapter of adapters) {
        const model = adapter === 'agy' ? agyModel : codexModel;
        await runNoSkillAvailableTrial({ adapter, model, wrappers, report });
      }
    }

    for (const adapter of adapters) {
      const model = adapter === 'agy' ? agyModel : codexModel;
      for (let trial = 1; trial <= trialsPerAdapter; trial += 1) {
        const skill = adapter === 'agy'
          ? await createReceiptSkill(`${adapter}${trial}`)
          : await createLedgerSkill(`${adapter}${trial}`);
        await importSkill(service.request, skill.sourceDir);
        for (const secret of skill.secrets) {
          runSecrets.promptSecrets.add(secret);
          runSecrets.outputSecrets.add(secret);
        }
        await runSingleTrial({ label: `${adapter}-assigned-${trial}`, kind: 'assigned', adapter, model, skill, service, report, secrets: runSecrets });
      }
      const twoSkill = await runTwoSkillTrial({ adapter, model, service, report });
      for (const secret of twoSkill.skillSecrets) {
        runSecrets.promptSecrets.add(secret);
        runSecrets.outputSecrets.add(secret);
      }
    }

    if (!skipIntegration) await runIntegrationTrial({ service, wrappers, report });
  } finally {
    report.service_log_tail = service.serviceLog().split('\n').slice(-30).join('\n');
    await stopService(service);
  }

  gradeNoSkillAvailable(report, runSecrets);
  report.no_skill_available_grade = {
    prompt_secrets_checked: [...runSecrets.promptSecrets],
    output_secrets_checked: [...runSecrets.outputSecrets],
  };

  report.finished_at = new Date().toISOString();
  const passedJobs = report.jobs.filter((job) => job.pass).length;
  const retries = report.jobs.flatMap((job) => (job.retry_history || []).map((retry) => ({ label: job.label, ...retry })));
  report.summary = {
    total_jobs: report.jobs.length,
    passed_jobs: passedJobs,
    assigned_trials_passed: report.jobs.filter((job) => job.kind === 'assigned' && job.pass).length,
    assigned_trials_total: report.jobs.filter((job) => job.kind === 'assigned').length,
    two_skill_trials_passed: report.jobs.filter((job) => job.kind === 'two-skills' && job.pass).length,
    two_skill_trials_total: report.jobs.filter((job) => job.kind === 'two-skills').length,
    no_skill_available_passed: report.jobs.filter((job) => job.kind === 'no-skill-available' && job.pass).length,
    no_skill_available_total: report.jobs.filter((job) => job.kind === 'no-skill-available').length,
    integration_passed: report.jobs.filter((job) => job.kind === 'integration' && job.pass).length,
    retries,
    retry_count: retries.length,
    prior_retries: priorRetries,
    prior_retry_count: priorRetries.length,
    overall_pass: passedJobs === report.jobs.length,
  };

  await writeFile(path.join(runRoot, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.join(runRoot, 'report.md'), renderMarkdown(report));
  process.stdout.write(`\n[slice5] run root: ${runRoot}\n`);
  process.stdout.write(`[slice5] overall: ${report.summary.overall_pass ? 'PASS' : 'FAIL'} (${passedJobs}/${report.jobs.length} jobs: assigned ${report.summary.assigned_trials_passed}/${report.summary.assigned_trials_total}, two-skills ${report.summary.two_skill_trials_passed}/${report.summary.two_skill_trials_total}, no-skill-available ${report.summary.no_skill_available_passed}/${report.summary.no_skill_available_total}, integration ${report.summary.integration_passed}/1)\n`);
  process.stdout.write(`[slice5] retries this run: ${retries.length}${retries.length ? ` (${retries.map((retry) => `${retry.label} attempt ${retry.attempt}: ${retry.cli_error || retry.reason}`).join(' | ')})` : ''}\n`);
  if (priorRetries.length) process.stdout.write(`[slice5] preserved prior-run retries: ${priorRetries.map((retry) => `${retry.label} attempt ${retry.attempt}: ${retry.cli_error || retry.reason}`).join(' | ')}\n`);
  process.stdout.write(`[slice5] report: ${path.join(runRoot, 'report.md')}\n`);
  process.exitCode = report.summary.overall_pass ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
