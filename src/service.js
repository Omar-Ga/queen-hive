import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer as createHttpServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { access, chmod, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants as fsConstants, existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  getAdapter,
  getAdapterCommand,
  isKnownAdapter,
  listAdapterIds,
  listAdapterMetadata,
  listAdapterModels,
  normalizeWorkerEffort,
  runAdapterWorker,
  validateWorkerConfig,
} from './adapters/registry.js';
import { createSseSink } from './sse-client.js';
import { killProcessGroup, killProcessTree, processGroupAlive } from './proc.js';
import { executionPaths } from './context.js';
import { LED_HOLD_TIMEOUT_MS, QUEEN_ANSWER_WAIT_MS, buildLedBrief, buildReplyPrompt, isLedMode } from './led.js';
import { ROOM_MAX_DEPTH, ROOM_MESSAGE_LIMIT, agyHooksFile, buildAskPrompt, createRoomState, formatNotes, hookOutput, liveHookCommand, roleSummary } from './room.js';

// Every job is a room: the Queen leads; she spawns and writes to workers, and they
// report to her (src/led.js, broker in src/room.js). Jobs stored with mode 'chain'
// (Flow mode, removed 2026-11-16) cannot run. 'led' and 'led-direct' are older names.
const isTalkMode = isLedMode;
import { folderSize, removeWorkspace, workspaceExists, workspacePath } from './workspace.js';
import { agentSummary, byOrder, loadCatalog } from './catalog.js';
import { personalityListing, setActivePersonality } from './personality.js';
import { inlineSkillText } from './skills-prompt.js';
import { createSavedWorkers } from './saved-workers.js';
import { changedFiles, forgetSnapshots, pathMatcher, snapshotTree, treeDiff, validPathPatterns } from './snapshots.js';
import { runVerify, validVerifyCommands } from './verify.js';
import { defaultDataDir, findExecutable, isWindows, prependPath, spawnCli } from './platform.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.QUEEN_PORT || 4174);
const host = '127.0.0.1';
const printTimeout = process.env.QUEEN_PRINT_TIMEOUT || '0s';
const printTimeoutMs = parseDuration(printTimeout);
const dataDir = path.resolve(process.env.QUEEN_DATA_DIR || defaultDataDir());
// Shipped worker roles; a broken catalog stops startup.
const catalog = loadCatalog(path.join(rootDir, 'catalog'));
const outputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'answer', 'findings', 'warnings', 'handoff'],
  properties: {
    summary: { type: 'string' },
    answer: { type: 'string' },
    findings: { type: 'array', items: { type: 'string' } },
    warnings: { type: 'array', items: { type: 'string' } },
    handoff: {
      type: 'object', additionalProperties: false,
      required: ['recommended_next_action', 'relevant_files', 'constraints', 'unresolved_questions'],
      properties: {
        recommended_next_action: { type: 'string' },
        relevant_files: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['path', 'reason'], properties: { path: { type: 'string' }, reason: { type: 'string' } } } },
        constraints: { type: 'array', items: { type: 'string' } },
        unresolved_questions: { type: 'array', items: { type: 'string' } },
      },
    },
  },
};
const workerOutputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'result', 'handoff'],
  properties: {
    status: { type: 'string', enum: ['completed', 'blocked'] },
    result: { type: 'string' },
    handoff: { type: ['string', 'null'] },
    loop: { type: ['object', 'null'], additionalProperties: false, properties: { decision: {type:'string',enum:['repeat','complete']}, feedback:{type:'string'}, evidence:{type:'string'} } },
  },
};

function parseDuration(value) {
  const match = /^(\d+)(s|m|h)$/.exec(value);
  if (!match) throw new Error('QUEEN_PRINT_TIMEOUT must be a duration such as 30m.');
  const amount = Number(match[1]);
  return amount * ({ s: 1_000, m: 60_000, h: 3_600_000 })[match[2]];
}

function within(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

// Cleans up finished jobs: the scratch workspace in the project, and the heavy
// parts of Queen's record (transcripts, and the evidence folders earlier
// versions kept there). Results, handoffs, prompts and lifecycle events stay.
let pruning = false;
async function pruneJobs({ olderThanDays, jobId, projectRoot: onlyRoot = null, dryRun = false }) {
  const rows = db.prepare('SELECT job_id, status, updated_at, project_root, from_job_id, pruned_at FROM jobs').all();
  // A workspace an unfinished job still reads as its reference stays.
  const referenced = new Set(rows.filter((row) => !isTerminalStatus(row.status) && row.from_job_id).map((row) => row.from_job_id));
  const cutoff = Date.now() - olderThanDays * 86_400_000;
  const removed = []; const skipped = [];
  let deletedRows = 0;
  for (const row of rows) {
    if (jobId !== undefined && row.job_id !== jobId) continue;
    const root = row.project_root || canonicalProjectRoot;
    if (onlyRoot && root !== onlyRoot) continue;
    const hasWorkspace = await workspaceExists(root, row.job_id);
    const recordDir = path.join(dataDir, 'jobs', row.job_id);
    const evidence = []; // evidence folders earlier versions kept in the record
    for (const entry of await readdir(path.join(recordDir, 'executions'), { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && await lstat(path.join(recordDir, 'executions', entry.name, 'output')).catch(() => null)) evidence.push(path.join(recordDir, 'executions', entry.name, 'output'));
    }
    const hasTranscripts = !row.pruned_at && db.prepare('SELECT 1 FROM node_transcripts WHERE job_id = ? LIMIT 1').get(row.job_id);
    if (!hasWorkspace && !evidence.length && !hasTranscripts) { if (jobId !== undefined) skipped.push({ job_id: row.job_id, reason: 'nothing to remove' }); continue; }
    if (!isTerminalStatus(row.status)) { skipped.push({ job_id: row.job_id, reason: `job is ${row.status}` }); continue; }
    if (jobId === undefined && Date.parse(row.updated_at) > cutoff) continue;
    const keepWorkspace = hasWorkspace && referenced.has(row.job_id);
    if (keepWorkspace) skipped.push({ job_id: row.job_id, reason: 'a queued or running job continues from its workspace' });
    if (keepWorkspace && !evidence.length && !hasTranscripts) continue;
    const entry = { job_id: row.job_id, project_root: root, ...(hasWorkspace && !keepWorkspace ? { path: workspacePath(root, row.job_id) } : {}), bytes: 0 };
    if (hasWorkspace && !keepWorkspace) entry.bytes += await folderSize(workspacePath(root, row.job_id));
    for (const folder of evidence) entry.bytes += await folderSize(folder);
    if (!dryRun) {
      if (hasWorkspace && !keepWorkspace) await removeWorkspace(root, row.job_id);
      for (const folder of evidence) await rm(folder, { recursive: true, force: true });
      deletedRows += Number(db.prepare('DELETE FROM node_transcripts WHERE job_id = ?').run(row.job_id).changes);
      db.prepare('UPDATE jobs SET pruned_at = ? WHERE job_id = ?').run(new Date().toISOString(), row.job_id);
    }
    removed.push(entry);
  }
  // Deleted rows leave free pages inside the database file; give them back.
  if (deletedRows > 0) {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM'); }
    catch (error) { process.stderr.write(`Could not shrink the database after pruning: ${error.message}\n`); }
  }
  return { dry_run: dryRun, removed, skipped, bytes: removed.reduce((sum, entry) => sum + entry.bytes, 0) };
}

// --- Task 2: durable execution control --------------------------------------
// Bounded in-process dispatcher: one active job per canonical target, up to a
// small configurable global limit. Queued jobs survive restarts; running jobs
// are marked interrupted and never silently replayed.
function parseActiveLimit(value) {
  if (value === undefined || value === null || String(value).trim() === '') return 2;
  const n = Number(String(value).trim());
  if (!Number.isInteger(n) || n < 0 || n > 16) throw new Error('QUEEN_MAX_ACTIVE_JOBS must be an integer 0-16.');
  return n;
}

function parseGraceMs(value, fallbackMs) {
  if (value === undefined || value === null || String(value).trim() === '') return fallbackMs;
  const n = Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0 || n > 120_000) throw new Error('Grace period must be 0-120000 ms.');
  return Math.floor(n);
}

const TERMINAL_STATUSES = new Set(['succeeded', 'stopped', 'failed', 'canceled', 'interrupted']);
function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(status);
}
const MAX_CANCEL_REASON_CHARS = 500;
const PARTIAL_CHANGES_NOTE = 'Partial file changes may remain in the target directory. Inspect the target before submitting a new work order with a new submission ID.';

const projectRoot = path.resolve(process.env.QUEEN_PROJECT_ROOT || process.cwd());
const canonicalProjectRoot = await realpath(projectRoot);
const maxActiveJobs = parseActiveLimit(process.env.QUEEN_MAX_ACTIVE_JOBS);
const shutdownGraceMs = parseGraceMs(process.env.QUEEN_SHUTDOWN_GRACE_MS, 10_000);
const cancelKillGraceMs = parseGraceMs(process.env.QUEEN_CANCEL_KILL_GRACE_MS, 5_000);
// Opt-in automatic cleanup of finished jobs older than this many days (0 = off).
const retentionDays = (() => { const value = Number(process.env.QUEEN_RETENTION_DAYS ?? 0); return Number.isFinite(value) && value >= 0 ? value : 0; })();
await mkdir(dataDir, { recursive: true, mode: 0o700 });
await chmod(dataDir, 0o700);
// Single-instance guard: a second service on the same data directory would
// run restart recovery against jobs the first instance still owns. The lock
// is taken before SQLite opens; a lock left by a dead process is replaced.
const lockPath = path.join(dataDir, 'service.lock');
async function lockHolderAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (error) { if (error?.code !== 'EPERM') return false; }
  // Guard against PID reuse where /proc is available.
  if (!existsSync('/proc/self')) return true;
  try { return (await readFile(`/proc/${pid}/cmdline`, 'utf8')).includes('service.js'); }
  catch { return false; }
}
for (let attempt = 0; ; attempt += 1) {
  try { await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' }); break; }
  catch (error) {
    if (error?.code !== 'EEXIST' || attempt >= 3) throw error;
    const holder = Number((await readFile(lockPath, 'utf8').catch(() => '')).trim());
    if (await lockHolderAlive(holder)) {
      process.stderr.write(`Queen service is already running on this data directory (pid ${holder}): ${dataDir}\n`);
      process.exit(1);
    }
    await rm(lockPath, { force: true });
  }
}
process.on('exit', () => {
  try { if (readFileSync(lockPath, 'utf8').trim() === String(process.pid)) unlinkSync(lockPath); } catch {}
});
const tokenPath = path.join(dataDir, 'service.token');
let serviceToken;
try { serviceToken = (await readFile(tokenPath, 'utf8')).trim(); }
catch { serviceToken = randomBytes(32).toString('hex'); await writeFile(tokenPath, `${serviceToken}\n`, { mode: 0o600 }); }
await chmod(tokenPath, 0o600);
const workerSchemaPath = path.join(dataDir, 'worker-result.schema.json');
await writeFile(workerSchemaPath, JSON.stringify(workerOutputSchema, null, 2), { mode: 0o600 });
await chmod(workerSchemaPath, 0o600);
// Workers report through `queenctl`. This folder goes first on every worker's
// PATH with a launcher for this service's own CLI, so workers find the right
// one whether or not the user ran npm link, on Linux and Windows alike.
const workerBinDir = path.join(dataDir, 'bin');
await mkdir(workerBinDir, { recursive: true });
{
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  await writeFile(path.join(workerBinDir, 'queenctl'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
  await chmod(path.join(workerBinDir, 'queenctl'), 0o755);
  await writeFile(path.join(workerBinDir, 'queenctl.cmd'), `@"${process.execPath}" "${cli}" %*\r\n`);
}
const schemaPath = path.join(dataDir, 'discovery-result.schema.json');
await writeFile(schemaPath, JSON.stringify(outputSchema, null, 2), { mode: 0o600 });
await chmod(schemaPath, 0o600);
const coderSchemaPath = path.join(dataDir, 'coder-result.schema.json');
await writeFile(coderSchemaPath, JSON.stringify(workerOutputSchema, null, 2), { mode: 0o600 });
await chmod(coderSchemaPath, 0o600);
const db = new DatabaseSync(path.join(dataDir, 'queen.sqlite'));
await chmod(path.join(dataDir, 'queen.sqlite'), 0o600);

const workersDir = path.join(dataDir, 'workers');
await mkdir(workersDir, { recursive: true, mode: 0o700 });
await chmod(workersDir, 0o700);

const warehouseSkillsDir = path.join(dataDir, 'warehouse', 'skills');
const savedWorkers = createSavedWorkers({ dataDir });
await mkdir(warehouseSkillsDir, { recursive: true, mode: 0o700 });
await chmod(warehouseSkillsDir, 0o700);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    submission_id TEXT NOT NULL UNIQUE,
    work_order TEXT NOT NULL,
    profile_instructions TEXT NOT NULL,
    status TEXT NOT NULL,
    activity TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS job_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    node_id TEXT,
    type TEXT NOT NULL,
    at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_job_events_job_seq ON job_events(job_id, seq);
  CREATE TABLE IF NOT EXISTS node_transcripts (
    job_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    event_json TEXT NOT NULL,
    PRIMARY KEY (job_id, node_id, seq)
  );
  CREATE TABLE IF NOT EXISTS after_run_counters (
    workflow_id TEXT NOT NULL,
    project_root TEXT NOT NULL,
    success_count INTEGER NOT NULL DEFAULT 0,
    last_job_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workflow_id, project_root)
  );
  CREATE TABLE IF NOT EXISTS after_run_state (
    workflow_id TEXT NOT NULL,
    project_root TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    after_interval INTEGER NOT NULL,
    baseline_count INTEGER NOT NULL DEFAULT 0,
    last_success_count INTEGER,
    last_status TEXT,
    last_job_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workflow_id, project_root, worker_id)
  );
`);
db.exec(`
 CREATE TABLE IF NOT EXISTS node_executions (
 execution_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, node_id TEXT NOT NULL,
 sequence INTEGER NOT NULL, run_json TEXT NOT NULL, UNIQUE(job_id, sequence));
 CREATE INDEX IF NOT EXISTS idx_executions_job ON node_executions(job_id,sequence);
 CREATE TABLE IF NOT EXISTS worker_processes (
 job_id TEXT NOT NULL, node_id TEXT NOT NULL, pgid INTEGER NOT NULL, started_at TEXT NOT NULL,
 PRIMARY KEY(job_id,node_id));
 CREATE TABLE IF NOT EXISTS worker_controls (
 job_id TEXT NOT NULL, submission_id TEXT NOT NULL, execution_id TEXT NOT NULL,
 kind TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(job_id,submission_id));
`);
function executionsFor(jobId) {
 return db.prepare('SELECT run_json FROM node_executions WHERE job_id = ? ORDER BY sequence').all(jobId).map(r => JSON.parse(r.run_json));
}
function persistExecution(jobId, run) {
 if (!run?.execution_id) return;
 const stored=db.prepare('SELECT run_json FROM node_executions WHERE execution_id = ?').get(run.execution_id);
 const previous=parseJson(stored?.run_json);
 if(previous) run={...previous,...run,paths:run.paths || previous.paths,inputs:run.inputs || previous.inputs,input_refs:run.input_refs || previous.input_refs,session_id:run.session_id || previous.session_id};
 if(previous && previous.status !== 'running' && run.status === 'running') run={...run,status:previous.status,error:previous.error,error_category:previous.error_category,finished_at:previous.finished_at,duration_ms:previous.duration_ms};
 db.prepare('UPDATE node_executions SET run_json = ? WHERE execution_id = ? AND job_id = ?').run(JSON.stringify(run),run.execution_id,jobId);
}
// Token use is summed per execution across its invocations (nudges, retries).
function usageRecorder(jobId, run) {
  return (u) => {
    const t = run.usage || { input: 0, cached: 0, output: 0, turns: 0 };
    run.usage = { input: t.input + (u.input || 0), cached: t.cached + (u.cached || 0), output: t.output + (u.output || 0), turns: t.turns + 1 };
    persistExecution(jobId, run);
  };
}
function parseJson(value, fallback=null) { try { return value ? JSON.parse(value) : fallback; } catch { return fallback; } }
function sumUsage(executions) {
  const total = { input: 0, cached: 0, output: 0, turns: 0 };
  for (const e of executions) if (e.usage) for (const k of Object.keys(total)) total[k] += e.usage[k] || 0;
  return total;
}
function executionSummary({result,handoff,...execution}) { return execution; }
function jobRuntime(row) {
  const executions = executionsFor(row.job_id);
  return { usage: sumUsage(executions), ...ledView(row), executions: executions.map(executionSummary), active_execution_id: row.active_execution_id || null,
    job_dir: path.join(dataDir, 'jobs', row.job_id), ...(row.pruned_at ? { pruned_at: row.pruned_at } : {}) };
}
const MAX_TRANSCRIPT_EVENTS = 500;
const MAX_TRANSCRIPT_EVENT_CHARS = 12_000;
const MAX_TRANSCRIPT_BYTES = 500_000;
function appendTranscriptEvent(jobId, nodeId, event) {
  if (!isValidWorkerId(nodeId)) return;
  const executionId = event.execution_id || jobSelect.get(jobId)?.active_execution_id || null;
  const existing = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(event_json AS BLOB))), 0) AS bytes,
    EXISTS(SELECT 1 FROM node_transcripts WHERE job_id = ? AND node_id = ? AND json_extract(event_json, '$.kind') = 'truncated' AND (? IS NULL OR json_extract(event_json, '$.execution_id') = ?)) AS has_truncated
    FROM node_transcripts WHERE job_id = ? AND node_id = ? AND (? IS NULL OR json_extract(event_json, '$.execution_id') = ?)`).get(jobId,nodeId,executionId,executionId,jobId,nodeId,executionId,executionId);
  if (existing.has_truncated && !event?.milestone) return;
  const rawContent = typeof event?.content === 'string' ? redactSecrets(event.content) : '';
  const clipped = rawContent.length > MAX_TRANSCRIPT_EVENT_CHARS;
  const safe = {
    execution_id: executionId,
    kind: String(event?.kind || 'message').slice(0, 40),
    role: ['user', 'assistant', 'tool', 'system', 'status'].includes(event?.role) ? event.role : 'assistant',
    content: clipped ? `${rawContent.slice(0, MAX_TRANSCRIPT_EVENT_CHARS - 32)}\n[Event truncated.]` : rawContent,
    content_truncated: clipped,
    tool: typeof event?.tool === 'string' ? redactSecrets(event.tool).slice(0, 100) : undefined,
    collapsed: Boolean(event?.collapsed),
    duration_ms: Number.isFinite(event?.duration_ms) ? Math.max(0, Math.floor(event.duration_ms)) : undefined,
  };
  let encoded = JSON.stringify(safe);
  if ((existing.bytes + Buffer.byteLength(encoded) > MAX_TRANSCRIPT_BYTES - 200_000 || existing.count >= MAX_TRANSCRIPT_EVENTS - 4) && !event?.milestone) {
    safe.kind = 'truncated';
    safe.role = 'status';
    safe.content = 'Transcript limit reached; later events were not retained.';
    encoded = JSON.stringify(safe);
  }
  const seq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM node_transcripts WHERE job_id = ? AND node_id = ?').get(jobId, nodeId).seq;
  db.prepare('INSERT INTO node_transcripts(job_id, node_id, seq, at, event_json) VALUES(?, ?, ?, ?, ?)')
    .run(jobId, nodeId, seq, new Date().toISOString(), encoded);

}
// Schema changes run once, in order. `PRAGMA user_version` counts how many
// have run on this database, so a new column goes into a NEW entry at the end
// of this list, never into an earlier one.
const MIGRATIONS = [
  // 1: every jobs column added since the first release (each guarded, so databases of any age catch up).
  () => {
  const jobColumns = new Set(db.prepare('PRAGMA table_info(jobs)').all().map((column) => column.name));
  for (const [name, type] of Object.entries({
    loop_snapshot_json: 'TEXT', loop_state_json: 'TEXT', active_execution_id:'TEXT', workflow_version:'INTEGER',
    handoff_json: 'TEXT',
    chain_snapshot_json: 'TEXT',
    node_runs_json: 'TEXT',
    acceptance_checks_json: 'TEXT',
    acceptance_status: "TEXT NOT NULL DEFAULT 'not_configured'",
    acceptance_results_json: 'TEXT',
    workflow_id: 'TEXT',
    workflow_name: 'TEXT',
    before_run_snapshot_json: 'TEXT',
    before_run_skip_json: 'TEXT',
    from_job_id: 'TEXT',
    pruned_at: 'TEXT',
    after_run_snapshot_json: 'TEXT',
    after_run_runs_json: 'TEXT',
  })) {
    if (!jobColumns.has(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
  }
  if (!jobColumns.has('project_root')) db.exec('ALTER TABLE jobs ADD COLUMN project_root TEXT');
  db.prepare('UPDATE jobs SET project_root = ? WHERE project_root IS NULL').run(canonicalProjectRoot);
  },
  // 2: team-room jobs: the frozen workflow mode, and the room's message log.
  () => {
    db.exec("ALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'chain'");
    db.exec(`CREATE TABLE IF NOT EXISTS room_messages(
      job_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL,
      from_id TEXT NOT NULL, to_id TEXT, text TEXT NOT NULL, ask_id TEXT, execution_id TEXT, delivered_at TEXT,
      PRIMARY KEY(job_id, seq))`);
  },
  // 3: skills the submitter added for this job only (submit --skills worker=ids).
  () => { db.exec('ALTER TABLE jobs ADD COLUMN extra_skills_json TEXT'); },
  // 4: why a job failed, when no single worker caused it (the Queen closed it as not done).
  () => { db.exec('ALTER TABLE jobs ADD COLUMN error_category TEXT'); },
  // 5: the Queen's verification commands for a job, and what the service attached to a
  // message (files a turn changed, paths outside its allowlist, verification output).
  () => { db.exec('ALTER TABLE jobs ADD COLUMN verify_json TEXT'); db.exec('ALTER TABLE room_messages ADD COLUMN meta_json TEXT'); },
];
for (let version = db.prepare('PRAGMA user_version').get().user_version; version < MIGRATIONS.length; version += 1) {
  MIGRATIONS[version]();
  db.exec(`PRAGMA user_version = ${version + 1}`);
}

const setting = db.prepare('SELECT value FROM settings WHERE key = ?');
const saveSetting = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
// Shipped catalog agents and templates are left out of the Queen's listings unless the user turns this on.
const shippedTemplatesOn = () => setting.get('shipped_templates')?.value === 'on';

const WORKER_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

function isValidWorkerId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 100 && WORKER_ID_REGEX.test(id);
}

function parseSkillMd(content) {
  if (!content || typeof content !== 'string') return null;
  let name = null;
  let description = null;

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/m.exec(content);
  if (!fmMatch) return null;

  const yaml = fmMatch[1];
  const nameMatch = /^name:\s*(.+)$/m.exec(yaml);
  if (nameMatch) {
    name = nameMatch[1].trim().replace(/^["']|["']$/g, '');
  }

  const multilineMatch = /^description:\s*[>|][+-]?\r?\n((?:[ \t]+[^\r\n]*\r?\n?)+)/m.exec(yaml);
  if (multilineMatch) {
    description = multilineMatch[1]
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' ');
  } else {
    const singleMatch = /^description:\s*(?:["']([\s\S]+?)["']|([^\r\n]+))/m.exec(yaml);
    if (singleMatch) {
      description = (singleMatch[1] || singleMatch[2] || '').trim();
    }
  }

  if (!name || !description) return null;
  return { name, description };
}

async function assertNoSymlinks(dirPath, contextLabel = 'Directory') {
  const rootStat = await lstat(dirPath);
  if (rootStat.isSymbolicLink()) {
    throw new Error(`${contextLabel} is a symbolic link, which is not permitted in self-contained skill copies: ${dirPath}`);
  }
  const entries = await readdir(dirPath, { withFileTypes: true, recursive: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      const fullPath = path.join(entry.parentPath || dirPath, entry.name);
      throw new Error(`${contextLabel} contains a symbolic link, which is not permitted in self-contained skill copies: ${fullPath}`);
    }
  }
}

// --- Task 2 dispatcher runtime (in-memory only; queue itself is SQLite) ----
const activeJobs = new Set(); // jobIds currently holding a dispatch slot
const activeTargets = new Map(); // canonical project_root -> jobId
const activeChildren = new Map(); // `${jobId}:${nodeId}` -> ChildProcess
const activeGroups = new Map(); // `${jobId}:${nodeId}` -> { pgid, startedAt }
const cancelRequested = new Map(); // jobId -> sanitized cancel reason
let dispatchingEnabled = false; // enabled once restart recovery has settled
let shuttingDown = false;

function trackChild(jobId, nodeId, child, executionId=null) {
  if (!child) return;
  // An adapter may finish asynchronous session preparation after cancellation.
  if (shuttingDown || jobSelect.get(jobId)?.status !== 'running' || (executionId && jobSelect.get(jobId)?.active_execution_id !== executionId)) {
    killProcessTree(child,'SIGTERM');
    if(child.pid) {const pgid=child.pid;const timer=setTimeout(()=>killProcessGroup(pgid,'SIGKILL'),cancelKillGraceMs);timer.unref?.();}
    return;
  }
  activeChildren.set(`${jobId}:${nodeId}`, child);
  // Capture the process-group ID at spawn: with detached:true the pgid
  // equals the leader PID. Escalation must use this pgid even after the
  // leader exits, otherwise a SIGTERM-ignoring descendant would survive a
  // later SIGKILL. Entries live only for the node's lifetime plus a short
  // bounded escalation window, so group-ID reuse is not a practical risk.
  if (typeof child.pid === 'number' && child.pid > 0) {
    activeGroups.set(`${jobId}:${nodeId}`, { pgid: child.pid, startedAt: Date.now() });
    // Durable copy: after a hard crash the next start must be able to find
    // and stop this group before another worker is admitted to the target.
    try { db.prepare('INSERT OR REPLACE INTO worker_processes VALUES(?,?,?,?)').run(jobId, nodeId, child.pid, new Date().toISOString()); }
    catch (error) { process.stderr.write(`Could not record worker process ${child.pid} for crash recovery: ${error.message}\n`); }
  }
}

// True only when a live member of the process group still carries this job's
// injected QUEEN_JOB_ID, so a recycled group ID is never signaled.
function groupBelongsToJob(pgid, jobId) {
  if (!processGroupAlive(pgid)) return false;
  let entries;
  try { entries = readdirSync('/proc'); } catch { return false; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[2]) !== pgid) continue;
      if (readFileSync(`/proc/${entry}/environ`, 'utf8').split('\0').includes(`QUEEN_JOB_ID=${jobId}`)) return true;
    } catch {}
  }
  return false;
}

function untrackChild(jobId, nodeId) {
  activeChildren.delete(`${jobId}:${nodeId}`);
  activeGroups.delete(`${jobId}:${nodeId}`);
  try { db.prepare('DELETE FROM worker_processes WHERE job_id = ? AND node_id = ?').run(jobId, nodeId); } catch {}
}

function untrackJobChildren(jobId) {
  for (const key of [...activeChildren.keys()]) {
    if (key === jobId || key.startsWith(`${jobId}:`)) activeChildren.delete(key);
  }
  for (const key of [...activeGroups.keys()]) {
    if (key === jobId || key.startsWith(`${jobId}:`)) activeGroups.delete(key);
  }
}

function jobGroupEntries(jobId) {
  const entries = [];
  for (const [key, group] of [...activeGroups.entries()]) {
    if (key === jobId || key.startsWith(`${jobId}:`)) entries.push(group);
  }
  return entries;
}

function killJobTrees(jobId, signal = 'SIGTERM') {
  let killed = 0;
  for (const [key, child] of [...activeChildren.entries()]) {
    if (key === jobId || key.startsWith(`${jobId}:`)) {
      if (killProcessTree(child, signal)) killed += 1;
    }
  }
  // If the leader already exited, the child-object kill above refuses to
  // signal; fall back to the captured pgid so lingering descendants still
  // receive the signal.
  for (const [key, group] of [...activeGroups.entries()]) {
    if (key === jobId || key.startsWith(`${jobId}:`)) {
      if (killProcessGroup(group.pgid, signal)) killed += 1;
    }
  }
  return killed;
}

const MODELS_TTL_MS = 60_000;
const MODELS_TIMEOUT_MS = 15_000;
const MODELS_MAX_BUFFER = 20 * 1024 * 1024;
const modelsCache = { at: 0, errors: {} };
const execFileAsync = promisify(execFile);

// --- Task 1: durable run observability ------------------------------------
// Append-only, job-scoped event history. Ordering authority is the
// AUTOINCREMENT `seq`; `at` timestamps are informational only. Payloads are
// small structured objects: never prompts, credentials, or transcripts.
const EVENT_MILESTONE_TYPES = new Set([
  'job.accepted', 'job.started', 'job.finished', 'job.interrupted', 'job.canceled',
  'node.started', 'node.handoff_recorded', 'node.completed', 'node.blocked', 'node.failed',
]);
const MAX_EVENT_PAYLOAD_CHARS = 2_000;
const MAX_ACTIVITY_CHARS = 300;
// Ephemeral (non-milestone) events per job; oldest beyond the cap are dropped.
const MAX_EPHEMERAL_EVENTS_PER_JOB = 200;
const MAX_DIAGNOSTIC_EVENTS_PER_NODE = 50;
const ACTIVITY_EVENT_MIN_INTERVAL_MS = 1_000;
const DIAGNOSTIC_KINDS = new Set(['step', 'tool', 'process']);
const SIGNAL_LABELS = { step: 'step update', tool: 'tool activity', process: 'process output' };
const SAFE_TOOL_NAME = /^[\w-]{1,40}$/;
const signalSeq = new Map(); // `${jobId}:${nodeId}` -> monotonic signal index

// Default-deny for untrusted process signals: adapters report only a kind
// (and optionally a tool name plus byte counts). Free-form process text is
// never persisted or broadcast; display strings are built solely from
// allowlisted kinds, validated tool names, and sequence numbers.
function describeSignal(jobId, nodeId, signal) {
  const kind = signal && typeof signal === 'object' && DIAGNOSTIC_KINDS.has(signal.kind) ? signal.kind : null;
  const tool = signal && typeof signal.tool === 'string' && SAFE_TOOL_NAME.test(signal.tool) ? signal.tool : null;
  const key = `${jobId}:${nodeId}`;
  const index = (signalSeq.get(key) || 0) + 1;
  signalSeq.set(key, index);
  const label = (kind && SIGNAL_LABELS[kind]) || 'activity';
  const display = `${label}${tool ? ` ${tool}` : ''} #${index}`;
  let bytes = null;
  if (signal && typeof signal === 'object' && Number.isFinite(signal.bytes) && signal.bytes >= 0) {
    bytes = Math.floor(signal.bytes);
  }
  return { kind, tool, display, index, bytes };
}

// Release temporary per-job runtime state once a job reaches terminal state
// so long-lived service processes do not accumulate entries without bound.
function releaseJobState(jobId) {
  const prefix = `${jobId}:`;
  for (const map of [lastActivityEventAt, diagnosticEventCounts, signalSeq, activeChildren, activeGroups]) {
    for (const key of map.keys()) {
      if (key === jobId || key.startsWith(prefix)) map.delete(key);
    }
  }
  cancelRequested.delete(jobId);
  const broadcast = broadcastState.get(jobId);
  if (broadcast?.timer) clearTimeout(broadcast.timer);
  broadcastState.delete(jobId);
  lastStatusSignature.delete(jobId);
}

// Known secret shapes. Enough on its own for signed-in views of worker work
// (transcripts, results, handoffs), where paths and commands must stay legible.
function redactSecrets(text) {
  let out = String(text || '');
  if (serviceToken) out = out.split(serviceToken).join('[redacted-service-token]');
  const patterns = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    /\bsk-[A-Za-z0-9\-_]{8,}\b/g,
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    /Bearer\s+[A-Za-z0-9\-._~+/=]{8,}/gi,
    /api[_-]?key["'\s:=]+[A-Za-z0-9\-._]{8,}/gi,
    /secret["'\s:=]+[A-Za-z0-9\-._~+/=]{8,}/gi,
    /\b(?:password|passwd|access[_-]?token|auth[_-]?token|token)\b["'\s:=]+[A-Za-z0-9\-._~+/=]{8,}/gi,
  ];
  for (const pattern of patterns) out = out.replace(pattern, '[redacted]');
  return out;
}

// Conservative policy for untrusted process text (e.g. CLI stderr lines):
// beyond known secret shapes, opaque tokens, key=value pairs, flag values,
// and long quoted strings are never persisted verbatim — message structure
// is kept, the values are not. Worker results and handoffs are legitimate
// content and are NOT scrubbed; only process-derived text goes through here.
// `keep` lists values known not to be secret (the worker's configured model),
// so an error naming a mistyped model still says which one.
function scrubOpaqueTokens(text, keep = []) {
  const kept = keep.filter((value) => typeof value === 'string' && value.length >= 4);
  let out = redactSecrets(text);
  kept.forEach((value, index) => { out = out.split(value).join(`\u00a7${index}\u00a7`); });
  // Long opaque tokens (keys, hashes, session IDs) of any alphabet.
  out = out.replace(/\b[\w\-+/.=]{25,}\b/g, '[redacted-token]');
  // key=value / key:value assignments with non-trivial values (no spaces
  // around the separator, so prose like "error: Provider ..." is preserved).
  out = out.replace(/([A-Za-z_][A-Za-z0-9_.-]{0,40}[:=])([^\s,;'"\]]{6,})/g, '$1[redacted]');
  // Space-separated CLI flag values: --token <value>.
  out = out.replace(/(--[A-Za-z][\w-]*\s+)([^\s]{8,})/g, '$1[redacted]');
  kept.forEach((value, index) => { out = out.split(`\u00a7${index}\u00a7`).join(value); });
  return out;
}

// Sanitize process-derived text (activity, diagnostics, error excerpts) for
// durable storage and broadcast: scrub opaque values, then bound length.
function sanitizeUntrustedText(text, maxChars = 120) {
  const clean = scrubOpaqueTokens(text);
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…[truncated]`;
}

function appendJobEvent(jobId, type, { nodeId = null, payload = {} } = {}) {
  if(nodeId && payload && typeof payload === 'object' && !payload.execution_id) payload={...payload,execution_id:jobSelect.get(jobId)?.active_execution_id || null};
  let payloadJson;
  try {
    payloadJson = JSON.stringify(payload && typeof payload === 'object' ? payload : {});
  } catch {
    payloadJson = '{}';
  }
  if (payloadJson.length > MAX_EVENT_PAYLOAD_CHARS) {
    payloadJson = JSON.stringify({ truncated: payloadJson.slice(0, MAX_EVENT_PAYLOAD_CHARS) });
  }
  db.prepare('INSERT INTO job_events(job_id, node_id, type, at, payload_json) VALUES(?, ?, ?, ?, ?)')
    .run(jobId, nodeId, type, new Date().toISOString(), payloadJson);
  if (!EVENT_MILESTONE_TYPES.has(type)) {
    const countRow = db.prepare(
      "SELECT COUNT(*) AS n FROM job_events WHERE job_id = ? AND type IN ('node.activity', 'node.diagnostic')"
    ).get(jobId);
    const overflow = (countRow?.n || 0) - MAX_EPHEMERAL_EVENTS_PER_JOB;
    if (overflow > 0) {
      db.prepare(
        `DELETE FROM job_events WHERE seq IN (
           SELECT seq FROM job_events WHERE job_id = ? AND type IN ('node.activity', 'node.diagnostic')
           ORDER BY seq ASC LIMIT ?
         )`
      ).run(jobId, overflow);
    }
  }
  return db.prepare('SELECT last_insert_rowid() AS seq').get()?.seq ?? null;
}

function getLastEventSeq(jobId) {
  try {
    return db.prepare('SELECT MAX(seq) AS seq FROM job_events WHERE job_id = ?').get(jobId)?.seq ?? null;
  } catch {
    return null;
  }
}

function readJobEvents(jobId, afterSeq = 0, limit = 200) {
  const rows = db.prepare('SELECT seq, node_id, type, at, payload_json FROM job_events WHERE job_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
    .all(jobId, afterSeq, limit);
  return rows.map((row) => {
    let payload = {};
    try { payload = JSON.parse(row.payload_json); } catch {}
    return { seq: row.seq, node_id: row.node_id, type: row.type, at: row.at, payload };
  });
}

// In-memory throttle state for persisted activity events (per job + node).
const lastActivityEventAt = new Map();

function maybePersistActivity(jobId, nodeId, described) {
  const now = Date.now();
  const key = `${jobId}:${nodeId}`;
  const last = lastActivityEventAt.get(key) || 0;
  if (now - last < ACTIVITY_EVENT_MIN_INTERVAL_MS) return;
  lastActivityEventAt.set(key, now);
  appendJobEvent(jobId, 'node.activity', {
    nodeId,
    payload: { kind: described.kind, tool: described.tool, display: described.display, index: described.index,execution_id:described.execution_id },
  });
}

// In-memory count of persisted diagnostics per node (per service lifetime;
// the per-job SQL cap above is the durable backstop).
const diagnosticEventCounts = new Map();

function persistDiagnostic(jobId, nodeId, described = {}) {
  const kind = DIAGNOSTIC_KINDS.has(described.kind) ? described.kind : null;
  if (!kind) return;
  const key = `${jobId}:${nodeId}`;
  const count = diagnosticEventCounts.get(key) || 0;
  if (count >= MAX_DIAGNOSTIC_EVENTS_PER_NODE) return;
  diagnosticEventCounts.set(key, count + 1);
  appendJobEvent(jobId, 'node.diagnostic', {
    nodeId,
    payload: { kind, tool: described.tool || null, display: described.display || kind, index: described.index ?? null, bytes: described.bytes ?? null,execution_id:described.execution_id },
  });
}

// Normalize a worker failure into a stable, UI-displayable category so a
// provider failure and a blocked worker are never confused. Transient
// provider outages get their own bucket; cancellation and interruption are
// set explicitly by the dispatcher and never inferred here. No automatic
// retries are performed in this iteration.
const QUOTA_PATTERN = /quota (reached|exceeded|exhausted)|(individual|daily|weekly|monthly|usage) (quota|limit) (reached|exceeded|hit)|usage limit|out of (credits|quota)|insufficient[_ ]quota|resource[_ ]?exhausted|credit balance is too low|limit (reached|exceeded).{0,40}reset/i;
// When a quota error says it resets ("Resets in 1h13m", "try again in 45s", "resets at
// 2026-11-19T14:05Z" / "at 3:05 PM"), the time as ISO; else null.
function quotaResetsAt(message, now = Date.now()) {
  const text = String(message || '');
  const rel = /(?:resets?|try again|retry|available again)\s+in\s+((?:\d+\s*(?:d|h|m|s|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)\s*,?\s*(?:and\s*)?)+)/i.exec(text);
  if (rel) {
    let ms = 0;
    for (const [, n, unit] of rel[1].matchAll(/(\d+)\s*(d|h|m|s|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)/gi)) {
      const u = unit.toLowerCase()[0];
      ms += Number(n) * (u === 'd' ? 86_400_000 : u === 'h' ? 3_600_000 : u === 'm' ? 60_000 : 1_000);
    }
    if (ms > 0) return new Date(now + ms).toISOString();
  }
  const abs = /resets?\s+(?:at|on)\s+(\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(text);
  if (abs && !Number.isNaN(Date.parse(abs[1]))) return new Date(Date.parse(abs[1])).toISOString();
  return null;
}
function classifyError(message) {
  const text = String(message || '');
  if (/exceeded the .* time limit|stopped as stalled/i.test(text)) return 'timeout';
  if (/\bcould not start\b/i.test(text)) return 'startup_failure';
  if (/reported that it could not complete the work/i.test(text)) return 'worker_blocked';
  if (/did not produce a valid handoff|handoff exceeds/i.test(text)) return 'handoff_missing';
  if (/skill .* cannot be read|invalid skill assignment|assigned skill .* was not found|Failed to snapshot assigned skill/i.test(text)) return 'skill_unreadable';
  if (/did not match the worker result contract|was not valid JSON|malformed|no structured result|no final result|invalid\b.*\bstatus|did not return a valid result/i.test(text)) return 'contract_violation';
  if (QUOTA_PATTERN.test(text)) return 'quota_exhausted';
  if (/rate.?limit|429|temporarily unavailable|overloaded|bad gateway|502|503|service unavailable|socket hang up|ECONNRESET|ETIMEDOUT/i.test(text)) return 'transient';
  if (/denied actions|reported an error|exited with code|provider rejected/i.test(text)) return 'provider_failure';
  return 'unknown';
}

function sanitizeCancelReason(value) {
  const text = String(value || '').trim() || 'Canceled by user.';
  return text.length <= MAX_CANCEL_REASON_CHARS ? text : `${text.slice(0, MAX_CANCEL_REASON_CHARS)}…[truncated]`;
}

function finishNodeTiming(node) {
  node.finished_at = new Date().toISOString();
  if (node.started_at) {
    const ms = Date.parse(node.finished_at) - Date.parse(node.started_at);
    node.duration_ms = Number.isFinite(ms) && ms >= 0 ? ms : null;
  } else {
    node.duration_ms = null;
  }
}

// Single terminal-failure writer for a node: keeps node timing, error
// category, legacy discovery/coder columns, and durable events in one place.
// Ends a job as failed. With `workerId` that worker is marked as the cause (it reported
// that the work cannot be done, or the runtime failed during its turn); otherwise every
// worker keeps the outcome of its own last turn (the Queen closed the job as not done).
// A room nobody was spawned into fails on a placeholder for the Queen.
function failJob(jobId, nodeRuns, { error, errorCategory, workerId = null, eventType = 'node.failed' }) {
  if (!nodeRuns.length) { nodeRuns.push(newNodeRun({ id: 'queen', name: 'Queen' })); workerId = 'queen'; }
  const cause = workerId ? nodeRuns.find((n) => n.id === workerId) : null;
  for (const n of nodeRuns) if (n !== cause && (n.status === 'pending' || !n.status)) n.status = 'skipped';
  if (cause) {
    finishNodeTiming(cause);
    Object.assign(cause, { status: 'failed', error, error_category: errorCategory });
    appendJobEvent(jobId, eventType, { nodeId: cause.id, payload: { duration_ms: cause.duration_ms, error_category: errorCategory, error: sanitizeUntrustedText(error, MAX_ACTIVITY_CHARS) } });
  }
  // Durable events first, then the broadcast: the live terminal frame must carry a
  // last_event_seq that already includes the final events.
  appendJobEvent(jobId, 'job.finished', { payload: { status: 'failed', error_category: errorCategory } });
  updateJob(jobId, { status: 'failed', error, error_category: errorCategory, activity: cause ? `${cause.name || cause.id} failed` : 'Closed as not done', node_runs_json: JSON.stringify(nodeRuns) }, { immediate: true });
  releaseJobState(jobId);
}

// --- Task 2: terminal writers for cancel / interrupt ------------------------
// Nodes stay in the existing pending/running/succeeded/failed vocabulary:
// the active node becomes failed with error_category canceled|interrupted,
// while the job itself reaches the distinct terminal status. Later nodes are
// never started. Every message states that partial edits may remain.
function finishJobCanceled(jobId, { nodeRuns = null, runningIndex = -1, reason = 'Canceled by user.' } = {}) {
  const current = jobSelect.get(jobId);
  if (!current || isTerminalStatus(current.status)) return jobSelect.get(jobId);
  const safeReason = sanitizeCancelReason(reason);
  const message = `${safeReason} ${PARTIAL_CHANGES_NOTE}`;
  let runs = nodeRuns;
  if (!runs && current.node_runs_json) {
    try { runs = JSON.parse(current.node_runs_json); } catch { runs = null; }
  }
  if (Array.isArray(runs) && runningIndex >= 0 && runs[runningIndex]) {
    finishNodeTiming(runs[runningIndex]);
    runs[runningIndex].status = 'failed';
    runs[runningIndex].error = message;
    runs[runningIndex].error_category = 'canceled';
    appendJobEvent(jobId, 'node.failed', {
      nodeId: runs[runningIndex].id,
      payload: { duration_ms: runs[runningIndex].duration_ms, error_category: 'canceled', error: sanitizeUntrustedText(message, MAX_ACTIVITY_CHARS) },
    });
  }
  appendJobEvent(jobId, 'job.canceled', { payload: { reason: safeReason } });
  appendJobEvent(jobId, 'job.finished', { payload: { status: 'canceled', error_category: 'canceled' } });
  updateJob(jobId, {
    status: 'canceled',
    error: message,
    activity: 'Canceled',
    ...(runs ? { node_runs_json: JSON.stringify(runs) } : {}),
  }, { immediate: true });
  releaseJobState(jobId);
  return jobSelect.get(jobId);
}

function finishJobInterrupted(jobId, { nodeRuns = null, runningIndex = -1, reason } = {}) {
  const current = jobSelect.get(jobId);
  if (!current || isTerminalStatus(current.status)) return jobSelect.get(jobId);
  const safeReason = String(reason || 'Service stopped during execution; the worker may have partially edited files.').slice(0, 500);
  const message = `${safeReason} ${PARTIAL_CHANGES_NOTE}`;
  let runs = nodeRuns;
  if (!runs && current.node_runs_json) {
    try { runs = JSON.parse(current.node_runs_json); } catch { runs = null; }
  }
  if (Array.isArray(runs)) {
    const idx = runningIndex >= 0 ? runningIndex : runs.findIndex((n) => n.status === 'running');
    if (idx >= 0 && runs[idx]) {
      finishNodeTiming(runs[idx]);
      runs[idx].status = 'failed';
      runs[idx].error = message;
      runs[idx].error_category = 'interrupted';
      appendJobEvent(jobId, 'node.failed', {
        nodeId: runs[idx].id,
        payload: { duration_ms: runs[idx].duration_ms, error_category: 'interrupted', error: sanitizeUntrustedText(message, MAX_ACTIVITY_CHARS) },
      });
    }
  }
  appendJobEvent(jobId, 'job.interrupted', { payload: { reason: safeReason } });
  appendJobEvent(jobId, 'job.finished', { payload: { status: 'interrupted', error_category: 'interrupted' } });

  updateJob(jobId, {
    status: 'interrupted',
    error: message,
    activity: 'Interrupted',
    ...(runs ? { node_runs_json: JSON.stringify(runs) } : {}),
  }, { immediate: true });
  releaseJobState(jobId);
  return jobSelect.get(jobId);
}

// --- Task 2: dispatcher ------------------------------------------------------
function getQueuedJobsOrdered() {
  try {
    return db.prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at ASC, job_id ASC").all();
  } catch {
    return [];
  }
}

function getQueueInfo(jobId) {
  try {
    const queued = getQueuedJobsOrdered();
    const index = queued.findIndex((row) => row.job_id === jobId);
    if (index === -1) return { queue_position: null, wait_reason: null };
    const row = queued[index];
    const root = row.project_root || canonicalProjectRoot;
    const holder = activeTargets.get(root);
    let waitReason;
    if (holder && holder !== jobId) {
      waitReason = `waiting for target ${root} (active job ${String(holder).slice(0, 8)})`;
    } else if (activeJobs.size >= maxActiveJobs) {
      waitReason = `waiting for capacity (${activeJobs.size}/${maxActiveJobs} active)`;
    } else {
      waitReason = 'ready to start';
    }
    return { queue_position: index + 1, wait_reason: waitReason };
  } catch {
    return { queue_position: null, wait_reason: null };
  }
}

function describeDispatcher() {
  const queued = getQueuedJobsOrdered();
  return {
    max_active_jobs: maxActiveJobs,
    active_jobs: [...activeJobs],
    active_targets: Object.fromEntries(activeTargets),
    queued: queued.map((row, index) => {
      const root = row.project_root || canonicalProjectRoot;
      const holder = activeTargets.get(root);
      let waitReason;
      if (holder && holder !== row.job_id) waitReason = `waiting for target ${root}`;
      else if (activeJobs.size >= maxActiveJobs) waitReason = `waiting for capacity (${activeJobs.size}/${maxActiveJobs} active)`;
      else waitReason = 'ready to start';
      return { job_id: row.job_id, position: index + 1, project_root: root, wait_reason: waitReason };
    }),
  };
}

function broadcastQueuedJobs() {
  // Queued jobs never hold a slot, but their visible position changes when
  // other jobs start or finish. Push the latest frame so SSE clients converge
  // without waiting for a refetch. No DB writes here.
  if (sseClients.size === 0) return;
  try {
    for (const row of getQueuedJobsOrdered()) {
      const latest = jobSelect.get(row.job_id);
      if (latest) sendJobFrame(latest, 'job-updated');
    }
  } catch {}
}

function tryDispatch() {
  if (!dispatchingEnabled || shuttingDown) return;
  if (activeJobs.size >= maxActiveJobs) return;
  const queued = getQueuedJobsOrdered();
  for (const row of queued) {
    if (activeJobs.size >= maxActiveJobs) break;
    // Re-read: a cancel may have landed after the ordered snapshot.
    const fresh = jobSelect.get(row.job_id);
    if (!fresh || fresh.status !== 'queued') continue;
    const root = fresh.project_root || canonicalProjectRoot;
    if (activeTargets.has(root) || activeJobs.has(row.job_id)) continue;
    activeJobs.add(row.job_id);
    activeTargets.set(root, row.job_id);
    runJobOwned(row.job_id, root).catch(error => {
      const current=jobSelect.get(row.job_id);if(current?.status !== 'running') return;
      const runs=parseJson(current.node_runs_json,[]),idx=Math.max(0,runs.findIndex(r=>r.status === 'running'));
      failJob(row.job_id, runs, { error: scrubOpaqueTokens(error.message || 'Runtime failed.'), errorCategory: 'runtime_failure', workerId: runs[idx]?.id || null });
    }).finally(() => {
      activeJobs.delete(row.job_id);
      if (activeTargets.get(root) === row.job_id) activeTargets.delete(root);
      broadcastQueuedJobs();
      if (!shuttingDown) tryDispatch();
      else checkShutdownDrained();
    });
  }
  broadcastQueuedJobs();
}

function cancelJob(jobId, reason) {
  const row = jobSelect.get(jobId);
  if (!row) return { status: 404, error: 'Job not found.' };
  if (isTerminalStatus(row.status)) return { status: 200, job: publicJob(jobSelect.get(jobId)), idempotent_replay: true };
  const safeReason = sanitizeCancelReason(reason);
  if (row.status === 'queued') {
    let runs = null;
    try { runs = row.node_runs_json ? JSON.parse(row.node_runs_json) : null; } catch { runs = null; }
    const message = `${safeReason} ${PARTIAL_CHANGES_NOTE}`;
    // Atomic queued -> canceled gate against a concurrent dispatch start.
    // Only the winner proceeds; the loser re-reads (dispatch won -> running
    // path below, cancel won -> runJobOwned aborts on status check).
    let claimed = false;
    try {
      const result = db.prepare(
        "UPDATE jobs SET status = 'canceled', error = ?, activity = 'Canceled before start', updated_at = ? WHERE job_id = ? AND status = 'queued'"
      ).run(message, new Date().toISOString(), jobId);
      claimed = result.changes === 1;
    } catch { claimed = false; }
    if (!claimed) {
      const rerow = jobSelect.get(jobId);
      if (!rerow) return { status: 404, error: 'Job not found.' };
      if (rerow.status === 'queued') return { status: 200, job: publicJob(rerow) };
      return cancelJob(jobId, reason);
    }
    appendJobEvent(jobId, 'job.canceled', { payload: { reason: safeReason } });
    appendJobEvent(jobId, 'job.finished', { payload: { status: 'canceled', error_category: 'canceled' } });
    broadcastJob(jobSelect.get(jobId), 'job-updated', { immediate: true });
    releaseJobState(jobId);
    tryDispatch();
    return { status: 200, job: publicJob(jobSelect.get(jobId)) };
  }
  // Running: record intent first so the in-flight adapter rejection cannot
  // overwrite the cancel with a provider failure (cancel wins the race).
  // Capture pgids (not child objects) for SIGKILL escalation: the leader may
  // exit on SIGTERM while a descendant ignores it, and killProcessTree()
  // refuses to signal via an exited child. The terminal writer below releases
  // the tracking maps, so the timer must own the pgids.
  const cancelPgids = jobGroupEntries(jobId).map((group) => group.pgid);
  cancelRequested.set(jobId, safeReason);
  killJobTrees(jobId, 'SIGTERM');
  const escalate = setTimeout(() => {
    for (const pgid of cancelPgids) killProcessGroup(pgid, 'SIGKILL');
  }, cancelKillGraceMs);
  if (typeof escalate?.unref === 'function') escalate.unref();
  let runs = null;
  try { runs = row.node_runs_json ? JSON.parse(row.node_runs_json) : null; } catch { runs = null; }
  const runningIndex = Array.isArray(runs) ? runs.findIndex((n) => n.status === 'running') : -1;
  finishJobCanceled(jobId, { nodeRuns: runs, runningIndex, reason: safeReason });
  untrackJobChildren(jobId);
  return { status: 200, job: publicJob(jobSelect.get(jobId)) };
}

function summarizeNodeRun(node) {
  return {
    id: node.id,
    name: node.name,
    adapter: node.type,
    model: node.model,
    status: node.status,
    started_at: node.started_at || null,
    finished_at: node.finished_at || null,
    duration_ms: typeof node.duration_ms === 'number' ? node.duration_ms : null,
    exit: node.exit && typeof node.exit === 'object' ? node.exit : null,
    error_category: node.error_category || null,
  };
}

function buildJobSummary(row) {
  const nodeRuns = publicJob(row).node_runs;
  const nodes = (Array.isArray(nodeRuns) ? nodeRuns : []).map(summarizeNodeRun);
  let queueMs = null;
  const firstStart = nodes.map((n) => n.started_at).filter(Boolean).sort()[0];
  if (firstStart && row.created_at) {
    const ms = Date.parse(firstStart) - Date.parse(row.created_at);
    if (Number.isFinite(ms) && ms >= 0) queueMs = ms;
  }
  const failedNode = [...nodes].reverse().find((n) => n.status === 'failed');
  const queueInfo = row.status === 'queued' ? getQueueInfo(row.job_id) : { queue_position: null, wait_reason: null };
  return {
    ...jobRuntime(row),
    job_id: row.job_id, submission_id: row.submission_id, project_root: row.project_root || canonicalProjectRoot,
    status: row.status, activity: row.activity, queue_ms: queueMs, queue_position: queueInfo.queue_position, wait_reason: queueInfo.wait_reason,
    created_at: row.created_at, updated_at: row.updated_at, error: row.error, error_category: failedNode?.error_category || row.error_category || null,
    nodes, last_event_seq: getLastEventSeq(row.job_id),
  };
}

async function getModelCatalog(force = false) {
  const ids = listAdapterIds();
  const now = Date.now();
  const cachedReady = ids.every((id) => modelsCache[id]);
  if (!force && modelsCache.at && (now - modelsCache.at) < MODELS_TTL_MS && cachedReady) {
    return { ...Object.fromEntries(ids.map((id) => [id, modelsCache[id]])), cached_at: new Date(modelsCache.at).toISOString(), errors: modelsCache.errors };
  }
  const settled = await Promise.allSettled(
    ids.map((id) => listAdapterModels(id, {
      timeoutMs: MODELS_TIMEOUT_MS,
      maxBuffer: MODELS_MAX_BUFFER,
      cwd: canonicalProjectRoot,
      env: process.env,
    })));
  const errors = {};
  const result = {};
  ids.forEach((id, index) => {
    const entry = settled[index];
    if (entry.status === 'fulfilled') {
      modelsCache[id] = entry.value;
      result[id] = entry.value;
    } else {
      modelsCache[id] ||= [];
      result[id] = modelsCache[id];
      errors[id] = entry.reason?.message || `Could not list ${id} models.`;
    }
  });
  if (ids.some((id) => modelsCache[id])) {
    modelsCache.at = Date.now();
    modelsCache.errors = errors;
  }
  return {
    ...Object.fromEntries(ids.map((id) => [id, result[id] || []])),
    cached_at: modelsCache.at ? new Date(modelsCache.at).toISOString() : null,
    errors,
  };
}

async function pickDirectoryWithFileManager() {
  const env = {
    ...process.env,
    DISPLAY: process.env.DISPLAY || ':0',
  };

  if (isWindows) {
    // The standard folder dialog through PowerShell; an empty result is a cancel.
    const script = 'Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; '
      + "$d.Description = 'Choose Skill Directory'; $d.SelectedPath = $env:QUEEN_PICK_START; "
      + "if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }";
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script],
      { env: { ...process.env, QUEEN_PICK_START: canonicalProjectRoot }, timeout: 120_000, windowsHide: true });
    return stdout.trim() || null;
  }

  // Try zenity first
  try {
    const { stdout } = await execFileAsync('zenity', [
      '--file-selection',
      '--directory',
      '--title=Choose Skill Directory',
      `--filename=${canonicalProjectRoot}/`,
    ], { env, timeout: 120_000 });
    const chosen = stdout.trim();
    return chosen || null;
  } catch (err) {
    if (err.status === 1 || err.code === 1) return null; // Cancel
    if (err.code !== 'ENOENT' && err.status !== 1) {
      if (err.code === 'ETIMEDOUT') return null;
    }
  }

  // Try kdialog
  try {
    const { stdout } = await execFileAsync('kdialog', [
      '--getexistingdirectory',
      canonicalProjectRoot,
      '--title',
      'Choose Skill Directory',
    ], { env, timeout: 120_000 });
    const chosen = stdout.trim();
    return chosen || null;
  } catch (err) {
    if (err.status === 1 || err.code === 1) return null;
  }

  throw new Error('No native file manager dialog available on host.');
}

async function importSkillFromPath(sourceDir) {
  if (!sourceDir || typeof sourceDir !== 'string' || !sourceDir.trim()) {
    throw new Error('Skill source path is required.');
  }
  let resolved = path.resolve(sourceDir.trim());
  let st;
  try {
    st = await lstat(resolved);
  } catch {
    throw new Error(`Skill source path does not exist: ${sourceDir}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Skill source path is a symbolic link, which is not permitted: ${sourceDir}`);
  }
  if (st.isFile() && path.basename(resolved).toLowerCase() === 'skill.md') {
    resolved = path.dirname(resolved);
    st = await lstat(resolved);
  }
  if (!st.isDirectory()) {
    throw new Error(`Skill source path is not a directory: ${sourceDir}`);
  }

  // Reject self-imports: source cannot be inside or equal to the warehouse directory
  const resolvedWarehouse = path.resolve(warehouseSkillsDir);
  if (resolved === resolvedWarehouse || resolved.startsWith(resolvedWarehouse + path.sep)) {
    throw new Error('Cannot import a skill from within the Queen warehouse (self-import is rejected).');
  }

  // Reject symlinks inside the skill directory to ensure self-contained copies
  await assertNoSymlinks(resolved, 'Skill source directory');

  const skillMdPath = path.join(resolved, 'SKILL.md');
  let skillMdContent;
  try {
    skillMdContent = await readFile(skillMdPath, 'utf8');
  } catch {
    throw new Error(`Directory does not contain a readable SKILL.md: ${sourceDir}`);
  }

  const parsed = parseSkillMd(skillMdContent);
  if (!parsed || !parsed.name || !parsed.description) {
    throw new Error(`SKILL.md in ${sourceDir} must define both a name and description.`);
  }

  const skillId = parsed.name
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '') || randomUUID();

  if (!WORKER_ID_REGEX.test(skillId)) {
    throw new Error(`Computed skill ID '${skillId}' is invalid.`);
  }

  const targetDir = path.join(warehouseSkillsDir, skillId);
  try {
    await access(targetDir, fsConstants.F_OK);
    // targetDir exists: reject name collisions and silent overwrites!
    throw new Error(`A skill with ID '${skillId}' already exists in the warehouse. Name collisions and silent overwrites are rejected.`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // Atomic import: copy into temporary staging directory first, then rename upon complete success
  await mkdir(warehouseSkillsDir, { recursive: true, mode: 0o700 });
  const stagingDir = path.join(warehouseSkillsDir, `.staging-${skillId}-${randomUUID()}`);
  try {
    await cp(resolved, stagingDir, { recursive: true });

    // Assert staged copy has no symlinks and contains readable SKILL.md
    await assertNoSymlinks(stagingDir, 'Staged skill copy');
    await access(path.join(stagingDir, 'SKILL.md'), fsConstants.R_OK);

    const metadata = {
      id: skillId,
      name: parsed.name,
      description: parsed.description,
      source_path: resolved,
      imported_at: new Date().toISOString(),
    };

    await writeFile(path.join(stagingDir, 'skill.json'), JSON.stringify(metadata, null, 2), { mode: 0o600 });

    // Re-verify target directory does not exist right before atomic rename
    try {
      await access(targetDir, fsConstants.F_OK);
      throw new Error(`A skill with ID '${skillId}' already exists in the warehouse. Name collisions and silent overwrites are rejected.`);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    // Atomically publish staged directory to final warehouse location
    await rename(stagingDir, targetDir);

    return {
      id: skillId,
      name: parsed.name,
      description: parsed.description,
      imported_at: metadata.imported_at,
      path: targetDir,
      skill_md_path: path.join(targetDir, 'SKILL.md'),
    };
  } finally {
    // If stagingDir still exists (copy failed or threw), clean it up completely so no partial skill remains
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function listWarehouseSkills() {
  const skills = [];
  let entries = [];
  try {
    entries = await readdir(warehouseSkillsDir, { withFileTypes: true });
  } catch {}

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(warehouseSkillsDir, entry.name);
    try {
      const skillJsonPath = path.join(skillDir, 'skill.json');
      let meta = null;
      try {
        meta = JSON.parse(await readFile(skillJsonPath, 'utf8'));
      } catch {
        const mdContent = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8');
        const parsed = parseSkillMd(mdContent);
        if (parsed) {
          meta = {
            id: entry.name,
            name: parsed.name,
            description: parsed.description,
            imported_at: new Date().toISOString(),
            source_path: '',
          };
        }
      }
      if (meta && meta.name) {
        skills.push({
          id: meta.id || entry.name,
          name: meta.name,
          description: meta.description || '',
          imported_at: meta.imported_at,
          path: skillDir,
          skill_md_path: path.join(skillDir, 'SKILL.md'),
        });
      }
    } catch {}
  }

  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

async function getWarehouseSkill(skillId) {
  if (!isValidWorkerId(skillId)) return null;
  const skillDir = path.join(warehouseSkillsDir, skillId);
  try {
    const skillJsonPath = path.join(skillDir, 'skill.json');
    const meta = JSON.parse(await readFile(skillJsonPath, 'utf8'));
    return {
      id: meta.id || skillId,
      name: meta.name,
      description: meta.description || '',
      imported_at: meta.imported_at,
      path: skillDir,
      skill_md_path: path.join(skillDir, 'SKILL.md'),
    };
  } catch {
    try {
      const mdContent = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8');
      const parsed = parseSkillMd(mdContent);
      if (parsed) {
        return {
          id: skillId,
          name: parsed.name,
          description: parsed.description || '',
          imported_at: new Date().toISOString(),
          path: skillDir,
          skill_md_path: path.join(skillDir, 'SKILL.md'),
        };
      }
    } catch {}
  }
  return null;
}

// Copies one warehouse skill into a job's snapshot (once per job) and returns the entry
// a worker's prompt uses; short skills carry their text inline. `{ error }` on failure.
async function snapshotSkill(jobId, skillId, ownerLabel) {
  const warehouseSkill = await getWarehouseSkill(skillId);
  if (!warehouseSkill) return { error: `${ownerLabel} assigned skill '${skillId}' was not found in the warehouse.` };
  const targetSkillDir = path.join(dataDir, 'jobs', jobId, 'snapshot', 'skills', skillId);
  try {
    await access(targetSkillDir, fsConstants.F_OK);
  } catch {
    try {
      await mkdir(path.dirname(targetSkillDir), { recursive: true, mode: 0o700 });
      await assertNoSymlinks(warehouseSkill.path, `Warehouse skill '${skillId}'`);
      await cp(warehouseSkill.path, targetSkillDir, { recursive: true });
      await assertNoSymlinks(targetSkillDir, `Job snapshot skill '${skillId}'`);
    } catch (err) {
      return { error: `Failed to snapshot assigned skill '${skillId}': ${err.message}` };
    }
  }
  const snapshotSkillMd = path.join(targetSkillDir, 'SKILL.md');
  let markdown;
  try { markdown = await readFile(snapshotSkillMd, 'utf8'); }
  catch { return { error: `Failed to read SKILL.md for assigned skill '${skillId}' in job snapshot.` }; }
  const inline = inlineSkillText(markdown);
  return { id: skillId, name: warehouseSkill.name, description: warehouseSkill.description,
    snapshotPath: snapshotSkillMd, snapshotDir: targetSkillDir, ...(inline ? { inline } : {}) };
}

const jobSelect = db.prepare('SELECT * FROM jobs WHERE job_id = ?');
const jobBySubmission = db.prepare('SELECT * FROM jobs WHERE submission_id = ?');
// Lists carry only what a run list shows; the snapshots, node runs and results
// are loaded per job (`GET /v1/jobs/<id>`).
const JOB_LIST_MAX = 200;
const jobsList = db.prepare(`SELECT job_id, submission_id, project_root, status, activity, error, created_at, updated_at,
  substr(work_order, 1, 500) AS work_order
  FROM jobs WHERE (?1 IS NULL OR status = ?1) ORDER BY created_at DESC LIMIT ?2`);
function listedJobs({ status = null, limit = 100 } = {}) {
  return jobsList.all(status, Math.min(Math.max(1, limit), JOB_LIST_MAX)).map((row) => {
    const queue = row.status === 'queued' ? getQueueInfo(row.job_id) : { queue_position: null, wait_reason: null };
    return { ...row, project_root: row.project_root || canonicalProjectRoot, error: typeof row.error === 'string' ? row.error.slice(0, 300) : row.error,
      queue_position: queue.queue_position, wait_reason: queue.wait_reason, partial: true };
  });
}
// Task 2 recovery runs after all helpers are defined (see recoverAfterRestart
// near server startup): queued jobs stay queued and resume; running jobs are
// marked interrupted with uncertainty and never replayed. Legacy failed rows
// are left unchanged.
const restartRunningJobs = db.prepare("SELECT job_id FROM jobs WHERE status = 'running'").all().map((r) => r.job_id);

// Acceptance checks validation
const ACCEPTANCE_CHECK_TYPES = new Set([
  'required_text',
  'forbidden_text',
  'expected_files',
  'forbidden_files',
  'allowed_changed_paths',
  'git_diff_clean',
  'verification_command',
]);

const MAX_CHECKS = 20;
const MAX_CHECK_ID_LENGTH = 100;
const MAX_CONFIG_CHARS = 10_000;
const MAX_VERIFICATION_COMMAND_ARGS = 50;
const MAX_VERIFICATION_COMMAND_ARG_LENGTH = 500;
const MAX_VERIFICATION_TIMEOUT_MS = 300_000; // 5 minutes
const MAX_BASELINE_BYTES = 2 * 1024 * 1024; // 2 MB

function publicJob(row) {
  const nodeRuns = parseJson(row.node_runs_json, []);
  const runs = Array.isArray(nodeRuns) ? nodeRuns : [];
  let result = null;
  if (row.result_json) { try { result = JSON.parse(row.result_json); } catch { result = row.result_json; } }
  const queueInfo = row.status === 'queued' ? getQueueInfo(row.job_id) : { queue_position: null, wait_reason: null };
  return {
    ...jobRuntime(row),
    job_id: row.job_id, submission_id: row.submission_id, project_root: row.project_root || canonicalProjectRoot,
    work_order: row.work_order, status: row.status, node_runs: runs, activity: row.activity, result, error: row.error, error_category: row.error_category || null,
    queue_position: queueInfo.queue_position, wait_reason: queueInfo.wait_reason,
    created_at: row.created_at, updated_at: row.updated_at, last_event_seq: getLastEventSeq(row.job_id),
    ...(jobVerify(row) ? { verify: jobVerify(row).commands } : {}),
  };
}

function send(res, status, value, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
}

function localOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && Number(parsed.port || 80) === port;
  } catch { return false; }
}

function hasSession(req) {
  return (req.headers.cookie || '').split(';').some((part) => part.trim() === `queen_session=${serviceToken}`);
}

// Workers get a token scoped to their own job, never the service token: they
// may read and deliver their own report, but only the Queen (or the user)
// changes workflows, skills, personalities, or starts and cancels jobs.
const WORKER_TOKEN_PREFIX = 'queen-worker';
function workerToken(jobId) {
  return `${WORKER_TOKEN_PREFIX}.${jobId}.${createHmac('sha256', serviceToken).update(`worker:${jobId}`).digest('hex')}`;
}
function workerTokenJob(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith(`Bearer ${WORKER_TOKEN_PREFIX}.`)) return null;
  const [, jobId] = auth.slice('Bearer '.length).split('.');
  return jobId && auth === `Bearer ${workerToken(jobId)}` ? jobId : null;
}

function authorized(req, mutation = false) {
  if (req.headers.origin && !localOrigin(req)) return false;
  const bearer = req.headers.authorization === `Bearer ${serviceToken}`;
  if (bearer) return true;
  return hasSession(req) && (!mutation || (localOrigin(req) && (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin')));
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > 1_000_000) throw Object.assign(new Error('Request body exceeds 1 MB.'), { statusCode: 413 });
  }
  try {
    return JSON.parse(body || '{}');
  } catch {
    throw Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 });
  }
}

// Open /v1/jobs/events streams, notified on every job insert or update.
const sseClients = new Set();
const sseSinks = new Map(); // SSE response -> bounded sink (see sse-client.js)
// Live-update broadcasts are coalesced per job: high-frequency activity must
// not grow SSE buffers without bound. job-created and terminal (immediate)
// frames always go out at once; job-updated frames are limited to one window
// with a trailing flush of the latest state.
const BROADCAST_THROTTLE_MS = 500;
const SSE_HEARTBEAT_MS = Math.max(25, Number(process.env.QUEEN_SSE_HEARTBEAT_MS || 15_000) || 15_000);
const broadcastState = new Map(); // jobId -> { lastAt, timer }
const lastStatusSignature = new Map(); // jobId -> job status + node statuses

function statusSignature(row) {
  let nodes = '';
  try {
    nodes = (JSON.parse(row.node_runs_json || '[]') || []).map((n) => `${n.id}:${n.status}`).join(',');
  } catch {}
  return `${row.status}|${nodes}`;
}

function sendJobFrame(row, event) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(publicJob(row))}\n\n`;
  for (const res of [...sseClients]) {
    let sink = sseSinks.get(res);
    if (!sink) {
      sink = createSseSink(res);
      sseSinks.set(res, sink);
    }
    sink.write(frame);
    if (sink.isClosed()) {
      sseClients.delete(res);
      sseSinks.delete(res);
    }
  }
}

function broadcastJob(row, event = 'job-updated', { immediate = false } = {}) {
  if (!row || sseClients.size === 0) return;
  const jobId = row.job_id;
  if (event !== 'job-updated' || immediate) {
    const state = broadcastState.get(jobId);
    if (state?.timer) clearTimeout(state.timer);
    broadcastState.set(jobId, { lastAt: Date.now(), timer: null });
    const latest = jobSelect.get(jobId);
    sendJobFrame(latest || row, event);
    return;
  }
  const now = Date.now();
  const state = broadcastState.get(jobId) || { lastAt: 0, timer: null };
  if (now - state.lastAt >= BROADCAST_THROTTLE_MS) {
    state.lastAt = now;
    broadcastState.set(jobId, state);
    const latest = jobSelect.get(jobId);
    sendJobFrame(latest || row, event);
    return;
  }
  broadcastState.set(jobId, state);
  if (!state.timer) {
    state.timer = setTimeout(() => {
      broadcastState.set(jobId, { lastAt: Date.now(), timer: null });
      if (sseClients.size === 0) return;
      const latest = jobSelect.get(jobId);
      if (latest) sendJobFrame(latest, event);
    }, BROADCAST_THROTTLE_MS - (now - state.lastAt));
    if (typeof state.timer.unref === 'function') state.timer.unref();
  }
}

function updateJob(jobId, fields, { immediate = false } = {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (fields.node_runs_json) for (const run of parseJson(fields.node_runs_json,[])) persistExecution(jobId,run);
    if (fields.status && isTerminalStatus(fields.status)) {
      fields.active_execution_id=null;
      for(const run of executionsFor(jobId).filter(e=>e.status === 'running')) {
        finishNodeTiming(run);run.status='failed';run.error=fields.error || 'Execution stopped.';run.error_category=fields.status;
        persistExecution(jobId,run);
      }
    }
    const keys = Object.keys(fields);
    const assignments = keys.map((key) => `${key} = ?`).join(', ');
    db.prepare(`UPDATE jobs SET ${assignments}, updated_at = ? WHERE job_id = ?`)
      .run(...keys.map((key) => fields[key]), new Date().toISOString(), jobId);
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
  const row = jobSelect.get(jobId);
  // Status transitions (job or any node) are meaningful live signals and
  // always broadcast at once; only pure-activity repeats are throttled.
  const signature = row ? statusSignature(row) : '';
  const transitioned = lastStatusSignature.get(jobId) !== signature;
  lastStatusSignature.set(jobId, signature);
  broadcastJob(row, 'job-updated', { immediate: immediate || transitioned });
}

// Adapter errors that mean "exited cleanly but the final report was unusable".
// A worker's own control: only `queenctl complete --blocked`, which ends the job as
// failed when the work cannot be done. Everything else is a report to the Queen.
function acceptWorkerControl(jobId, nodeId, body, kind) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, error: 'Control must be a JSON object.' };
  const row = jobSelect.get(jobId);
  if (!row) return { status: 404, error: 'Job not found.' };
  if (!(kind === 'finish' && body.status === 'blocked')) return { status: 409, error: 'The Queen decides when the work is done: end your turn with your report to her (complete --blocked is only for work that cannot be done).' };
  const executionId = body.execution_id;
  const submissionId = body.submission_id;
  if (typeof executionId !== 'string' || typeof submissionId !== 'string' || !submissionId || submissionId.length > 200) return { status: 400, error: 'execution_id and submission_id are required.' };
  const text = body.result;
  if (typeof text !== 'string' || !text.trim() || text.length > 20000) return { status: 400, error: 'result must be nonempty text (max 20,000 characters).' };
  const encoded = JSON.stringify({ execution_id: executionId, node_id: nodeId, result: text.trim(), status: 'blocked' });
  const receipt = db.prepare('SELECT * FROM worker_controls WHERE job_id = ? AND submission_id = ?').get(jobId, submissionId);
  if (receipt) return receipt.payload_json === encoded ? { status: 200, ok: true, job_id: jobId, node_id: nodeId, execution_id: executionId, submission_id: submissionId, idempotent_replay: true } : { status: 409, error: 'Control submission ID is already bound to a different payload.' };
  const run = executionsFor(jobId).find((e) => e.execution_id === executionId);
  if (row.status !== 'running' || run?.node_id !== nodeId || run.status !== 'running') return { status: 409, error: 'Control targets a stale or inactive worker execution.' };
  db.prepare('INSERT INTO worker_controls VALUES(?,?,?,?,?)').run(jobId, submissionId, executionId, 'finish', encoded);
  appendJobEvent(jobId, 'node.completion_recorded', { nodeId, payload: { execution_id: executionId, via: 'cli', status: 'blocked', length: text.trim().length } });
  return { status: 200, ok: true, job_id: jobId, node_id: nodeId, execution_id: executionId, submission_id: submissionId, idempotent_replay: false };
}

// ---- Team room (mode 'room'): see src/room.js for the model. -------------------------
// One in-memory broker state per running room job. Turns run one at a time: the
// starting worker holds the floor; a teammate runs only while a worker waits on its ask.
const roomStates = new Map();
// Work tokens (uncached input + output) each worker has spent in this room.
function roomSpend(jobId) {
  const byWorker = {};
  for (const e of executionsFor(jobId)) if (e.placement === 'room' && e.usage) { const w = byWorker[e.node_id] ||= { work: 0, turns: 0 }; w.work += Math.max(0, e.usage.input - e.usage.cached) + e.usage.output; w.turns += e.usage.turns; }
  return { by_worker: byWorker, work: Object.values(byWorker).reduce((n, w) => n + w.work, 0) };
}
const ROOM_ASK_LIMIT_MS = (() => { const v = Number(process.env.QUEEN_ROOM_ASK_TIMEOUT_MS ?? 900_000); return Number.isFinite(v) && v >= 0 ? v : 900_000; })();
const ROOM_CACHE_MS = 600_000;
const ROOM_RETRY_DELAY_MS = (() => { const v = Number(process.env.QUEEN_ROOM_RETRY_DELAY_MS ?? 3_000); return Number.isFinite(v) && v >= 0 ? v : 3_000; })();
// QUEEN_TURN_SNAPSHOTS=0 turns off the before/after snapshots of each turn (and so diffs and path checks).
const TURN_SNAPSHOTS = process.env.QUEEN_TURN_SNAPSHOTS !== '0';
const workerQueenctl = path.join(workerBinDir, isWindows ? 'queenctl.cmd' : 'queenctl');

function roomRoster(row) {
  const chain = parseJson(row.chain_snapshot_json, []);
  return chain.map((w) => ({ ...w, summary: roleSummary(w) }));
}
// Who a worker may contact. Outside Queen-led jobs: everyone. In a Queen-led job two
// workers can talk when either lists the other in `peers` ('all' or worker IDs, set
// when the Queen spawns it); workers from the workflow default to the mode (led: none,
// led-direct: all).
function roomPeers(row, roster, workerId) {
  if (!isLedMode(row.mode)) return roster.filter((w) => w.id !== workerId);
  const sees = (a, b) => { const p = a.peers ?? (row.mode === 'led-direct' ? 'all' : []); return p === 'all' || (Array.isArray(p) && p.includes(b.id)); };
  const self = roster.find((w) => w.id === workerId);
  return self ? roster.filter((w) => w.id !== workerId && (sees(self, w) || sees(w, self))) : [];
}
const ledBrief = (row, roster, worker, jobId, starter) => buildLedBrief({ worker, roster, workOrder: row.work_order,
  workOrderPath: path.join(dataDir, 'jobs', jobId, 'snapshot', 'work-order.md'), jobId, starter, peers: roomPeers(row, roster, worker.id) });
function addRoomMessage(jobId, { kind, from, to = null, text, askId = null, executionId = null, delivered = false, meta = null }) {
  const seq = (db.prepare('SELECT MAX(seq) AS seq FROM room_messages WHERE job_id = ?').get(jobId)?.seq || 0) + 1;
  const at = new Date().toISOString();
  db.prepare('INSERT INTO room_messages(job_id, seq, at, kind, from_id, to_id, text, ask_id, execution_id, delivered_at, meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(jobId, seq, at, kind, from, to, text, askId, executionId, delivered ? at : null, meta ? JSON.stringify(meta) : null);
  appendJobEvent(jobId, `room.${kind}`, { nodeId: isValidWorkerId(from) ? from : null, payload: { seq, to, ask_id: askId, chars: text.length } });
  if (isValidWorkerId(from)) appendTranscriptEvent(jobId, from, { kind: 'message', role: 'assistant', content: `[${kind}${to ? ` to ${to}` : ''}] ${text}`, milestone: true });
  return seq;
}
function roomMessages(jobId) {
  return db.prepare('SELECT seq, at, kind, from_id, to_id, text, ask_id, delivered_at, meta_json FROM room_messages WHERE job_id = ? ORDER BY seq').all(jobId)
    .map(({ meta_json, ...m }) => ({ ...m, ...(meta_json ? { meta: parseJson(meta_json, null) } : {}) }));
}
// Undelivered notes (tells and late answers) for a worker; delivering marks them read.
function drainRoomInbox(jobId, workerId) {
  const rows = db.prepare("SELECT seq, kind, from_id, text FROM room_messages WHERE job_id = ? AND to_id = ? AND delivered_at IS NULL AND kind IN ('tell','answer') ORDER BY seq").all(jobId, workerId);
  if (rows.length) db.prepare(`UPDATE room_messages SET delivered_at = ? WHERE job_id = ? AND seq IN (${rows.map(() => '?').join(',')})`).run(new Date().toISOString(), jobId, ...rows.map((r) => r.seq));
  return formatNotes(rows);
}
function roomCompletion(jobId) {
  const rows = db.prepare("SELECT payload_json FROM worker_controls WHERE job_id = ? AND kind = 'finish'").all(jobId).map((r) => parseJson(r.payload_json));
  return rows.find((c) => c?.status === 'blocked') || rows.find((c) => c?.status === 'completed') || null;
}

// A worker's run in the job shows its latest turn: running, succeeded (reported) or failed.
function markRoomWorker(jobId, workerId, fields) {
  const nodeRuns = roomStates.get(jobId)?.led?.nodeRuns;
  const run = nodeRuns?.find((n) => n.id === workerId);
  if (!run) return;
  Object.assign(run, fields);
  if (fields.status && fields.status !== 'running') finishNodeTiming(run);
  updateJob(jobId, { node_runs_json: JSON.stringify(nodeRuns) });
}
// One turn of one worker: a fresh or resumed native session, answer = final message.
async function runRoomTurn(jobId, row, worker, prompt, { depth, limitMs, placement = 'room', pass = null }) {
  const state = roomStates.get(jobId);
  const history = executionsFor(jobId);
  const resumeSessionId = history.filter((e) => e.node_id === worker.id && e.session_id).at(-1)?.session_id || null;
  const executionId = randomUUID();
  const paths = executionPaths({ dataDir, jobId, executionId, projectRoot: row.project_root || canonicalProjectRoot });
  await mkdir(paths.execution, { recursive: true, mode: 0o700 });
  await writeFile(paths.prompt, prompt, { mode: 0o600 });
  // What the turn changes: a snapshot of the target before and after it (src/snapshots.js).
  const projectRoot = row.project_root || canonicalProjectRoot;
  const jobDir = path.join(dataDir, 'jobs', jobId);
  let before = null;
  // Turns of other workers running at the same time: their edits land in this turn's
  // snapshots too, so the Queen is told whose work may be mixed in.
  const live = { worker: worker.id, overlap: new Set() };
  for (const other of state.live.values()) { if (other.worker !== worker.id) { other.overlap.add(worker.id); live.overlap.add(other.worker); } }
  state.live.set(executionId, live);
  const recordChanges = async () => {
    state.live.delete(executionId);
    if (!before) return null;
    if (!before.tree) return { unavailable: before.unavailable };
    const after = await snapshotTree(jobDir, projectRoot);
    if (!after.tree) return { unavailable: after.unavailable };
    let files;
    try { files = await changedFiles(jobDir, projectRoot, before.tree, after.tree); } catch (error) { return { unavailable: `diff failed: ${error.message}` }; }
    const allowed = worker.paths?.length ? pathMatcher(worker.paths) : null;
    const outside = allowed ? files.filter((f) => !allowed(f.path)).map((f) => f.path) : [];
    if (outside.length) appendJobEvent(jobId, 'room.outside_paths', { nodeId: worker.id, payload: { execution_id: executionId, files: outside.slice(0, 50) } });
    return { before: before.tree, after: after.tree, count: files.length, files: files.slice(0, 500),
      ...(outside.length ? { outside_paths: outside.slice(0, 100), allowed_paths: worker.paths } : {}), ...(live.overlap.size ? { overlapped: [...live.overlap] } : {}) };
  };
  const run = { execution_id: executionId, node_id: worker.id, placement, sequence: history.length + 1, depth, ...(pass ? { pass } : {}),
    status: 'running', result: null, error: null, error_category: null, session_id: null, resumed_from_session_id: resumeSessionId,
    prompt_path: paths.prompt, paths: { execution: paths.execution, prompt: paths.prompt, stderr: paths.stderr }, started_at: new Date().toISOString() };
  db.prepare('INSERT INTO node_executions VALUES(?,?,?,?,?)').run(executionId, jobId, worker.id, run.sequence, JSON.stringify(run));
  state.stack.push(executionId); state.depth.set(executionId, depth); state.turns += 1;
  db.prepare('UPDATE jobs SET active_execution_id = ? WHERE job_id = ?').run(executionId, jobId);
  appendJobEvent(jobId, 'node.started', { nodeId: worker.id, payload: { adapter: worker.type, model: worker.model, execution_id: executionId, placement, depth, ...(pass ? { pass } : {}) } });
  updateJob(jobId, { activity: `Running ${worker.name}` });
  markRoomWorker(jobId, worker.id, { status: 'running', execution_id: executionId, started_at: run.started_at, finished_at: null, duration_ms: null, error: null, error_category: null });
  appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: `Started ${worker.name}${depth ? ' (answering a teammate)' : ''}.`, execution_id: executionId });
  const cli = worker.type;
  const hook = liveHookCommand(workerQueenctl, cli);
  try {
    // Taken once the turn counts as working, so `wait` never sees a gap.
    if (TURN_SNAPSHOTS) before = await snapshotTree(jobDir, projectRoot);
    const result = await runAdapterWorker(cli, {
      command: getAdapterCommand(cli), cwd: row.project_root || canonicalProjectRoot,
      model: worker.model, effort: worker.effort || '', variant: worker.variant || '',
      prompt, resumeSessionId, completionMode: 'text', getRecordedResult: () => null,
      liveHookCommand: cli === 'claude' || cli === 'codex' ? hook : null,
      stderrPath: paths.stderr, schemaPath: workerSchemaPath,
      timeoutMs: limitMs || printTimeoutMs, timeoutLabel: limitMs ? `${Math.round(limitMs / 1000)}s` : printTimeout,
      onSession: ({ sessionId }) => { run.session_id = sessionId; persistExecution(jobId, run); },
      onUsage: usageRecorder(jobId, run),
      onActivity: (signal) => {
        if (jobSelect.get(jobId)?.status !== 'running') return;
        const described = { ...describeSignal(jobId, worker.id, signal), execution_id: executionId };
        updateJob(jobId, { activity: `${worker.name}: ${described.display}`.slice(0, 300) });
        maybePersistActivity(jobId, worker.id, described);
      },
      onDiagnostic: (signal) => { const d = { ...describeSignal(jobId, worker.id, signal), execution_id: executionId }; if (d.kind) persistDiagnostic(jobId, worker.id, d); },
      onTranscript: (event) => appendTranscriptEvent(jobId, worker.id, { ...event, execution_id: executionId }),
      onSpawn: (child) => trackChild(jobId, worker.id, child, executionId),
      env: { ...prependPath(process.env, workerBinDir), QUEEN_JOB_ID: jobId, QUEEN_NODE_ID: worker.id, QUEEN_EXECUTION_ID: executionId,
        QUEEN_JOB_DIR: paths.job_dir, QUEEN_ROOM: '1', QUEEN_ROOM_DEPTH: String(depth), QUEEN_TOKEN: workerToken(jobId), QUEEN_URL: `http://${host}:${port}` },
    });
    const changes = await recordChanges();
    Object.assign(run, { status: 'succeeded', result: result.result, finished_at: new Date().toISOString(), ...(changes ? { changes } : {}) });
    persistExecution(jobId, run);
    appendTranscriptEvent(jobId, worker.id, { kind: 'result', role: 'assistant', content: result.result, milestone: true, execution_id: executionId });
    appendJobEvent(jobId, 'node.completed', { nodeId: worker.id, payload: { execution_id: executionId, placement } });
    markRoomWorker(jobId, worker.id, { status: 'succeeded', result: result.result, session_id: run.session_id });
    return { ok: true, text: result.result, executionId, changes };
  } catch (error) {
    const message = scrubOpaqueTokens(error?.message || 'Worker process failed.', [worker.model]);
    const category = classifyError(message) === 'quota_exhausted' ? 'quota_exhausted' : (error?.code || classifyError(message));
    const changes = await recordChanges().catch(() => null);
    // Parsed from the provider's own text: scrubbing would redact an ISO time ("T10:00:00Z").
    const resetsAt = category === 'quota_exhausted' ? quotaResetsAt(error?.message || message) : null;
    // Died before doing anything (no session, no tokens, no files): safe to start again.
    const didNothing = !run.session_id && !(run.usage?.turns) && !(changes?.count);
    const retryable = didNothing && !['quota_exhausted', 'timeout', 'contract_violation', 'skill_unreadable', 'worker_blocked'].includes(category);
    Object.assign(run, { status: 'failed', error: message, error_category: category, ...(error?.exit ? { exit: error.exit } : {}), finished_at: new Date().toISOString(), ...(changes ? { changes } : {}) });
    persistExecution(jobId, run);
    appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: `Turn failed: ${message}`, milestone: true, execution_id: executionId });
    appendJobEvent(jobId, 'node.failed', { nodeId: worker.id, payload: { execution_id: executionId, placement, error_category: category, error: sanitizeUntrustedText(message, MAX_ACTIVITY_CHARS) } });
    if (jobSelect.get(jobId)?.status === 'running') markRoomWorker(jobId, worker.id, { status: 'failed', error: message, error_category: category, ...(error?.exit ? { exit: error.exit } : {}) });
    if (resetsAt) Object.assign(run, { resets_at: resetsAt }), persistExecution(jobId, run);
    return { ok: false, error: message, category, executionId, cause: error, changes, resetsAt, retryable };
  } finally {
    state.live.delete(executionId);
    untrackChild(jobId, worker.id);
    state.stack.splice(state.stack.lastIndexOf(executionId), 1);
    if (jobSelect.get(jobId)?.status === 'running') db.prepare('UPDATE jobs SET active_execution_id = ? WHERE job_id = ?').run(state.stack.at(-1) || null, jobId);
    // Nobody working any more: the job waits on the Queen again.
    if (!state.stack.length && state.led && jobSelect.get(jobId)?.status === 'running') updateJob(jobId, { activity: 'Waiting for the Queen' });
  }
}

// queenctl ask: start (or join) an ask and return its id; the client long-polls for the answer.
function roomAsk(jobId, { from, to, text, execution_id: askerExecution }) {
  const row = jobSelect.get(jobId); const state = roomStates.get(jobId);
  if (!row || !isTalkMode(row.mode)) return { status: 409, error: 'This job is not a room.' };
  if (row.status !== 'running' || !state) return { status: 409, error: 'The job is not running.' };
  const roster = roomRoster(row); const target = roster.find((w) => w.id === to);
  const fromQueen = from === 'queen';
  if (!fromQueen && !roster.some((w) => w.id === from)) return { status: 400, error: `Unknown sender '${from}'.` };
  if (typeof text !== 'string' || !text.trim() || text.length > ROOM_MESSAGE_LIMIT) return { status: 400, error: `Message must be nonempty text (max ${ROOM_MESSAGE_LIMIT} characters).` };
  if (!fromQueen && to === 'queen') return isLedMode(row.mode) ? askQueen(jobId, state, { from, text: text.trim(), askerExecution }) : { status: 404, error: 'There is no Queen to ask in this job.' };
  if (!fromQueen && isLedMode(row.mode) && target && !roomPeers(row, roster, from).some((w) => w.id === to)) return { status: 409, error: `In this job the Queen relays between workers: you cannot contact ${to}. Put what you need in your final message and she will pass it on, or ask her (queenctl ask queen "<question>").` };
  if (!target) return { status: 404, error: `No teammate '${to}'. Teammates: ${(fromQueen ? roster : roomPeers(row, roster, from)).map((w) => w.id).join(', ') || 'none'}.` };
  if (to === from) return { status: 400, error: 'You cannot ask yourself.' };
  if (fromQueen) {
    // A message to a worker that is waiting on its own question to the Queen is the answer.
    const waiting = [...state.asks].find(([, a]) => a.to === 'queen' && a.from === to && a.status === 'pending');
    if (waiting) { answerQueenAsk(jobId, state, waiting[0], text.trim()); return { status: 200, ask_id: waiting[0], answered_question: true }; }
  }
  const key = `${from}|${to}|${text.trim()}`;
  const cached = fromQueen ? null : state.answered.get(key);
  if (cached && Date.now() - cached.at < ROOM_CACHE_MS) return { status: 200, ask_id: cached.ask_id, cached: true };
  for (const [askId, ask] of state.asks) if (ask.key === key && ask.status === 'pending') return { status: 200, ask_id: askId, joined: true };
  const depth = (state.depth.get(askerExecution) ?? 0) + 1;
  if (depth > ROOM_MAX_DEPTH) return { status: 409, error: `Nesting limit: you are answering a teammate's ask, and ${to} cannot be asked from inside it. Put what you need in your answer, or use queenctl tell.` };
  const activeIds = new Set(state.stack.map((id) => executionsFor(jobId).find((e) => e.execution_id === id)?.node_id));
  if (activeIds.has(to)) return { status: 409, error: `${to} is waiting on an answer right now (possibly yours), so it cannot take a question. Answer in your final message, or use queenctl tell ${to}.` };
  const busy = state.busy.get(to);
  if (busy) return { status: 409, error: `${to} is busy answering ${busy.from}. Use queenctl tell ${to} (it sees the note when it next works), or ask again later.` };
  const askId = randomUUID();
  const ask = { from, to, text: text.trim(), key, status: 'pending', answer: null, error: null, at: Date.now(), askerExecution };
  state.asks.set(askId, ask); state.busy.set(to, { from, ask_id: askId });
  addRoomMessage(jobId, { kind: 'ask', from, to, text: ask.text, askId, executionId: askerExecution });
  ask.promise = (async () => {
    const firstTurn = !executionsFor(jobId).some((e) => e.node_id === to && e.session_id);
    const brief = firstTurn ? ledBrief(row, roster, target, jobId, false) : '';
    if (state.led) state.led.touched = Date.now();
    const prompt = fromQueen ? buildReplyPrompt({ text: ask.text, notes: drainRoomInbox(jobId, to), brief }) : buildAskPrompt({ from, text: ask.text, notes: drainRoomInbox(jobId, to), brief });
    // A turn the Queen started has the service time limit (QUEEN_PRINT_TIMEOUT); an ask between workers its own.
    let turn = await runRoomTurn(jobId, row, target, prompt, { depth, limitMs: fromQueen ? 0 : ROOM_ASK_LIMIT_MS });
    let retried = null;
    if (!turn.ok && turn.retryable && jobSelect.get(jobId)?.status === 'running') {
      // A worker that died at startup (killed, CLI hiccup) before spending anything gets one more try.
      retried = turn.error;
      appendJobEvent(jobId, 'room.retry', { nodeId: to, payload: { execution_id: turn.executionId, error: sanitizeUntrustedText(turn.error, MAX_ACTIVITY_CHARS) } });
      await new Promise((r) => setTimeout(r, ROOM_RETRY_DELAY_MS));
      if (jobSelect.get(jobId)?.status === 'running') turn = await runRoomTurn(jobId, row, target, prompt, { depth, limitMs: fromQueen ? 0 : ROOM_ASK_LIMIT_MS });
    }
    // What the service attaches for the Queen: the files the turn changed and, after a
    // report, the job's verification commands' outcome.
    const meta = fromQueen ? turnMeta(jobId, to, turn.changes) : null;
    if (meta && retried) meta.retried_after = retried.slice(0, 300);
    if (meta && !turn.ok) {
      meta.error = { category: turn.category, ...(turn.resetsAt ? { resets_at: turn.resetsAt } : {}) };
      // Waiting out a quota reset is normal: the room stays open until shortly after it.
      if (turn.resetsAt && state.led) { state.led.keepUntil = Math.max(state.led.keepUntil || 0, Date.parse(turn.resetsAt) + 15 * 60_000); meta.error.kept_until = new Date(state.led.keepUntil).toISOString(); }
    }
    if (fromQueen && turn.ok) { const verify = await verifyAfterReport(jobId, to, turn.executionId, turn.changes); if (verify) meta.verify = verify; }
    if (state.led) { state.led.touched = Date.now(); if (fromQueen && turn.ok) state.led.held = { worker: to, report: turn.text, at: new Date().toISOString() }; }
    state.busy.delete(to);
    if (meta && Object.keys(meta).length) ask.meta = meta;
    if (!turn.ok) {
      ask.status = 'failed'; ask.error = `${to} could not answer: ${turn.error}`;
      if (fromQueen) addRoomMessage(jobId, { kind: 'error', from: to, to: 'queen', text: ask.error, askId, executionId: turn.executionId, meta: ask.meta });
      return;
    }
    ask.status = 'answered'; ask.answer = turn.text;
    if (!fromQueen) state.answered.set(key, { at: Date.now(), ask_id: askId });
    // An answer that arrives after the asker's turn ended reaches it as a note. A report
    // to the Queen stays unread until she takes it (a waiting `send`, or `wait`).
    const askerStillWaiting = !fromQueen && (!askerExecution || state.stack.includes(askerExecution));
    addRoomMessage(jobId, { kind: 'answer', from: to, to: from, text: turn.text, askId, executionId: turn.executionId, delivered: askerStillWaiting, meta: ask.meta });
  })();
  return { status: 200, ask_id: askId };
}
async function roomAskResult(jobId, askId, waitMs) {
  const ask = roomStates.get(jobId)?.asks.get(askId);
  if (!ask) return { status: 404, error: 'Unknown ask (the job may have ended).' };
  if (ask.status === 'pending') await Promise.race([ask.promise, new Promise((r) => setTimeout(r, Math.min(Math.max(waitMs, 0), 25_000)))]);
  // The Queen's waiting `send` has now read this report: `wait` does not repeat it.
  if (ask.from === 'queen' && ask.status !== 'pending') db.prepare("UPDATE room_messages SET delivered_at = ? WHERE job_id = ? AND ask_id = ? AND to_id = 'queen' AND delivered_at IS NULL").run(new Date().toISOString(), jobId, askId);
  return { status: 200, ask_id: askId, state: ask.status, to: ask.to, ...(ask.status === 'answered' ? { answer: ask.answer } : {}), ...(ask.status === 'failed' ? { error: ask.error } : {}), ...(ask.meta && ask.status !== 'pending' ? { meta: ask.meta } : {}) };
}
// The short form of a turn's changes, attached to its report.
function turnMeta(jobId, workerId, changes) {
  if (!changes) return {};
  // A target that is not a git repository has no snapshots; that is said once, by queenctl diff.
  if (changes.unavailable) return /not a git repository/.test(changes.unavailable) ? {} : { changes: { unavailable: changes.unavailable } };
  return { changes: { files: changes.count, ...(changes.count ? { paths: changes.files.slice(0, 20).map((f) => f.path), diff: `queenctl diff ${jobId} ${workerId}` } : {}),
    ...(changes.outside_paths ? { outside_paths: changes.outside_paths, allowed_paths: changes.allowed_paths } : {}),
    ...(changes.overlapped ? { overlapped: changes.overlapped, note: 'Other workers were working at the same time: their edits may be included.' } : {}) } };
}
const jobVerify = (row) => { const v = parseJson(row?.verify_json, null); return validVerifyCommands(v?.commands) ? v : null; };
// Runs the job's verification commands in the target (queenctl verify).
async function runJobVerify(jobId, { logName, label }) {
  const row = jobSelect.get(jobId); const verify = jobVerify(row);
  if (!verify) return null;
  const state = roomStates.get(jobId);
  const key = `verify-${randomUUID().slice(0, 8)}`;
  if (state) state.verifying += 1;
  const before = row.activity;
  updateJob(jobId, { activity: `Verifying${label ? ` ${label}` : ''}` });
  const env = { ...process.env, QUEEN_JOB_ID: jobId };
  delete env.QUEEN_TOKEN;
  const working = state ? roomWorking(jobId, state) : [];
  const projectRoot = row.project_root || canonicalProjectRoot; const jobDir = path.join(dataDir, 'jobs', jobId);
  try {
    // Checks can write files too (screenshots, caches, formatters): snapshot around them so
    // those edits are reported as the verification's, not lost between turns.
    const before = TURN_SNAPSHOTS ? await snapshotTree(jobDir, projectRoot) : null;
    const result = await runVerify({ commands: verify.commands, cwd: projectRoot, env,
      logPath: path.join(jobDir, logName), onSpawn: (child) => trackChild(jobId, key, child), onExit: () => untrackChild(jobId, key) });
    let changed = [];
    if (before?.tree) { const after = await snapshotTree(jobDir, projectRoot); if (after.tree) changed = await changedFiles(jobDir, projectRoot, before.tree, after.tree).catch(() => []); }
    appendJobEvent(jobId, 'room.verified', { payload: { passed: result.passed, commands: result.commands.map(({ command, exit }) => ({ command, exit })), changed: changed.length } });
    return { ...result, ...(changed.length ? { changed_files: changed.slice(0, 50).map((f) => f.path), changed_count: changed.length } : {}), ...(working.length ? { concurrent: working } : {}) };
  } finally {
    if (state) state.verifying -= 1;
    if (jobSelect.get(jobId)?.status === 'running') updateJob(jobId, { activity: state && !state.stack.length && !state.verifying ? 'Waiting for the Queen' : before });
  }
}
async function verifyAfterReport(jobId, workerId, executionId, changes) {
  // A turn that changed no files (a review, an answer) cannot change the checks' outcome.
  const state = roomStates.get(jobId);
  if (jobVerify(jobSelect.get(jobId)) && changes && !changes.unavailable && changes.count === 0 && !(state && roomWorking(jobId, state).length)) {
    return { skipped: 'no files changed this turn' };
  }
  try { return await runJobVerify(jobId, { logName: path.join('executions', executionId, 'verify.log'), label: `${workerId}'s report` }); }
  catch (error) { return { passed: false, error: `Verification could not run: ${error.message}` }; }
}
function roomTell(jobId, { from, to, text }) {
  const row = jobSelect.get(jobId);
  if (!row || !isTalkMode(row.mode)) return { status: 409, error: 'This job is not a room.' };
  if (row.status !== 'running') return { status: 409, error: 'The job is not running.' };
  const roster = roomRoster(row);
  if (from !== 'queen' && !roster.some((w) => w.id === from)) return { status: 400, error: `Unknown sender '${from}'.` };
  const reachable = from === 'queen' ? roster : roomPeers(row, roster, from);
  if (from !== 'queen' && isLedMode(row.mode) && roster.some((w) => w.id === to) && !reachable.some((w) => w.id === to)) return { status: 409, error: `In this job the Queen relays between workers: you cannot contact ${to}. Put what you need in your final message and she will pass it on.` };
  if (!reachable.some((w) => w.id === to) || to === from) return { status: 404, error: `No teammate '${to}'. Teammates: ${reachable.map((w) => w.id).join(', ') || 'none'}.` };
  if (typeof text !== 'string' || !text.trim() || text.length > ROOM_MESSAGE_LIMIT) return { status: 400, error: `Message must be nonempty text (max ${ROOM_MESSAGE_LIMIT} characters).` };
  addRoomMessage(jobId, { kind: 'tell', from, to, text: text.trim() });
  const state = roomStates.get(jobId);
  const working = state && state.stack.some((id) => executionsFor(jobId).find((e) => e.execution_id === id)?.node_id === to);
  return { status: 200, delivered: working ? 'live' : 'next-turn', message: working ? `${to} is working and sees the note at its next step.` : `${to} sees the note when it next works.` };
}
function roomRead(jobId, peer) {
  const row = jobSelect.get(jobId);
  if (!row || !isTalkMode(row.mode)) return { status: 409, error: 'This job is not a room.' };
  const last = executionsFor(jobId).filter((e) => e.node_id === peer && e.placement === 'room' && e.status === 'succeeded').at(-1);
  return { status: 200, peer, message: last?.result || null };
}

// ---- The Queen's side of a Queen-led job: questions to her, her inbox, spawning. ------
const QUEEN_ANSWER_MS = (() => { const v = Number(process.env.QUEEN_ROOM_QUEEN_ANSWER_MS ?? QUEEN_ANSWER_WAIT_MS); return Number.isFinite(v) && v > 0 ? v : QUEEN_ANSWER_WAIT_MS; })();
// `queenctl ask queen`: the question waits in her inbox. No turn runs; her next message
// to that worker is the answer. Unanswered after QUEEN_ANSWER_MS the worker is told to
// carry on, and a later message from her reaches it as an ordinary turn.
function askQueen(jobId, state, { from, text, askerExecution }) {
  for (const [askId, ask] of state.asks) if (ask.to === 'queen' && ask.from === from && ask.text === text && ask.status === 'pending') return { status: 200, ask_id: askId, joined: true };
  const askId = randomUUID();
  const ask = { from, to: 'queen', text, key: `${from}|queen|${text}`, status: 'pending', answer: null, error: null, at: Date.now(), askerExecution };
  ask.promise = new Promise((resolve) => { ask.settle = resolve; });
  ask.timer = setTimeout(() => {
    if (ask.status !== 'pending') return;
    ask.status = 'failed'; ask.error = 'The Queen has not answered yet. Continue with your best assumption and state it in your report; her answer may still reach you later.';
    ask.settle();
  }, QUEEN_ANSWER_MS);
  ask.timer.unref?.();
  state.asks.set(askId, ask);
  addRoomMessage(jobId, { kind: 'ask', from, to: 'queen', text, askId, executionId: askerExecution });
  if (state.led) state.led.touched = Date.now();
  return { status: 200, ask_id: askId };
}
function answerQueenAsk(jobId, state, askId, text) {
  const ask = state.asks.get(askId);
  clearTimeout(ask.timer);
  ask.status = 'answered'; ask.answer = text;
  addRoomMessage(jobId, { kind: 'answer', from: 'queen', to: ask.from, text, askId, delivered: true });
  db.prepare("UPDATE room_messages SET delivered_at = COALESCE(delivered_at, ?) WHERE job_id = ? AND ask_id = ? AND to_id = 'queen'").run(new Date().toISOString(), jobId, askId);
  if (state.led) state.led.touched = Date.now();
  ask.settle();
}
const roomWorking = (jobId, state) => [...new Set(state.stack.map((id) => executionsFor(jobId).find((e) => e.execution_id === id)?.node_id).filter(Boolean))];
// `queenctl wait` on a Queen-led job: unread reports, questions and errors for the Queen.
// Returns as soon as there is something to read, nothing is working, or the job ended;
// otherwise after `waitMs` (long poll). Reading marks the messages read.
async function queenInbox(jobId, waitMs) {
  const deadline = Date.now() + Math.min(Math.max(waitMs, 0), 25_000);
  for (;;) {
    const row = jobSelect.get(jobId);
    if (!row) return { status: 404, error: 'Job not found.' };
    if (!isLedMode(row.mode)) return { status: 409, error: 'This job is not Queen-led.' };
    const state = roomStates.get(jobId);
    // The Queen waiting on the room is the Queen attending to it.
    if (state?.led) state.led.touched = Date.now();
    const rows = db.prepare("SELECT seq, kind, from_id, text, ask_id, meta_json FROM room_messages WHERE job_id = ? AND to_id = 'queen' AND delivered_at IS NULL ORDER BY seq").all(jobId);
    // A worker that has a message to answer counts as working from the moment it is sent
    // until its report is in, including a startup retry's pause between attempts.
    const working = state ? [...new Set([...roomWorking(jobId, state), ...state.busy.keys()])] : [];
    // A room that is being closed, or checking a report, is not idle.
    const idle = row.status === 'running' && Boolean(state?.led?.started) && !state.led.closed && !working.length && !state.verifying;
    if (rows.length || idle || isTerminalStatus(row.status) || Date.now() >= deadline) {
      if (rows.length) db.prepare(`UPDATE room_messages SET delivered_at = ? WHERE job_id = ? AND seq IN (${rows.map(() => '?').join(',')})`).run(new Date().toISOString(), jobId, ...rows.map((r) => r.seq));
      const pick = (kind) => rows.filter((r) => r.kind === kind).map((r) => ({ worker: r.from_id, text: r.text, ...(kind === 'ask' ? { ask_id: r.ask_id } : {}), ...(r.meta_json ? parseJson(r.meta_json, {}) : {}) }));
      return { status: 200, job_id: jobId, job_status: row.status, reports: pick('answer'), questions: pick('ask'), errors: pick('error'), working, ...(state?.verifying ? { verifying: true } : {}), idle };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}
// `queenctl spawn`: the Queen adds a worker to a running Queen-led job. With a message
// the worker starts on it at once; without one it sleeps until she writes to it.
// Template for `spawn --from`: a saved worker, or a shipped catalog agent named explicitly.
function spawnTemplate(from) {
  const saved = savedWorkers.get(from) || savedWorkers.byName(from);
  if (saved?.archived_at) return { error: { status: 409, error: `Saved worker '${from}' is archived. Restore it first: queenctl workers restore ${from}` } };
  if (saved) return { template: saved };
  const agent = catalog.agents.get(from);
  if (agent) return { template: { name: agent.name, instructions: agent.instructions, skills: [] } };
  return { error: { status: 404, error: `No saved worker '${from}'. See queenctl workers.` } };
}
// `--skills a,b` replaces the template's skills; `--skills +a,+b` adds to them.
function spawnSkillIds(base, requested) {
  if (requested === undefined || requested === null) return [...(base || [])];
  if (!Array.isArray(requested) || requested.some((s) => typeof s !== 'string' || !isValidWorkerId(s.replace(/^\+/, '')))) return null;
  const adds = requested.every((s) => s.startsWith('+'));
  const ids = requested.map((s) => s.replace(/^\+/, ''));
  return [...new Set(adds ? [...(base || []), ...ids] : ids)];
}
async function roomSpawn(jobId, body = {}) {
  const row = jobSelect.get(jobId); const state = roomStates.get(jobId);
  if (!row || !isLedMode(row.mode)) return { status: 409, error: 'Workers can only be spawned in a Queen-led job.' };
  if (row.status !== 'running' || !state?.led) return { status: 409, error: 'The job is not running.' };
  let template = {};
  if (body.from !== undefined) {
    if (typeof body.from !== 'string' || !isValidWorkerId(body.from)) return { status: 400, error: 'from must be a saved worker ID.' };
    const found = spawnTemplate(body.from);
    if (found.error) return found.error;
    template = found.template;
    body = { ...body, type: body.type ?? template.type, model: body.model ?? template.model, effort: body.effort ?? template.effort, variant: body.variant ?? template.variant,
      instructions: body.instructions ?? template.instructions, name: body.name ?? template.name };
  }
  const skillIds = spawnSkillIds(template.skills, body.skills);
  if (!skillIds) return { status: 400, error: 'skills must be skill IDs (all prefixed with + to add to the template\'s skills).' };
  const id = body.id;
  if (!isValidWorkerId(id) || id === 'queen') return { status: 400, error: 'Worker id must use letters, digits, _ or - (max 100 characters) and cannot be "queen".' };
  if (parseJson(row.chain_snapshot_json, []).some((w) => w.id === id)) return { status: 409, error: `This job already has a worker '${id}'. Write to it with queenctl send.` };
  const meta = typeof body.type === 'string' ? getAdapter(body.type)?.metadata?.() : null;
  if (!meta) return { status: 400, error: `Unknown adapter '${String(body.type).slice(0, 40)}'. See queenctl adapters.` };
  if (typeof body.model !== 'string' || !body.model.trim()) return { status: 400, error: 'A model is required (--model <adapter>:<model>).' };
  // `level` (from --model <adapter>:<model>@<level>) is the adapter's thinking level:
  // an effort for Codex and Claude Code, a variant for OpenCode.
  if (body.level !== undefined) {
    if (typeof body.level !== 'string' || !body.level) return { status: 400, error: 'level must be text.' };
    if (meta.supportsEffort) body = { ...body, effort: body.level };
    else if (meta.supportsVariant) body = { ...body, variant: body.level };
    else return { status: 400, error: `${meta.label || body.type} has no separate thinking level: choose it through the model ID.` };
  }
  // The adapter's own rules: thinking levels it supports, model ID shapes (provider/model, ...).
  const configError = validateWorkerConfig({ name: id, type: body.type, model: body.model.trim(), effort: body.effort || '', variant: body.variant || '' });
  if (configError) return { status: 400, error: configError };
  const instructions = body.instructions ?? '';
  if (typeof instructions !== 'string' || instructions.length > 20_000) return { status: 400, error: 'Instructions must be text (max 20,000 characters).' };
  const skills = [];
  for (const skillId of skillIds) {
    const entry = await snapshotSkill(jobId, skillId, `Worker '${id}'`);
    if (entry.error) return { status: 400, error: entry.error };
    skills.push(entry);
  }
  // Read again: the job may have changed while the skills were copied.
  if (jobSelect.get(jobId)?.status !== 'running' || !roomStates.get(jobId)?.led) return { status: 409, error: 'The job is not running.' };
  const chain = parseJson(jobSelect.get(jobId).chain_snapshot_json, []);
  if (chain.some((w) => w.id === id)) return { status: 409, error: `This job already has a worker '${id}'. Write to it with queenctl send.` };
  // Peers may name workers the Queen has not spawned yet: the link applies once they exist.
  let peers = body.peers ?? [];
  if (peers !== 'all') {
    if (!Array.isArray(peers) || peers.some((p) => typeof p !== 'string' || !isValidWorkerId(p) || p === 'queen' || p === id)) return { status: 400, error: 'peers must be "all" or worker IDs (other than the worker itself).' };
    peers = [...new Set(peers)];
  }
  const pendingPeers = peers === 'all' ? [] : peers.filter((p) => !chain.some((w) => w.id === p));
  // Allowed paths: checked when each turn ends; files changed outside them are reported to the Queen.
  if (body.paths !== undefined && !validPathPatterns(body.paths)) return { status: 400, error: 'paths must be 1-50 relative paths or globs inside the target (no .. or absolute paths).' };
  if (body.text !== undefined && (typeof body.text !== 'string' || !body.text.trim() || body.text.length > ROOM_MESSAGE_LIMIT)) return { status: 400, error: `Message must be nonempty text (max ${ROOM_MESSAGE_LIMIT} characters).` };
  const worker = { id, name: typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 100) : id, type: body.type, model: body.model.trim(),
    effort: body.effort || '', variant: body.variant || '', instructions, skills, peers, ...(body.paths ? { paths: body.paths.map((p) => p.trim()) } : {}), spawned: true };
  // Every spawned worker is recorded in the Queen's saved workers (see src/saved-workers.js).
  let saved = null;
  try { saved = savedWorkers.record(worker); worker.saved_id = saved.id; } catch {}
  chain.push(worker);
  state.led.nodeRuns.push(newNodeRun(worker));
  updateJob(jobId, { chain_snapshot_json: JSON.stringify(chain), node_runs_json: JSON.stringify(state.led.nodeRuns) });
  // Workers that already started learn about a new teammate they may contact.
  const roster = roomRoster(jobSelect.get(jobId));
  const hasWorked = new Set(executionsFor(jobId).filter((e) => e.placement === 'room').map((e) => e.node_id));
  for (const other of roomPeers(jobSelect.get(jobId), roster, id)) {
    if (hasWorked.has(other.id)) addRoomMessage(jobId, { kind: 'tell', from: 'queen', to: other.id, text: `${id} (${worker.name}) joined the job, and you may contact it: queenctl ask ${id} "<question>" or queenctl tell ${id} "<note>".` });
  }
  appendJobEvent(jobId, 'room.spawned', { nodeId: id, payload: { adapter: worker.type, model: worker.model, peers, skills: skillIds, ...(worker.saved_id ? { saved_id: worker.saved_id } : {}) } });
  state.led.touched = Date.now();
  // A reused setup shows its record and what one job of it costs on average, before it runs.
  const extra = { spawned: id, name: worker.name, ...(saved ? { saved_as: saved.id, saved_name: saved.name, ...(saved.used > 1 ? { saved_used: saved.used, saved_ok: saved.ok || 0 } : {}),
    ...(saved.spend_jobs ? { saved_avg_work_tokens: Math.round((saved.work_tokens || 0) / saved.spend_jobs) } : {}) } : {}), skills: skillIds,
    ...(worker.paths ? { paths: worker.paths } : {}), ...(pendingPeers.length ? { pending_peers: pendingPeers } : {}) };
  if (body.text === undefined) return { status: 200, ...extra };
  const started = roomAsk(jobId, { from: 'queen', to: id, text: body.text });
  return started.status === 200 ? { ...started, ...extra } : started;
}

// `queenctl forward`: a worker's latest report, word for word, as the Queen's message to
// another worker, with an optional note from her. Saves her retyping it.
function forwardText(jobId, from, note) {
  const row = jobSelect.get(jobId);
  if (!roomRoster(row).some((w) => w.id === from)) return { error: { status: 404, error: `No worker '${from}' in this job.` } };
  const report = db.prepare("SELECT text FROM room_messages WHERE job_id = ? AND from_id = ? AND to_id = 'queen' AND kind = 'answer' ORDER BY seq DESC LIMIT 1").get(jobId, from)?.text
    || executionsFor(jobId).filter((e) => e.node_id === from && e.placement === 'room' && e.status === 'succeeded').at(-1)?.result;
  if (!report) return { error: { status: 409, error: `${from} has not reported yet.` } };
  if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 5_000)) return { error: { status: 400, error: 'note must be text (max 5,000 characters).' } };
  const tail = typeof note === 'string' && note.trim() ? `\n\n[Note from the Queen]: ${note.trim()}` : '';
  const head = `[Forwarded by the Queen: ${from}'s report]\n\n`;
  const room = ROOM_MESSAGE_LIMIT - head.length - tail.length - 40;
  return { text: `${head}${report.length > room ? `${report.slice(0, room)}\n[... report truncated]` : report}${tail}` };
}

// `queenctl diff`: what a worker's turns changed, from the snapshots taken around them.
async function workerDiff(jobId, { worker, execution, stat }) {
  const row = jobSelect.get(jobId);
  const turns = executionsFor(jobId).filter((e) => e.placement === 'room' && (!worker || e.node_id === worker) && (!execution || e.execution_id === execution));
  if (worker && !roomRoster(row).some((w) => w.id === worker)) return { status: 404, error: `No worker '${worker}' in this job.` };
  const jobDir = path.join(dataDir, 'jobs', jobId); const root = row.project_root || canonicalProjectRoot;
  const out = [];
  for (const [i, e] of turns.entries()) {
    const c = e.changes;
    const entry = { worker: e.node_id, execution_id: e.execution_id, turn: turns.slice(0, i + 1).filter((t) => t.node_id === e.node_id).length, status: e.status, started_at: e.started_at };
    if (!c) { out.push({ ...entry, unavailable: 'no snapshot was taken for this turn' }); continue; }
    if (c.unavailable) { out.push({ ...entry, unavailable: c.unavailable }); continue; }
    const base = { ...entry, files: c.files, ...(c.outside_paths ? { outside_paths: c.outside_paths } : {}), ...(c.overlapped ? { overlapped: c.overlapped } : {}) };
    if (!c.count) { out.push(base); continue; }
    try { const d = await treeDiff(jobDir, root, c.before, c.after, { stat }); out.push({ ...base, [stat ? 'stat' : 'patch']: d.text, ...(d.truncated ? { truncated: true } : {}) }); }
    catch (error) { out.push({ ...base, unavailable: `diff failed: ${error.message}` }); }
  }
  return { status: 200, job_id: jobId, turns: out };
}

// `queenctl resume`: everything a Queen that lost her context needs to pick up open jobs.
function resumeOverview({ recentHours = 24 } = {}) {
  const since = new Date(Date.now() - recentHours * 3_600_000).toISOString();
  const rows = db.prepare("SELECT * FROM jobs WHERE mode IN ('room','led','led-direct') AND (status IN ('queued','running') OR updated_at >= ?) ORDER BY created_at DESC LIMIT 30").all(since);
  const label = { pending: 'asleep', running: 'working', succeeded: 'reported', failed: 'failed', skipped: 'never woken' };
  const open = []; const recent = [];
  for (const row of rows) {
    const title = String(row.work_order || '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean)?.slice(0, 120) || '';
    if (!['queued', 'running'].includes(row.status)) { recent.push({ job_id: row.job_id, status: row.status, title, project_root: row.project_root, updated_at: row.updated_at, ...(row.error ? { error: String(row.error).slice(0, 300) } : {}) }); continue; }
    const chain = parseJson(row.chain_snapshot_json, []); const runs = parseJson(row.node_runs_json, []);
    const spend = roomSpend(row.job_id).by_worker;
    const unread = db.prepare("SELECT kind, from_id, text FROM room_messages WHERE job_id = ? AND to_id = 'queen' AND delivered_at IS NULL ORDER BY seq").all(row.job_id);
    const state = roomStates.get(row.job_id);
    open.push({ job_id: row.job_id, status: row.status, title, project_root: row.project_root, activity: row.activity, created_at: row.created_at,
      workers: chain.map((w) => { const r = runs.find((n) => n.id === w.id) || {};
        return { id: w.id, name: w.name, model: `${w.type}:${w.model}${w.effort ? `@${w.effort}` : w.variant ? `@${w.variant}` : ''}`, ...(w.saved_id ? { saved_as: w.saved_id } : {}),
          state: label[r.status] || r.status || 'asleep', ...(spend[w.id] ? { work_tokens: spend[w.id].work } : {}),
          ...(w.peers && (w.peers === 'all' || w.peers.length) ? { peers: w.peers } : {}), ...(w.paths ? { paths: w.paths } : {}),
          ...(r.status === 'succeeded' && r.result ? { last_report: String(r.result).slice(0, 300) } : {}), ...(r.status === 'failed' && r.error ? { error: String(r.error).slice(0, 300) } : {}) }; }),
      unread: unread.map((m) => ({ kind: m.kind === 'answer' ? 'report' : m.kind === 'ask' ? 'question' : m.kind, worker: m.from_id, text: m.text.slice(0, 300) })),
      ...(jobVerify(row) ? { verify: jobVerify(row).commands } : {}), ...(state?.led?.held ? { latest_report_from: state.led.held.worker } : {}),
      ...(state?.led?.keepUntil > Date.now() ? { kept_until: new Date(state.led.keepUntil).toISOString() } : {}),
      next: unread.length ? `queenctl wait ${row.job_id}` : (state && !state.stack.length ? 'Nobody is working: send a worker its next step, or close the job.' : `queenctl wait ${row.job_id}`) });
  }
  return { status: 200, open, recent: recent.slice(0, 5) };
}

// AGY loads hooks from the directories it is given with --add-dir; the job record is one.
async function writeAgyRoomHook(jobDir) {
  await mkdir(path.join(jobDir, '.agents'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(jobDir, '.agents', 'hooks.json'), agyHooksFile(liveHookCommand(workerQueenctl, 'agy')), { mode: 0o600 });
}

// ---- The room's driver: see src/led.js for the model. --------------------------------
function ledView(row) {
  if (!isLedMode(row.mode)) return {};
  const held = roomStates.get(row.job_id)?.led?.held;
  return { queen_room: true, ...(held ? { awaiting_queen: { worker: held.worker, report: held.report, since: held.at } } : {}) };
}
const LED_HOLD_MS = (() => { const v = Number(process.env.QUEEN_LED_HOLD_TIMEOUT_MS ?? LED_HOLD_TIMEOUT_MS); return Number.isFinite(v) && v > 0 ? v : LED_HOLD_TIMEOUT_MS; })();
// Closing is the Queen's decision: `queenctl close` (service token only).
function ledClose(jobId, { result, blocked } = {}) {
  const row = jobSelect.get(jobId); const state = roomStates.get(jobId);
  if (!row || !isLedMode(row.mode)) return { status: 409, error: 'This job is not Queen-led.' };
  if (row.status !== 'running' || !state?.led) return { status: 409, error: 'The job is not running.' };
  if (state.stack.length) return { status: 409, error: 'A worker is still answering; wait for its reply before closing.' };
  if (state.verifying) return { status: 409, error: 'A verification is still running; wait for it before closing.' };
  if (!state.led.started) return { status: 409, error: 'The first worker has not reported yet.' };
  if (result !== undefined && (typeof result !== 'string' || result.length > ROOM_MESSAGE_LIMIT)) return { status: 400, error: 'result must be text.' };
  const text = (typeof result === 'string' && result.trim()) ? result.trim() : state.led.held?.report;
  if (!text) return { status: 400, error: 'No worker has reported yet: give the result yourself (--result "<text>" or -f <file>).' };
  state.led.closed = { result: text, blocked: Boolean(blocked) };
  return { status: 200, closing: true };
}
// `queenctl keep`: hold an idle room open until a time (a planned pause, a quota reset).
const KEEP_MAX_MS = 48 * 3_600_000;
function ledKeep(jobId, { for_ms: forMs } = {}) {
  const row = jobSelect.get(jobId); const state = roomStates.get(jobId);
  if (!row || !isLedMode(row.mode)) return { status: 409, error: 'This job is not Queen-led.' };
  if (row.status !== 'running' || !state?.led) return { status: 409, error: 'The job is not running.' };
  if (!Number.isFinite(forMs) || forMs <= 0 || forMs > KEEP_MAX_MS) return { status: 400, error: 'for_ms must be a positive duration of at most 48 hours.' };
  state.led.keepUntil = Math.max(state.led.keepUntil || 0, Date.now() + forMs);
  state.led.touched = Date.now();
  appendJobEvent(jobId, 'led.keep', { payload: { until: new Date(state.led.keepUntil).toISOString() } });
  return { status: 200, job_id: jobId, kept_until: new Date(state.led.keepUntil).toISOString() };
}
async function runLed(jobId, row, chain, nodeRuns) {
  const state = createRoomState(); state.live = new Map(); state.verifying = 0; state.led = { held: null, closed: null, touched: Date.now(), started: false, nodeRuns };
  roomStates.set(jobId, state);
  try {
    await writeAgyRoomHook(path.join(dataDir, 'jobs', jobId));
    const fail = (error, errorCategory, workerId = null, eventType) => { failJob(jobId, nodeRuns, { error, errorCategory, workerId, eventType }); return null; };
    state.led.started = true;
    state.led.touched = Date.now();
    updateJob(jobId, { activity: 'Waiting for the Queen' });
    while (!state.led.closed) {
      if (jobSelect.get(jobId)?.status !== 'running') return null;
      // A worker that reports the work cannot be done (complete --blocked) stops the job.
      const blocked = roomCompletion(jobId);
      if (blocked?.status === 'blocked') return fail(scrubOpaqueTokens(`${blocked.node_id || 'A worker'} reported that it could not complete the work: ${blocked.result}`), 'worker_blocked', blocked.node_id, 'node.blocked');
      if (!state.stack.length && !state.verifying && Date.now() - state.led.touched > LED_HOLD_MS && Date.now() > (state.led.keepUntil || 0)) {
        appendJobEvent(jobId, 'led.timeout', {});
        if (!state.led.held) return fail('The room was left open with no worker report and closed itself.', 'room_abandoned');
        state.led.closed = { result: state.led.held.report, blocked: false, timedOut: true }; break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    const closed = state.led.closed;
    // A blocked report recorded just before the Queen closed still decides the outcome.
    const lateBlock = roomCompletion(jobId);
    if (lateBlock?.status === 'blocked') return fail(scrubOpaqueTokens(`${lateBlock.node_id || 'A worker'} reported that it could not complete the work: ${lateBlock.result}`), 'worker_blocked', lateBlock.node_id, 'node.blocked');
    if (closed.blocked) return fail(scrubOpaqueTokens(`The Queen closed the job as not done: ${closed.result}`), 'closed_not_done');
    const spoke = new Set(executionsFor(jobId).filter((e) => e.placement === 'room').map((e) => e.node_id));
    for (const n of nodeRuns) {
      const last = executionsFor(jobId).filter((e) => e.node_id === n.id && e.placement === 'room').at(-1);
      // A worker keeps the outcome of its last turn; one that never ran was skipped.
      Object.assign(n, spoke.has(n.id) ? { status: last?.status === 'failed' ? 'failed' : 'succeeded', result: last?.result || null, execution_id: last?.execution_id, session_id: last?.session_id } : { status: 'skipped' });
      if (spoke.has(n.id)) finishNodeTiming(n);
    }
    if (nodeRuns[0]) appendTranscriptEvent(jobId, nodeRuns[0].id, { kind: 'result', role: 'assistant', content: closed.result, milestone: true });
    // A saved worker's record counts jobs it took part in that the Queen closed as done.
    const answered = new Set(executionsFor(jobId).filter((e) => e.placement === 'room' && e.status === 'succeeded').map((e) => e.node_id));
    for (const w of parseJson(jobSelect.get(jobId)?.chain_snapshot_json, [])) if (w.saved_id && answered.has(w.id)) { try { savedWorkers.markOk(w.saved_id, w); } catch {} }
    return { nodeRuns, result: closed.result };
  } finally {
    for (const ask of state.asks.values()) clearTimeout(ask.timer);
    roomStates.delete(jobId);
    forgetSnapshots(path.join(dataDir, 'jobs', jobId));
    // Each saved worker's record keeps what its spawns cost, so the Queen can reuse the efficient ones.
    try {
      const spend = roomSpend(jobId).by_worker;
      for (const w of parseJson(jobSelect.get(jobId)?.chain_snapshot_json, [])) if (w.saved_id && spend[w.id]) savedWorkers.addSpend(w.saved_id, w, spend[w.id].work);
    } catch {}
  }
}

function newNodeRun(w) {
  const meta = w?.type ? getAdapter(w.type)?.metadata?.() : null;
  return {
    id: w.id,
    name: w.name,
    type: w.type,
    model: w.model,
    effort: meta?.supportsEffort ? (normalizeWorkerEffort(w.type, w.effort) || meta.defaultEffort || null) : null,
    variant: meta?.supportsVariant ? (w.variant || '') : null,
    skills: Array.isArray(w.skills) ? w.skills.map((s) => (typeof s === 'string' ? s : s.id)) : [],
    status: 'pending',
    result: null,
    handoff: null,
    error: null,
    started_at: null,
    finished_at: null,
    duration_ms: null,
    exit: null,
    error_category: null,
  };
}
// A job is a room the Queen leads: it starts with no workers, she spawns them, and it
// ends when she closes it (runLed). Jobs from before Flow mode was removed cannot run.
async function runJobOwned(jobId, claimedRoot) {
  const row = jobSelect.get(jobId);
  // A queued-cancel may have landed after tryDispatch reserved the slot: the DB status
  // is the arbiter. Anything but queued means cancel won; start nothing.
  if (!row || row.status !== 'queued') return;
  const jobProjectRoot = row.project_root || canonicalProjectRoot;
  if (claimedRoot && claimedRoot !== jobProjectRoot) return;
  const chain = parseJson(row.chain_snapshot_json, null);
  if (!isLedMode(row.mode) || !Array.isArray(chain)) {
    updateJob(jobId, { status: 'failed', error: 'This job was made for a workflow (Flow mode), which was removed; submit the work order again.', activity: 'Cannot start' }, { immediate: true });
    releaseJobState(jobId);
    return;
  }
  const nodeRuns = chain.map(newNodeRun);
  // Atomic queued -> running gate against a concurrent cancel.
  const startResult = db.prepare("UPDATE jobs SET status = 'running', activity = ?, node_runs_json = ?, updated_at = ? WHERE job_id = ? AND status = 'queued'")
    .run('Waiting for the Queen', JSON.stringify(nodeRuns), new Date().toISOString(), jobId);
  if (startResult.changes !== 1) return;
  appendJobEvent(jobId, 'job.started', { payload: { node_ids: chain.map((w) => w.id) } });
  broadcastJob(jobSelect.get(jobId), 'job-updated', { immediate: true });

  const outcome = await runLed(jobId, row, chain, nodeRuns);
  if (!outcome || jobSelect.get(jobId)?.status !== 'running') return;
  appendJobEvent(jobId, 'job.finished', { payload: { status: 'succeeded' } });
  updateJob(jobId, { status: 'succeeded', activity: 'Closed by the Queen', result_json: JSON.stringify(outcome.result), error: null,
    node_runs_json: JSON.stringify(outcome.nodeRuns), active_execution_id: null }, { immediate: true });
  releaseJobState(jobId);
}


async function adapterExecutable(command) {
  return Boolean(findExecutable(command));
}

// Last-known model-discovery state without triggering fresh (slow, quota-adjacent)
// discovery from the health path. `checked: false` means "not checked yet".
function cachedDiscovery(key) {
  const list = modelsCache[key];
  if (!list) return { checked: false, ok: null, models: null, checked_at: null, error: null };
  const error = (modelsCache.errors && modelsCache.errors[key]) || null;
  return {
    checked: true,
    ok: !error,
    models: list.length,
    checked_at: modelsCache.at ? new Date(modelsCache.at).toISOString() : null,
    error,
  };
}

let configurationTail=Promise.resolve();
async function api(req,res) {
 const pathname=new URL(req.url,`http://${host}:${port}`).pathname.replace(/\/$/,'');
 // Configuration changes and submissions are serialized.
 const locked=(pathname.startsWith('/v1/warehouse/') || pathname.startsWith('/v1/workers') || pathname === '/v1/gui/jobs' || pathname === '/v1/jobs') && req.method !== 'GET';
 if (!locked) return apiOwned(req,res);
 const previous=configurationTail; let release; configurationTail=new Promise(resolve=>{release=resolve;});
 await previous; try {return await apiOwned(req,res);} finally {release();}
}
async function apiOwned(req, res) {
  const url = new URL(req.url, `http://${host}:${port}`);
  const pathname = url.pathname.replace(/\/$/, '') || '/';
  if (req.method === 'GET' && pathname === '/v1/health') {
    const ids = listAdapterIds();
    const executables = await Promise.all(ids.map((id) => adapterExecutable(getAdapterCommand(id))));
    const adapters = Object.fromEntries(ids.map((id, index) => [id, { executable: executables[index], discovery: cachedDiscovery(id) }]));
    return send(res, 200, {
      status: 'ok',
      project_root: canonicalProjectRoot,
      agy_available: adapters.agy ? adapters.agy.executable : false,
      service: { ready: !shuttingDown },
      adapters,
      dispatcher: { max_active_jobs: maxActiveJobs, active_jobs: activeJobs.size, active_targets: activeTargets.size },
      note: 'Adapter readiness reflects local executable presence and model-listing discovery only; it does not imply provider account, quota, or billing health.',
    });
  }
  if (req.method === 'GET' && pathname === '/v1/session') {
    if (req.headers.origin && !localOrigin(req)) return send(res, 403, { error: 'Browser session is limited to the local Queen UI.' });
    return send(res, 200, { status: 'ok' }, { 'set-cookie': `queen_session=${serviceToken}; HttpOnly; SameSite=Strict; Path=/v1; Max-Age=28800` });
  }
  const workerJob = workerTokenJob(req);
  if (workerJob) {
    const control = /^\/v1\/jobs\/([^/]+)\/(?:nodes\/[^/]+\/complete|room\/(?:ask|tell|inbox))$/.exec(pathname);
    let ownControl = false;
    try { ownControl = req.method === 'POST' && Boolean(control) && decodeURIComponent(control[1]) === workerJob; } catch {}
    if (req.headers.origin || (req.method !== 'GET' && !ownControl)) {
      return send(res, 403, { error: 'Workers cannot change Queen: workers, skills, personalities and jobs are managed by the Queen only. End your turn with your report, or run complete --blocked for your own job.' });
    }
  } else if (!authorized(req, req.method !== 'GET')) return send(res, 401, { error: 'Queen service authentication required.' });
  // What the UI loads first: the default target, the job list and the dispatcher.
  if (req.method === 'GET' && pathname === '/v1/gui/context') {
    return send(res, 200, { project_root: canonicalProjectRoot, jobs: listedJobs(), dispatcher: describeDispatcher() });
  }
  const executionMatch=/^\/v1\/jobs\/([^/]+)\/executions(?:\/([^/]+))?$/.exec(pathname);
  if(req.method === 'GET' && executionMatch) {
   let jobId,executionId;try {jobId=decodeURIComponent(executionMatch[1]);executionId=executionMatch[2] ? decodeURIComponent(executionMatch[2]):null;}catch{return send(res,400,{error:'Invalid execution URL parameters.'});}
   const row=jobSelect.get(jobId);if(!row) return send(res,404,{error:'Job not found.'});
   const executions=executionsFor(jobId);
   if(!executionMatch[2]) return send(res,200,{job_id:jobId,executions:executions.map(executionSummary)});
   const execution=executions.find(e=>e.execution_id === executionId);if(!execution) return send(res,404,{error:'Execution not found.'});
   const prompt=execution.paths?.prompt ? await readFile(execution.paths.prompt,'utf8').catch(()=>null):null;
   return send(res,200,{job_id:jobId,...execution,prompt});
  }
  const nodeTranscriptMatch = /^\/v1\/jobs\/([^/]+)\/nodes\/([^/]+)\/transcript$/.exec(pathname);
  if (req.method === 'GET' && nodeTranscriptMatch) {
    let jobId, nodeId;
    try { jobId = decodeURIComponent(nodeTranscriptMatch[1]); nodeId = decodeURIComponent(nodeTranscriptMatch[2]); }
    catch { return send(res, 400, { error: 'Invalid job or node ID.' }); }
    if (!isValidWorkerId(nodeId)) return send(res, 400, { error: 'Invalid node ID.' });
    const row = jobSelect.get(jobId);
    if (!row) return send(res, 404, { error: 'Job not found.' });
    let chain = [], nodeRuns = [];
    try { chain = JSON.parse(row.chain_snapshot_json || '[]'); } catch {}
    try { nodeRuns = JSON.parse(row.node_runs_json || '[]'); } catch {}
    const worker = chain.find((entry) => entry?.id === nodeId);
    if (!worker) return send(res, 404, { error: 'Transcript is unavailable for this legacy or unknown node.' });
    const afterSeq = Math.max(0, Math.floor(Number(url.searchParams.get('after_seq') || 0)) || 0);
    const limit = Math.min(200, Math.max(1, Math.floor(Number(url.searchParams.get('limit') || 100)) || 100));
    const executionId=url.searchParams.get('execution_id');
    const records = db.prepare("SELECT seq, at, event_json FROM node_transcripts WHERE job_id = ? AND node_id = ? AND seq > ? AND (? IS NULL OR json_extract(event_json, '$.execution_id') = ?) ORDER BY seq LIMIT ?").all(jobId,nodeId,afterSeq,executionId,executionId,limit);
    const count = db.prepare('SELECT COUNT(*) AS count FROM node_transcripts WHERE job_id = ? AND node_id = ?').get(jobId, nodeId).count;
    if (count === 0) return send(res, 404, { error: 'Transcript is not available for this run.', unavailable: true });
    const run = executionId ? executionsFor(jobId).find(e=>e.execution_id === executionId && e.node_id === nodeId) : executionsFor(jobId).filter(e=>e.node_id === nodeId).at(-1) || nodeRuns.find((entry) => entry.id === nodeId);
    return send(res, 200, {
      job_id: jobId,
      node_id: nodeId,
      name: worker.name || nodeId,
      adapter: worker.type || null,
      model: worker.model || null,
      status: run?.status || 'unavailable',
      job_status: row.status,
      events: records.map((record) => ({ seq: record.seq, at: record.at, ...JSON.parse(record.event_json) })),
      next_after_seq: records.at(-1)?.seq || afterSeq,
      truncated: db.prepare("SELECT EXISTS(SELECT 1 FROM node_transcripts WHERE job_id = ? AND node_id = ? AND (json_extract(event_json, '$.kind') = 'truncated' OR json_extract(event_json, '$.content_truncated') = 1)) AS value").get(jobId, nodeId).value === 1,
      result: run?.result == null ? null : redactSecrets(typeof run.result === 'string' ? run.result : JSON.stringify(run.result)).slice(0, MAX_TRANSCRIPT_EVENT_CHARS),
      handoff: run?.handoff == null ? null : redactSecrets(typeof run.handoff === 'string' ? run.handoff : JSON.stringify(run.handoff)).slice(0, MAX_TRANSCRIPT_EVENT_CHARS),
    });
  }
  if (req.method === 'GET' && pathname === '/v1/warehouse/skills') {
    return send(res, 200, { skills: await listWarehouseSkills() });
  }
  // queenctl service stop. Token only (never a browser session), and the same
  // clean shutdown as SIGTERM, which Windows cannot deliver to another process.
  if (req.method === 'POST' && pathname === '/v1/service/shutdown') {
    if (req.headers.authorization !== `Bearer ${serviceToken}`) return send(res, 403, { error: 'Shutdown needs the service token.' });
    send(res, 202, { stopping: true, active_jobs: activeJobs.size });
    setImmediate(() => beginShutdown('a shutdown request'));
    return;
  }
  if (req.method === 'GET' && pathname === '/v1/personalities') {
    return send(res, 200, await personalityListing(dataDir));
  }
  if (req.method === 'PUT' && pathname === '/v1/personality') {
    const body = await readJson(req);
    if (typeof body.id !== 'string' || !body.id) return send(res, 400, { error: 'id is required.' });
    try { await setActivePersonality(dataDir, body.id); }
    catch (error) { return send(res, 400, { error: error.message }); }
    return send(res, 200, await personalityListing(dataDir));
  }
  // The Queen's saved workers. Shipped catalog agents are listed with them only when the
  // user turned on "shipped templates" (off by default, so they stay out of her context).
  if (req.method === 'GET' && pathname === '/v1/workers') {
    const archived = url.searchParams.get('archived') === '1';
    const shipped = shippedTemplatesOn();
    return send(res, 200, { workers: savedWorkers.list({ archived }), shipped_templates: shipped,
      ...(shipped && !archived ? { shipped: [...catalog.agents.values()].sort(byOrder).map((a) => ({ ...agentSummary(a), shipped: true })) } : {}) });
  }
  const savedMatch = /^\/v1\/workers\/([^/]+)(?:\/(archive|restore))?$/.exec(pathname);
  if (savedMatch && (req.method === 'GET' || req.method === 'POST')) {
    let id; try { id = decodeURIComponent(savedMatch[1]); } catch { return send(res, 400, { error: 'Invalid URL parameters.' }); }
    if (req.method === 'GET' && !savedMatch[2]) {
      const entry = savedWorkers.get(id);
      return entry ? send(res, 200, { worker: { ...savedWorkers.summary(entry), instructions: entry.instructions } }) : send(res, 404, { error: `No saved worker '${id}'.` });
    }
    if (workerTokenJob(req)) return send(res, 403, { error: 'Only the Queen can change saved workers.' });
    if (id === 'save' && !savedMatch[2]) {
      const body = await readJson(req);
      let source = body.source;
      if (body.job_id !== undefined) {
        const job = typeof body.job_id === 'string' ? jobSelect.get(body.job_id) : null;
        if (!job) return send(res, 404, { error: 'Job not found.' });
        source = parseJson(job.chain_snapshot_json, []).find((w) => w.id === body.worker);
        if (!source) return send(res, 404, { error: `Job ${body.job_id} has no worker '${String(body.worker).slice(0, 100)}'.` });
      }
      if (!source || typeof source !== 'object') return send(res, 400, { error: 'Give job_id and worker, or a source worker.' });
      const saved = savedWorkers.save({ id: body.id, name: body.name, description: body.description, source, replace: body.replace === true });
      return send(res, saved.status, saved.status === 200 ? { worker: saved.worker } : { error: saved.error });
    }
    if (req.method === 'POST' && savedMatch[2]) {
      const out = savedMatch[2] === 'archive' ? savedWorkers.archive(id) : savedWorkers.restore(id);
      return send(res, out.status, out.status === 200 ? { worker: out.worker } : { error: out.error });
    }
  }
  if (pathname === '/v1/settings/shipped-templates' && (req.method === 'GET' || req.method === 'PUT')) {
    if (req.method === 'PUT') {
      if (workerTokenJob(req)) return send(res, 403, { error: 'Only the user can change this setting.' });
      const body = await readJson(req);
      if (typeof body.enabled !== 'boolean') return send(res, 400, { error: 'enabled must be true or false.' });
      saveSetting.run('shipped_templates', body.enabled ? 'on' : 'off');
    }
    return send(res, 200, { enabled: shippedTemplatesOn() });
  }
  // Shipped worker roles (catalog/agents): the user's library in the UI, and the Queen's
  // only when the user turned shipped templates on (see /v1/workers).
  if (req.method === 'GET' && pathname === '/v1/catalog') {
    return send(res, 200, { agents: [...catalog.agents.values()].sort(byOrder).map(agentSummary) });
  }
  const catalogMatch = /^\/v1\/catalog\/agents\/([^/]+)$/.exec(pathname);
  if (req.method === 'GET' && catalogMatch) {
    const agent = catalog.agents.get(catalogMatch[1]);
    if (!agent) return send(res, 404, { error: `Unknown shipped agent '${catalogMatch[1]}'.` });
    return send(res, 200, { agent });
  }
  if (req.method === 'GET' && pathname === '/v1/adapters') {
    return send(res, 200, { adapters: listAdapterMetadata() });
  }
  if (req.method === 'GET' && pathname === '/v1/models') {
    const type = url.searchParams.get('type');
    const catalog = await getModelCatalog(url.searchParams.get('refresh') === '1');
    if (type && isKnownAdapter(type)) {
      return send(res, 200, { models: catalog[type] || [], cached_at: catalog.cached_at, error: (catalog.errors && catalog.errors[type]) || null });
    }
    return send(res, 200, catalog);
  }
  if (req.method === 'POST' && pathname === '/v1/warehouse/skills/import') {
    const body = await readJson(req);
    try {
      const imported = await importSkillFromPath(body.path);
      return send(res, 200, { ok: true, skill: imported });
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
  }
  if (req.method === 'POST' && pathname === '/v1/warehouse/skills/pick') {
    try {
      const chosenPath = await pickDirectoryWithFileManager();
      if (!chosenPath) {
        return send(res, 200, { ok: false, cancelled: true });
      }
      return send(res, 200, { ok: true, path: chosenPath });
    } catch (err) {
      return send(res, 500, { error: err.message });
    }
  }
  if (req.method === 'POST' && pathname === '/v1/warehouse/skills/upload') {
    const body = await readJson(req);
    if (!Array.isArray(body.files) || body.files.length === 0) {
      return send(res, 400, { error: 'No files provided in upload.' });
    }
    const tempUploadDir = path.join(os.tmpdir(), `queen-skill-upload-${randomUUID()}`);
    await mkdir(tempUploadDir, { recursive: true, mode: 0o700 });
    try {
      for (const file of body.files) {
        const relPath = path.normalize(file.path || file.name).replace(/^(\.\.(\/|\\|$))+/, '');
        const fullDest = path.join(tempUploadDir, relPath);
        if (!within(tempUploadDir, fullDest)) continue;
        await mkdir(path.dirname(fullDest), { recursive: true, mode: 0o700 });
        const data = file.isBase64 ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');
        await writeFile(fullDest, data, { mode: 0o600 });
      }

      let skillDir = tempUploadDir;
      try {
        await access(path.join(tempUploadDir, 'SKILL.md'), fsConstants.R_OK);
      } catch {
        const entries = await readdir(tempUploadDir, { withFileTypes: true });
        const dirEntry = entries.find((e) => e.isDirectory());
        if (dirEntry) {
          const subDir = path.join(tempUploadDir, dirEntry.name);
          try {
            await access(path.join(subDir, 'SKILL.md'), fsConstants.R_OK);
            skillDir = subDir;
          } catch {}
        }
      }

      const imported = await importSkillFromPath(skillDir);
      return send(res, 200, { ok: true, skill: imported });
    } catch (err) {
      return send(res, 400, { error: err.message });
    } finally {
      await rm(tempUploadDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  // Submit: a job is a work order and a target directory. The Queen leads it: she
  // spawns the workers (room routes below) and closes it.
  if (req.method === 'POST' && (pathname === '/v1/gui/jobs' || pathname === '/v1/jobs')) {
    const body = await readJson(req);
    if (typeof body.work_order !== 'string' || !body.work_order.trim()) return send(res, 400, { error: 'Work order must be non-empty text.' });
    if (body.project_root !== undefined && (typeof body.project_root !== 'string' || !body.project_root.trim())) return send(res, 400, { error: 'Target directory must be non-empty text.' });
    for (const key of ['workflow', 'workflow_id', 'workflowId', 'skip_before_run', 'from_job_id', 'skills', 'acceptance_checks']) {
      if (body[key] !== undefined && body[key] !== null) return send(res, 400, { error: `${key} is no longer supported: workflows were removed. A job is a work order the Queen leads; she spawns its workers (queenctl spawn).` });
    }
    let projectRoot;
    try {
      projectRoot = await realpath(body.project_root === undefined ? canonicalProjectRoot : body.project_root.trim());
      const targetStat = await stat(projectRoot);
      if (!targetStat.isDirectory()) throw new Error('Target must be a directory.');
      await access(projectRoot, fsConstants.R_OK | fsConstants.X_OK);
      if (within(projectRoot, await realpath(dataDir))) throw new Error('Queen data directory must be outside the target directory.');
    } catch (error) {
      return send(res, 400, { error: `Invalid target directory: ${error.message}` });
    }
    // A retry with the same submission ID replays the accepted job when the text and
    // target are identical, and is refused otherwise.
    const submissionId = typeof body.submission_id === 'string' && body.submission_id.trim() ? body.submission_id.trim().slice(0, 200) : randomUUID();
    const existing = jobBySubmission.get(submissionId);
    if (existing) {
      if (existing.work_order !== body.work_order) return send(res, 409, { error: 'This submission ID is already bound to different work-order text.' });
      if ((existing.project_root || canonicalProjectRoot) !== projectRoot) return send(res, 409, { error: 'This submission ID is already bound to a different target directory.' });
      return send(res, 200, { job_id: existing.job_id, submission_id: submissionId, project_root: existing.project_root || canonicalProjectRoot, status: existing.status, idempotent_replay: true });
    }
    const jobId = randomUUID();
    const now = new Date().toISOString();
    const jobDir = path.join(dataDir, 'jobs', jobId);
    let jobAccepted = false;
    try {
      await mkdir(path.join(jobDir, 'snapshot'), { recursive: true, mode: 0o700 });
      await writeFile(path.join(jobDir, 'snapshot', 'work-order.md'), body.work_order, { mode: 0o600 });
      db.prepare(`INSERT INTO jobs(job_id, submission_id, work_order, profile_instructions, status, activity, created_at, updated_at,
        chain_snapshot_json, node_runs_json, project_root, acceptance_status, mode) VALUES(?, ?, ?, '', 'queued', 'Queued', ?, ?, '[]', '[]', ?, 'not_configured', 'room')`)
        .run(jobId, submissionId, body.work_order, now, now, projectRoot);
      jobAccepted = true;
      appendJobEvent(jobId, 'job.accepted', { payload: { submission_id: submissionId, project_root: projectRoot } });
      broadcastJob(jobSelect.get(jobId), 'job-created');
      send(res, 202, { job_id: jobId, submission_id: submissionId, project_root: projectRoot, status: 'queued', idempotent_replay: false });
      setImmediate(() => tryDispatch());
      return;
    } finally {
      // No job row means nothing references this folder.
      if (!jobAccepted) await rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (req.method === 'POST' && pathname === '/v1/workspaces/prune') {
    const body = await readJson(req);
    const olderThanDays = body.older_than_days === undefined ? 7 : body.older_than_days;
    if (typeof olderThanDays !== 'number' || !Number.isFinite(olderThanDays) || olderThanDays < 0) return send(res, 400, { error: 'older_than_days must be a number of days, zero or more.' });
    if (body.job_id !== undefined && typeof body.job_id !== 'string') return send(res, 400, { error: 'job_id must be a job ID.' });
    let onlyRoot = null;
    if (body.project_root !== undefined) {
      try { onlyRoot = await realpath(String(body.project_root)); } catch { return send(res, 400, { error: 'project_root must be an existing directory.' }); }
    }
    const outcome = await pruneJobs({ olderThanDays, jobId: body.job_id, projectRoot: onlyRoot, dryRun: body.dry_run === true });
    if (body.job_id !== undefined && !outcome.removed.length && !outcome.skipped.length) return send(res, 404, { error: `Unknown job '${body.job_id.slice(0, 100)}'.` });
    return send(res, 200, outcome);
  }
  if (req.method === 'GET' && pathname === '/v1/jobs') {
    const status = url.searchParams.get('status');
    const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 100;
    if (!Number.isInteger(limit) || limit < 1) return send(res, 400, { error: 'limit must be a positive whole number.' });
    return send(res, 200, { jobs: listedJobs({ status: status || null, limit }) });
  }
  if (req.method === 'GET' && pathname === '/v1/jobs/events') {
    sseClients.add(res);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const heartbeat = setInterval(() => {
      let sink = sseSinks.get(res);
      if (!sink) {
        sink = createSseSink(res);
        sseSinks.set(res, sink);
      }
      // Heartbeats use the same bounded sink as job frames: a client that
      // stops reading accumulates at most the cap, then is released.
      sink.write(': ping\n\n');
      if (sink.isClosed()) cleanup();
    }, SSE_HEARTBEAT_MS);
    const cleanup = () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
      sseSinks.delete(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    return;
  }
  const ledMatch = /^\/v1\/jobs\/([^/]+)\/led\/(close|keep)$/.exec(pathname);
  if (ledMatch && req.method === 'POST') {
    let jobId; try { jobId = decodeURIComponent(ledMatch[1]); } catch { return send(res, 400, { error: 'Invalid URL parameters.' }); }
    if (workerTokenJob(req)) return send(res, 403, { error: 'Only the Queen can do this.' });
    const { status, ...payload } = (ledMatch[2] === 'close' ? ledClose : ledKeep)(jobId, await readJson(req)); return send(res, status, payload);
  }
  if (req.method === 'GET' && pathname === '/v1/resume') {
    if (workerTokenJob(req)) return send(res, 403, { error: 'Only the Queen can do this.' });
    const { status, ...payload } = resumeOverview(); return send(res, status, payload);
  }
  const verifyMatch = /^\/v1\/jobs\/([^/]+)\/(verify(?:\/run)?|diff)$/.exec(pathname);
  if (verifyMatch) {
    let jobId; try { jobId = decodeURIComponent(verifyMatch[1]); } catch { return send(res, 400, { error: 'Invalid URL parameters.' }); }
    const row = jobSelect.get(jobId);
    if (!row) return send(res, 404, { error: 'Job not found.' });
    let result;
    if (verifyMatch[2] === 'diff' && req.method === 'GET') result = await workerDiff(jobId, { worker: url.searchParams.get('worker') || null, execution: url.searchParams.get('execution') || null, stat: url.searchParams.get('stat') === '1' });
    else if (workerTokenJob(req)) result = { status: 403, error: 'Only the Queen can do this.' };
    else if (verifyMatch[2] === 'verify' && req.method === 'GET') result = { status: 200, job_id: jobId, commands: jobVerify(row)?.commands || [] };
    else if (verifyMatch[2] === 'verify' && req.method === 'PUT') {
      const body = await readJson(req);
      if (row.status !== 'running' && row.status !== 'queued') result = { status: 409, error: 'The job is not open.' };
      else if (body.clear === true) { updateJob(jobId, { verify_json: null }); result = { status: 200, job_id: jobId, commands: [] }; }
      else if (!validVerifyCommands(body.commands)) result = { status: 400, error: 'commands must be 1-10 shell commands (max 2,000 characters each).' };
      else { updateJob(jobId, { verify_json: JSON.stringify({ commands: body.commands.map((c) => c.trim()) }) }); appendJobEvent(jobId, 'room.verify_set', { payload: { commands: body.commands.length } }); result = { status: 200, job_id: jobId, commands: body.commands.map((c) => c.trim()) }; }
    } else if (verifyMatch[2] === 'verify/run' && req.method === 'POST') {
      if (row.status !== 'running') result = { status: 409, error: 'The job is not running.' };
      else if (!jobVerify(row)) result = { status: 409, error: 'This job has no verification commands: set them with queenctl verify <job-id> set "<command>".' };
      else { const ran = await runJobVerify(jobId, { logName: `verify-${Date.now()}.log`, label: 'on request' }); result = { status: 200, job_id: jobId, ...ran }; }
    } else result = { status: 405, error: 'Unsupported request.' };
    const { status, ...payload } = result; return send(res, status, payload);
  }
  const roomMatch = /^\/v1\/jobs\/([^/]+)\/room(?:\/(ask|tell|inbox|read|spawn|queen)(?:\/([^/]+))?)?$/.exec(pathname);
  if (roomMatch) {
    let jobId; try { jobId = decodeURIComponent(roomMatch[1]); } catch { return send(res, 400, { error: 'Invalid URL parameters.' }); }
    const row = jobSelect.get(jobId);
    if (!row) return send(res, 404, { error: 'Job not found.' });
    const [, , action, askId] = roomMatch;
    let result;
    // `?for=<worker>` lists only the teammates that worker may contact (queenctl peers).
    const forWorker = url.searchParams.get('for');
    if (!action && req.method === 'GET') result = { status: 200, job_id: jobId, mode: row.mode, team: (forWorker ? [...roomRoster(row).filter((w) => w.id === forWorker), ...roomPeers(row, roomRoster(row), forWorker)] : roomRoster(row)).map((w) => ({ id: w.id, name: w.name, type: w.type, model: w.model, summary: w.summary })), messages: roomMessages(jobId), spend: roomSpend(jobId) };
    // Spawning workers and reading the Queen's inbox are the Queen's (service token only).
    else if ((action === 'spawn' || action === 'queen') && workerTokenJob(req)) result = { status: 403, error: 'Only the Queen can do this.' };
    else if (action === 'spawn' && req.method === 'POST') result = await roomSpawn(jobId, await readJson(req));
    else if (action === 'queen' && req.method === 'GET') result = await queenInbox(jobId, Number(url.searchParams.get('wait') || 0) * 1000);
    else if (action === 'ask' && req.method === 'POST' && !askId) {
      const body = await readJson(req);
      if (body.forward_from !== undefined && !workerTokenJob(req)) {
        const fwd = typeof body.forward_from === 'string' ? forwardText(jobId, body.forward_from, body.text) : { error: { status: 400, error: 'forward_from must be a worker ID.' } };
        result = fwd.error || (body.to === body.forward_from ? { status: 400, error: 'Forward a report to another worker.' } : roomAsk(jobId, { to: body.to, text: fwd.text, from: 'queen' }));
      } else result = roomAsk(jobId, !workerTokenJob(req) ? { ...body, from: 'queen' } : (body.from === 'queen' ? { ...body, from: '' } : body));
    }
    else if (action === 'ask' && req.method === 'GET' && askId) result = await roomAskResult(jobId, askId, Number(url.searchParams.get('wait') || 0) * 1000);
    // A note sent with the service token (the user or the Queen) comes from 'queen'.
    else if (action === 'tell' && req.method === 'POST') { const body = await readJson(req); result = roomTell(jobId, workerTokenJob(req) ? body : { ...body, from: 'queen' }); }
    else if (action === 'read' && req.method === 'GET') result = roomRead(jobId, url.searchParams.get('peer') || '');
    else if (action === 'inbox' && req.method === 'POST') {
      const body = await readJson(req);
      const notes = isTalkMode(row.mode) && row.status === 'running' && isValidWorkerId(body.node_id) ? drainRoomInbox(jobId, body.node_id) : '';
      result = { status: 200, notes, hook_output: body.hook ? hookOutput(body.hook, notes) : undefined };
    } else result = { status: 405, error: 'Unsupported room request.' };
    const { status, ...payload } = result; return send(res, status, payload);
  }
  const controlMatch=/^\/v1\/jobs\/([^/]+)\/nodes\/([^/]+)\/(handoff|loop-complete|complete|before-run-decision)$/.exec(pathname);
  if(req.method === 'POST' && controlMatch) {
    let jobId,nodeId;try{jobId=decodeURIComponent(controlMatch[1]);nodeId=decodeURIComponent(controlMatch[2]);}catch{return send(res,400,{error:'Invalid URL parameters.'});}
    const result=acceptWorkerControl(jobId,nodeId,await readJson(req),controlMatch[3] === 'before-run-decision' ? 'before-run' : controlMatch[3] === 'loop-complete' ? 'complete':controlMatch[3] === 'complete' ? 'finish':'handoff');
    const {status,...body}=result;return send(res,status,body);
  }
  const eventsMatch = /^\/v1\/jobs\/([^/]+)\/events$/.exec(pathname);
  if (req.method === 'GET' && eventsMatch) {
    let jobId;
    try { jobId = decodeURIComponent(eventsMatch[1]); } catch { return send(res, 400, { error: 'Invalid job ID.' }); }
    const row = jobSelect.get(jobId);
    if (!row) return send(res, 404, { error: 'Job not found.' });
    const afterSeq = Math.max(0, Math.floor(Number(url.searchParams.get('after_seq') || 0)) || 0);
    const limit = Math.min(500, Math.max(1, Math.floor(Number(url.searchParams.get('limit') || 200)) || 200));
    const events = readJobEvents(jobId, afterSeq, limit);
    return send(res, 200, {
      job_id: jobId,
      events,
      next_after_seq: events.length > 0 ? events[events.length - 1].seq : afterSeq,
      last_event_seq: getLastEventSeq(jobId),
    });
  }
  const summaryMatch = /^\/v1\/jobs\/([^/]+)\/summary$/.exec(pathname);
  if (req.method === 'GET' && summaryMatch) {
    let jobId;
    try { jobId = decodeURIComponent(summaryMatch[1]); } catch { return send(res, 400, { error: 'Invalid job ID.' }); }
    const row = jobSelect.get(jobId);
    if (!row) return send(res, 404, { error: 'Job not found.' });
    return send(res, 200, buildJobSummary(row));
  }
  const cancelMatch = /^\/v1\/jobs\/([^/]+)\/cancel$/.exec(pathname);
  if (req.method === 'POST' && cancelMatch) {
    let jobId;
    try { jobId = decodeURIComponent(cancelMatch[1]); } catch { return send(res, 400, { error: 'Invalid job ID.' }); }
    let reason = '';
    try {
      const body = await readJson(req);
      if (body.reason !== undefined) {
        if (typeof body.reason !== 'string') return send(res, 400, { error: 'Cancel reason must be text.' });
        reason = body.reason;
      }
    } catch (error) {
      return send(res, error.statusCode || 400, { error: error.message || 'Invalid request.' });
    }
    if (reason.length > 5000) return send(res, 400, { error: 'Cancel reason is too long.' });
    const outcome = cancelJob(jobId, reason);
    if (outcome.status === 404) return send(res, 404, { error: outcome.error });
    return send(res, 200, { ok: true, job: outcome.job, ...(outcome.idempotent_replay ? { idempotent_replay: true } : {}) });
  }
  const match = /^\/v1\/jobs\/([^/]+)$/.exec(pathname);
  if (req.method === 'GET' && match) {
    let jobId;
    try { jobId = decodeURIComponent(match[1]); } catch { return send(res, 400, { error: 'Invalid job ID.' }); }
    const row = jobSelect.get(jobId);
    return row ? send(res, 200, publicJob(row)) : send(res, 404, { error: 'Job not found.' });
  }
  return send(res, 404, { error: 'Not found.' });
}

let vite = null;
const httpServer = createHttpServer((req, res) => {
  if (req.url.startsWith('/v1/')) {
    api(req, res).catch((error) => {
      if (!res.headersSent) send(res, error.statusCode || 500, { error: error.message || 'Service error.' });
      else res.destroy(error);
    });
    return;
  }
  if (vite) return vite.middlewares(req, res);
  serveBuiltUi(req, res).catch((error) => send(res, 500, { error: error.message }));
});

async function serveBuiltUi(req, res) {
  let requested;
  try { requested = decodeURIComponent(new URL(req.url, `http://${host}:${port}`).pathname); } catch { return send(res, 400, { error: 'Invalid path.' }); }
  let filename = path.resolve(rootDir, 'dist', `.${requested}`);
  if (!within(path.resolve(rootDir, 'dist'), filename)) return send(res, 400, { error: 'Invalid path.' });
  let data;
  try { data = await readFile(filename); } catch { filename = path.join(rootDir, 'dist', 'index.html'); data = await readFile(filename); }
  const contentType = filename.endsWith('.js') ? 'text/javascript' : filename.endsWith('.css') ? 'text/css' : filename.endsWith('.svg') ? 'image/svg+xml' : filename.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream';
  res.writeHead(200, { 'content-type': contentType, 'cache-control': filename.endsWith('.html') ? 'no-cache' : 'public, max-age=31536000, immutable' });
  res.end(data);
}

if (process.argv.includes('--dev')) {
  const { createServer } = await import('vite');
  vite = await createServer({ configFile: path.join(rootDir, 'ui', 'vite.config.ts'), server: { middlewareMode: true, hmr: { server: httpServer } }, appType: 'spa' });
}

// Task 2: restart recovery runs here so every helper above is initialized.
// Queued jobs keep their id, target, work order, snapshots, and events and
// resume via the dispatcher. Running jobs are marked interrupted with an
// explicit uncertainty reason and never replayed.
async function recoverAfterRestart() {
  // A hard crash leaves detached worker groups running. Stop the ones that
  // still belong to their job before anything is dispatched: the per-target
  // lock is in memory, so a survivor would otherwise share its target with
  // the next job.
  let survivors = [];
  try { survivors = db.prepare('SELECT job_id, node_id, pgid FROM worker_processes').all().filter((r) => groupBelongsToJob(r.pgid, r.job_id)); }
  catch (error) { process.stderr.write(`Could not check for surviving workers: ${error.message}\n`); }
  for (const { pgid } of survivors) killProcessGroup(pgid, 'SIGTERM');
  const stopped = new Set(survivors.map((r) => r.job_id));
  for (const jobId of restartRunningJobs) {
    try {
      const row = jobSelect.get(jobId);
      if (!row || row.status !== 'running') continue;
      let runs = null;
      try { runs = row.node_runs_json ? JSON.parse(row.node_runs_json) : null; } catch { runs = null; }
      finishJobInterrupted(jobId, {
        nodeRuns: runs,
        runningIndex: Array.isArray(runs) ? runs.findIndex((n) => n.status === 'running') : -1,
        reason: stopped.has(jobId)
          ? 'Service restarted during execution; the surviving worker process was stopped and may have partially edited files.'
          : 'Service restarted during execution; the worker may have partially edited files.',
      });
    } catch {}
  }
  if (survivors.length) {
    const settle = async (ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && survivors.some((r) => processGroupAlive(r.pgid))) await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await settle(cancelKillGraceMs);
    for (const r of survivors) if (groupBelongsToJob(r.pgid, r.job_id)) killProcessGroup(r.pgid, 'SIGKILL');
    await settle(2000);
    process.stdout.write(`Stopped ${survivors.length} worker process group(s) left by a previous service process.\n`);
  }
  try { db.exec('DELETE FROM worker_processes'); } catch {}
  if (shuttingDown) return;
  dispatchingEnabled = true;
  setImmediate(() => tryDispatch());
}

let shutdownTimer = null;
let shutdownExiting = false;
let shutdownPgids = [];
let shutdownSettling = false;

function checkShutdownDrained() {
  if (!shuttingDown || shutdownExiting) return;
  if (activeJobs.size === 0) settleShutdownGroupsThenFinish();
}

// Wait for captured worker process groups to actually exit before closing
// SQLite and exiting: direct-worker settle (activeJobs drained) does not
// imply descendants are gone. SIGKILL each surviving group, then poll for
// exit with a short bounded deadline. Timers here stay ref'd so the service
// cannot exit mid-wait and orphan an editing descendant.
function settleShutdownGroupsThenFinish() {
  if (shutdownExiting) return;
  if (shutdownSettling) return;
  shutdownSettling = true;
  for (const pgid of shutdownPgids) {
    if (processGroupAlive(pgid)) killProcessGroup(pgid, 'SIGKILL');
  }
  const deadline = Date.now() + 2000;
  const poll = () => {
    if (shutdownExiting) return;
    const alive = shutdownPgids.filter((pgid) => processGroupAlive(pgid));
    if (alive.length === 0 || Date.now() >= deadline) {
      untrackJobChildrenAll();
      finishShutdown();
      return;
    }
    shutdownTimer = setTimeout(poll, 50);
  };
  poll();
}

function finishShutdown() {
  if (shutdownExiting) return;
  shutdownExiting = true;
  if (shutdownTimer) clearTimeout(shutdownTimer);
  for (const res of sseClients) {
    try { res.end(); } catch {}
  }
  sseClients.clear();
  sseSinks.clear();
  const closeService = () => {
    try { db.close(); } catch {}
    process.exit(0);
  };
  if (vite) vite.close().finally(() => httpServer.close(() => closeService()));
  else httpServer.close(() => closeService());
  // Hard backstop: never hang shutdown longer than the grace window plus a
  // small close allowance.
  const force = setTimeout(() => process.exit(0), 2000);
  if (typeof force?.unref === 'function') force.unref();
}

function beginShutdown(signal) {
  if (shuttingDown) {
    // Second signal: a forced crash cannot guarantee cleanup; exit at once
    // so startup reports the uncertain prior execution instead of claiming a
    // safe cancel.
    process.exit(1);
    return;
  }
  shuttingDown = true;
  dispatchingEnabled = false;
  process.stdout.write(`Queen service received ${signal}; draining workers...\n`);
  // Stop accepting new starts, terminate active trees at once, and persist
  // interruption immediately: a worker killed mid-edit must never be reported
  // as failed or succeeded. The bounded wait below is only for process exit
  // and clean SQLite close, with SIGKILL escalation for stuck trees.
  shutdownPgids = [...activeGroups.values()].map((group) => group.pgid);
  for (const jobId of [...activeJobs]) {
    killJobTrees(jobId, 'SIGTERM');
    try {
      const row = jobSelect.get(jobId);
      if (row && row.status === 'running') {
        let runs = null;
        try { runs = row.node_runs_json ? JSON.parse(row.node_runs_json) : null; } catch { runs = null; }
        finishJobInterrupted(jobId, {
          nodeRuns: runs,
          runningIndex: Array.isArray(runs) ? runs.findIndex((n) => n.status === 'running') : -1,
          reason: 'Service is shutting down; the worker may have partially edited files.',
        });
      }
    } catch {}
  }
  if (activeJobs.size === 0) {
    settleShutdownGroupsThenFinish();
    return;
  }
  shutdownTimer = setTimeout(() => {
    for (const pgid of shutdownPgids) killProcessGroup(pgid, 'SIGKILL');
    untrackJobChildrenAll();
    finishShutdown();
  }, shutdownGraceMs);
}

function untrackJobChildrenAll() {
  activeChildren.clear();
  activeGroups.clear();
}

// Bind first: recovery rewrites job state, so it must not run in a process
// that turns out to be unable to serve.
httpServer.once('error', (error) => {
  process.stderr.write(`Queen service could not listen on ${host}:${port}: ${error.message}\n`);
  process.exit(1);
});
httpServer.listen(port, host, () => {
  process.stdout.write(`Queen service listening at http://${host}:${port}\nProject: ${canonicalProjectRoot}\nData: ${dataDir}\n`);
  recoverAfterRestart().catch((error) => {
    process.stderr.write(`Restart recovery failed: ${error.message}\n`);
    if (!shuttingDown) { dispatchingEnabled = true; tryDispatch(); }
  });
  if (retentionDays > 0) {
    const sweep = () => {
      if (shuttingDown || pruning) return;
      pruning = true;
      pruneJobs({ olderThanDays: retentionDays }).catch((error) => process.stderr.write(`Retention cleanup failed: ${error.message}\n`)).finally(() => { pruning = false; });
    };
    setTimeout(sweep, 30_000).unref();
    setInterval(sweep, 6 * 3_600_000).unref();
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => beginShutdown(signal));
