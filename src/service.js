import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer as createHttpServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { access, chmod, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants as fsConstants, existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  getAdapter,
  getAdapterCommand,
  getDefaultModel,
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
import { buildBeforeRunPrompt, buildWorkerPrompt, executionPaths, prepareExecutionContext, publishExecutionOutputs } from './context.js';
import { LED_HOLD_TIMEOUT_MS, LED_NUDGE, buildLedBrief, buildReplyPrompt, isLedMode } from './led.js';
import { ROOM_MAX_DEPTH, ROOM_MESSAGE_LIMIT, ROOM_NUDGE, agyHooksFile, buildAskPrompt, buildRoomBrief, createRoomState, formatNotes, hookOutput, liveHookCommand, roleSummary } from './room.js';
import { EVALUATOR_NUDGE, STEP_NUDGE, STEP_RETRY_NOTE, buildStepPrompt, buildTalkbackBrief, clipStepMessage } from './talkback.js';

// chain: workers run in order and pass handoffs; room: workers talk to each other (src/room.js);
// talkback: a chain whose workers pass final messages and can talk to each other (src/talkback.js).
const WORKFLOW_MODES = ['chain', 'room', 'talkback', 'led', 'led-direct'];
// Modes whose workers use the team-room broker (queenctl ask / tell / read).
const isTalkMode = (mode) => mode === 'room' || mode === 'talkback' || isLedMode(mode);
import { folderSize, removeWorkspace, workspaceExists, workspacePath } from './workspace.js';
import { agentSummary, agentWorker, byOrder, loadCatalog, templateSummary, templateWorkflow } from './catalog.js';
import { personalityListing, setActivePersonality } from './personality.js';
import { defaultDataDir, findExecutable, isWindows, prependPath, spawnCli } from './platform.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.QUEEN_PORT || 4174);
const host = '127.0.0.1';
const printTimeout = process.env.QUEEN_PRINT_TIMEOUT || '0s';
const printTimeoutMs = parseDuration(printTimeout);
const dataDir = path.resolve(process.env.QUEEN_DATA_DIR || defaultDataDir());
// Shipped template agents and workflow templates; a broken catalog stops startup.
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
// Shown to workers as ## Handoff instructions when a worker has no custom handoff_prompt.
const EVALUATOR_GUIDANCE = 'Use queenctl handoff "<concrete repair feedback>" to repeat, or queenctl loop complete "<evaluation evidence>" to accept. Both support -f <report-file>. These commands use your injected execution identity and create the structured decision for you. Do not issue both or repeat your decision in final JSON. Include evidence paths and any suffix guidance in the accepted report.';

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

// The earlier job whose workspace this job may read (`submit --from`).
function workspaceReference(row) {
  if (!row?.from_job_id) return null;
  const earlier = jobSelect.get(row.from_job_id);
  return { jobId: row.from_job_id, projectRoot: earlier?.project_root || canonicalProjectRoot };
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
const workerRetries = (() => { const value = Number(process.env.QUEEN_WORKER_RETRIES ?? 1); return Number.isInteger(value) && value >= 0 && value <= 5 ? value : 1; })();
const workerRetryDelayMs = parseGraceMs(process.env.QUEEN_WORKER_RETRY_DELAY_MS, 3_000);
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
const beforeRunExecutionSelect = db.prepare("SELECT run_json FROM node_executions WHERE job_id = ? AND json_extract(run_json, '$.placement') = 'before-run' ORDER BY sequence LIMIT 1");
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
 const executions=executionsFor(row.job_id);
 const beforeSnapshot=parseJson(row.before_run_snapshot_json);
 const beforeRun=executions.find(e=>e.placement === 'before-run');
 const staged=beforeRun ? controlsFor(row.job_id,beforeRun.execution_id).find(c=>c.kind === 'before-run') : null;
 const skipped=parseJson(row.before_run_skip_json);
 const before=skipped ? {id:skipped.id,name:skipped.name,status:'skipped',skipped_at_submission:true,reason:'Skipped at submission (--skip-before-run).'} : beforeSnapshot ? {...(beforeRun || {id:beforeSnapshot.id,name:beforeSnapshot.name,status:['queued','running'].includes(row.status) ? 'pending' : 'skipped'}),
   staged_decision:staged?.decision || null,staged_report:beforeRun?.decision ? null : staged?.report || null} : null;
 return {before_run:before,usage:sumUsage(executions),...ledView(row.job_id),executions:executions.map(executionSummary), active_execution_id:row.active_execution_id || null, loop:parseJson(row.loop_state_json), workflow_version:row.workflow_version || null,
 job_dir:path.join(dataDir,'jobs',row.job_id),...(isTalkMode(row.mode) ? {} : {workspace_path:workspacePath(row.project_root || canonicalProjectRoot,row.job_id)}),...(row.from_job_id ? {from_job_id:row.from_job_id} : {}),...(row.pruned_at ? {pruned_at:row.pruned_at} : {})};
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
];
for (let version = db.prepare('PRAGMA user_version').get().user_version; version < MIGRATIONS.length; version += 1) {
  MIGRATIONS[version]();
  db.exec(`PRAGMA user_version = ${version + 1}`);
}

const initialWorkflow = {
  id: 'workflow-v1',
  name: 'Workflow',
  version: 1,
  active: true,
  nodes: [],
  edges: [],
  after_run: [],
};
const setting = db.prepare('SELECT value FROM settings WHERE key = ?');
const saveSetting = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
const deleteSetting = db.prepare('DELETE FROM settings WHERE key = ?');

const WORKER_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

function isValidWorkerId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 100 && WORKER_ID_REGEX.test(id);
}

function isValidWorkflowId(id) {
  return isValidWorkerId(id);
}

function isValidWorkflowName(name) {
  return typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 100;
}

function normalizeWorkflowNameKey(name) {
  return String(name).trim().toLowerCase();
}

function readWorkflowsCollection() {
  const row = setting.get('workflows');
  if (!row) return null;
  let parsed;
  try { parsed = JSON.parse(row.value); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.workflows)) return null;
  if (!isValidWorkflowId(parsed.defaultId)) return null;
  const seen = new Set();
  const workflows = [];
  for (const w of parsed.workflows) {
    if (!w || !isValidWorkflowId(w.id) || seen.has(w.id)) return null;
    seen.add(w.id);
    workflows.push({
      id: w.id,
      name: typeof w.name === 'string' && w.name.trim() ? String(w.name).slice(0, 100) : 'Workflow',
      version: Number.isFinite(w.version) && w.version >= 0 ? Math.floor(w.version) : 1,
      active: true,
      nodes: Array.isArray(w.nodes) ? w.nodes : [],
      edges: Array.isArray(w.edges) ? w.edges : [],
      before_run: w.before_run ?? null,
      after_run: Array.isArray(w.after_run) ? w.after_run : [],
      mode: WORKFLOW_MODES.includes(w.mode) ? w.mode : 'chain',
    });
  }
  if (!seen.has(parsed.defaultId)) return null;
  return { defaultId: parsed.defaultId, workflows };
}

function writeWorkflowsCollection(collection) {
  saveSetting.run('workflows', JSON.stringify({ defaultId: collection.defaultId, workflows: collection.workflows }));
}

function findWorkflowRaw(collection, id) {
  if (!collection || !isValidWorkflowId(id)) return null;
  return collection.workflows.find((w) => w.id === id) || null;
}

function getDefaultWorkflowRaw(collection) {
  if (!collection || collection.workflows.length === 0) return null;
  return findWorkflowRaw(collection, collection.defaultId) || collection.workflows[0];
}

function resolveWorkflowSelection(collection, selector) {
  if (selector === undefined || selector === null || (typeof selector === 'string' && !selector.trim())) {
    return getDefaultWorkflowRaw(collection);
  }
  const text = String(selector).trim();
  const byId = findWorkflowRaw(collection, text);
  if (byId) return byId;
  const lower = text.toLowerCase();
  return collection.workflows.find((w) => String(w.name).toLowerCase() === lower) || null;
}

function generateWorkflowId(collection) {
  for (let i = 0; i < 20; i += 1) {
    const id = `wf-${randomUUID().slice(0, 8)}`;
    if (!collection.workflows.some((w) => w.id === id)) return id;
  }
  return `wf-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`;
}

function isWorkflowNameTaken(collection, name, excludeId = null) {
  const key = normalizeWorkflowNameKey(name);
  return collection.workflows.some((w) => w.id !== excludeId && normalizeWorkflowNameKey(w.name) === key);
}

// Move flat `workers/<worker-id>/` manifests under
// `workers/<workflow-id>/<worker-id>/` so the same worker ID in different
// workflows stays independent. Failures propagate: the caller persists the
// migrated collection only after every move succeeds, so an interrupted move
// retries on the next startup instead of running with lost configuration.
async function moveFlatWorkerManifestsToScope(targetWorkflowId) {
  const entries = await readdir(workersDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const oldDir = path.join(workersDir, entry.name);
    let isFlatWorker = false;
    try { await access(path.join(oldDir, 'manifest.json'), fsConstants.R_OK); isFlatWorker = true; } catch { isFlatWorker = false; }
    if (!isFlatWorker) continue;
    if (!isValidWorkerId(entry.name)) continue;
    const newDir = path.join(workersDir, targetWorkflowId, entry.name);
    try { await access(path.join(newDir, 'manifest.json'), fsConstants.R_OK); continue; } catch {}
    await mkdir(path.join(workersDir, targetWorkflowId), { recursive: true, mode: 0o700 });
    try {
      await rename(oldDir, newDir);
    } catch (err) {
      if (err?.code === 'EXDEV') {
        await cp(oldDir, newDir, { recursive: true });
        await rm(oldDir, { recursive: true, force: true });
      } else throw err;
    }
  }
}

// Migrate the pre-slice-06 single `workflow` settings row into the `workflows`
// collection as the designated default, preserving canvas, name, and worker
// configuration.
const existingWorkflowRow = setting.get('workflow');
const existingValidCollection = readWorkflowsCollection();
if (!existingValidCollection) {
  let baseWorkflow = null;
  if (existingWorkflowRow) {
    try { baseWorkflow = JSON.parse(existingWorkflowRow.value); } catch { baseWorkflow = null; }
  }
  if (baseWorkflow && Array.isArray(baseWorkflow.nodes)) {
    const convertedNodes = baseWorkflow.nodes.map((node) => {
      if (!isValidWorkerId(node.id)) {
        throw new Error(`Cannot migrate legacy worker: invalid ID '${node?.id}'. Worker IDs must contain only letters, numbers, underscores, and hyphens.`);
      }
      return node;
    });
    baseWorkflow = {
      id: isValidWorkflowId(baseWorkflow.id) ? baseWorkflow.id : 'workflow-v1',
      name: isValidWorkflowName(baseWorkflow.name) ? String(baseWorkflow.name).slice(0, 100) : 'Workflow',
      version: Number.isFinite(baseWorkflow.version) ? baseWorkflow.version : 1,
      active: true,
      nodes: convertedNodes,
      edges: Array.isArray(baseWorkflow.edges) ? baseWorkflow.edges : [],
    };
  } else if (baseWorkflow === null && existingWorkflowRow) {
    baseWorkflow = { ...initialWorkflow };
  } else if (!baseWorkflow) {
    baseWorkflow = { ...initialWorkflow };
  }
  // Move first, persist last: if a move fails or the process is interrupted,
  // the legacy key is still present and the next startup retries instead of
  // running with silently lost worker configuration.
  await moveFlatWorkerManifestsToScope(baseWorkflow.id);
  // Ensure unique name within the fresh single-item collection (trivially unique).
  writeWorkflowsCollection({ defaultId: baseWorkflow.id, workflows: [baseWorkflow] });
  deleteSetting.run('workflow');
} else {
  // Collection exists: drop any stale legacy alias so there is one authority.
  try { deleteSetting.run('workflow'); } catch {}
  // Repair leftovers from interrupted migrations: flat manifests that were
  // never moved belonged to the single pre-slice-06 workflow, i.e. the
  // current default. This runs before the effective-workflow load below so a
  // leftover flat manifest is honored instead of being shadowed by a freshly
  // generated scoped copy.
  await moveFlatWorkerManifestsToScope(existingValidCollection.defaultId);
}

function workerFolderPath(workflowId, workerId) {
  if (!isValidWorkflowId(workflowId)) {
    throw new Error(`Workflow ID '${workflowId}' is invalid. Workflow IDs must contain only letters, numbers, underscores, and hyphens (1-100 characters).`);
  }
  if (!isValidWorkerId(workerId)) {
    throw new Error(`Worker ID '${workerId}' is invalid. Worker IDs must contain only letters, numbers, underscores, and hyphens (1-100 characters).`);
  }
  return path.join(workersDir, workflowId, workerId);
}

function workerManifestPath(workflowId, workerId) {
  return path.join(workerFolderPath(workflowId, workerId), 'manifest.json');
}

async function loadWorkerManifest(workflowId, workerId) {
  if (!isValidWorkflowId(workflowId) || !isValidWorkerId(workerId)) return null;
  try {
    const content = await readFile(workerManifestPath(workflowId, workerId), 'utf8');
    const data = JSON.parse(content);
    if (!data || typeof data !== 'object') return null;
    return {
      id: String(data.id || workerId),
      name: String(data.name || 'Worker'),
      type: isKnownAdapter(data.type) ? data.type : 'agy',
      model: String(data.model || ''),
      effort: normalizeWorkerEffort(data.type, data.effort),
      variant: typeof data.variant === 'string' ? data.variant : '',
      instructions: String(data.instructions || ''),
      ending_prompt: typeof data.ending_prompt === 'string' ? data.ending_prompt : '',
      handoff_prompt: typeof data.handoff_prompt === 'string' ? data.handoff_prompt : '',
      handoff_enabled: data.handoff_enabled !== false,
      context_sources: Array.isArray(data.context_sources) ? data.context_sources.map(String) : [],
      skills: Array.isArray(data.skills) ? data.skills.map(String) : [],
      after_run_interval: Number.isInteger(data.after_run_interval) ? data.after_run_interval : null,
      ...(data.required === true ? { required: true } : {}),
    };
  } catch {
    return null;
  }
}

async function saveWorkerManifest(workflowId, worker) {
  if (!isValidWorkflowId(workflowId)) {
    throw new Error(`Workflow ID '${workflowId}' is invalid. Workflow IDs must contain only letters, numbers, underscores, and hyphens (1-100 characters).`);
  }
  if (!worker || !isValidWorkerId(worker.id)) {
    throw new Error(`Worker ID '${worker?.id}' is invalid. Worker IDs must contain only letters, numbers, underscores, and hyphens (1-100 characters).`);
  }
  const dir = workerFolderPath(workflowId, worker.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const manifest = {
    id: String(worker.id),
    name: String(worker.name || 'Worker').slice(0, 100),
    type: isKnownAdapter(worker.type) ? worker.type : 'agy',
    model: String(worker.model || ''),
    effort: normalizeWorkerEffort(worker.type, worker.effort),
    variant: typeof worker.variant === 'string' ? worker.variant.slice(0, 200) : '',
    instructions: String(worker.instructions || '').slice(0, 20_000),
    ending_prompt: String(worker.ending_prompt || '').slice(0, 20_000),
    handoff_prompt: String(worker.handoff_prompt || '').slice(0, 20_000),
    handoff_enabled: worker.handoff_enabled !== false,
    context_sources: Array.isArray(worker.context_sources) ? worker.context_sources.map(String) : [],
    skills: Array.isArray(worker.skills) ? worker.skills.map((s) => String(s).slice(0, 100)) : [],
  };
  if (Number.isInteger(worker.after_run_interval)) manifest.after_run_interval = worker.after_run_interval;
  if (worker.required === true) manifest.required = true;
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return manifest;
}

function beforeRunFields(raw) {
  if (!raw) return null;
  return Object.fromEntries(['id','name','type','model','effort','variant','instructions','ending_prompt','handoff_prompt','skills','required']
    .filter(key => raw[key] !== undefined).map(key => [key, raw[key]]));
}

function validateBeforeRun(raw, otherWorkers, options = {}) {
  if (raw == null) return { valid: true, worker: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { valid: false, error: 'Before-run agent must be an object or null.' };
  const fail = error => ({ valid: false, error });
  if (!isValidWorkerId(raw.id)) return fail('Before-run agent has an invalid worker ID.');
  if (otherWorkers.some(w => w.id === raw.id)) return fail(`Before-run worker ID '${raw.id}' collides with another worker.`);
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 100) return fail('Before-run agent name must contain 1 to 100 characters.');
  const adapterError = validateWorkerConfig(raw, options);
  if (adapterError) return fail(adapterError);
  if (typeof raw.instructions !== 'string' || !raw.instructions.trim() || raw.instructions.length > 20000) return fail('Before-run instructions must contain 1 to 20,000 characters.');
  for (const key of ['ending_prompt','handoff_prompt']) if (raw[key] !== undefined && (typeof raw[key] !== 'string' || raw[key].length > 20000)) return fail(`Before-run ${key} must be text, at most 20,000 characters.`);
  if (raw.skills !== undefined && (!Array.isArray(raw.skills) || raw.skills.some(id => !isValidWorkerId(id)))) return fail('Before-run skills must be valid skill IDs.');
  if (raw.required !== undefined && typeof raw.required !== 'boolean') return fail('Before-run required must be true or false.');
  if (raw.interval !== undefined || raw.after_run_interval !== undefined || raw.handoff_enabled === false || (raw.context_sources !== undefined && (!Array.isArray(raw.context_sources) || raw.context_sources.length))) return fail('Before-run agents have no interval or upstream context, and always require a report.');
  return { valid: true, worker: { ...beforeRunFields(raw), skills: raw.skills || [], required: raw.required === true } };
}

async function effectiveBeforeRun(workflowId, raw) {
  if (!raw) return null;
  const manifest = await loadWorkerManifest(workflowId, raw.id);
  const worker = beforeRunFields(manifest || raw);
  return { ...worker, required: worker.required === true };
}

async function saveBeforeRun(workflowId, worker) {
  return worker ? beforeRunFields(await saveWorkerManifest(workflowId, worker)) : null;
}

// --- Slice 08: after-run count triggers -------------------------------------
// After-run workers live beside the linear chain: same worker fields plus a
// positive integer interval. They never take part in chain edges and never
// exchange handoffs. Only a newly added worker ID or an interval change
// resets its per-project baseline; renames, reorders, and other config edits
// preserve progress.
const MAX_AFTER_RUN_INTERVAL = 1_000_000;

function parseAfterRunInterval(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isInteger(n) || n < 1 || n > MAX_AFTER_RUN_INTERVAL) {
    return { interval: null, error: `After-run interval must be a positive integer 1-${MAX_AFTER_RUN_INTERVAL}.` };
  }
  return { interval: n, error: null };
}

function normalizeAfterRunEntry(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return { entry: null, error: 'After-run worker must be an object.' };
  const id = String(raw.id || '').slice(0, 100);
  if (!isValidWorkerId(id)) {
    return { entry: null, error: `After-run worker ID '${raw?.id}' is invalid. Worker IDs must contain only letters, numbers, underscores, and hyphens (1-100 characters).` };
  }
  const { interval, error } = parseAfterRunInterval(raw.interval ?? raw.after_run_interval);
  if (error) return { entry: null, error: `After-run worker '${raw.name || id}': ${error}` };
  return {
    entry: {
      id,
      name: String(raw.name || `After-run ${index + 1}`).slice(0, 100),
      type: raw.type,
      model: String(raw.model || ''),
      effort: raw.effort,
      variant: typeof raw.variant === 'string' ? raw.variant : '',
      instructions: String(raw.instructions || ''),
      ending_prompt: typeof raw.ending_prompt === 'string' ? raw.ending_prompt : '',
      handoff_prompt: typeof raw.handoff_prompt === 'string' ? raw.handoff_prompt : '',
      handoff_enabled: raw.handoff_enabled !== false,
      skills: Array.isArray(raw.skills) ? raw.skills.map((s) => String(s)) : [],
      interval,
      position: raw.position && typeof raw.position === 'object' ? raw.position : undefined,
    },
    error: null,
  };
}

function validateAfterRunList(afterRun, chainIds, options = {}) {
  const list = Array.isArray(afterRun) ? afterRun : [];
  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < list.length; i += 1) {
    const { entry, error } = normalizeAfterRunEntry(list[i], i);
    if (error) return { valid: false, error, workers: null };
    if (seen.has(entry.id)) return { valid: false, error: `Duplicate after-run worker ID: ${entry.id}`, workers: null };
    seen.add(entry.id);
    if (chainIds.has(entry.id)) {
      return { valid: false, error: `After-run worker ID '${entry.id}' collides with a main-chain worker. IDs must be disjoint.` };
    }
    if (!entry.name.trim()) return { valid: false, error: 'Every after-run worker must have a name.' };
    const adapterError = validateWorkerConfig(entry, options);
    if (adapterError) return { valid: false, error: adapterError, workers: null };
    if (!entry.instructions.trim()) return { valid: false, error: `After-run worker '${entry.name}' must have instructions.` };
    if (entry.instructions.length > 20_000) return { valid: false, error: `After-run worker '${entry.name}' instructions exceed 20,000 characters.` };
    for (const s of entry.skills) {
      if (typeof s !== 'string' || !isValidWorkerId(s)) {
        return { valid: false, error: `After-run worker '${entry.name}' contains an invalid skill ID '${s}'.` };
      }
    }
    if (typeof entry.handoff_prompt === 'string' && entry.handoff_prompt.length > 20_000) {
      return { valid: false, error: `After-run worker '${entry.name}' handoff prompt exceeds 20,000 characters.` };
    }
    normalized.push(entry);
  }
  return { valid: true, error: null, workers: normalized };
}

function getAfterRunCounter(workflowId, projectRoot) {
  try {
    return db.prepare('SELECT * FROM after_run_counters WHERE workflow_id = ? AND project_root = ?').get(workflowId, projectRoot) || null;
  } catch {
    return null;
  }
}

// On workflow save, only new IDs or interval changes reset baselines across
// every known project for that workflow. Renames, reorders, and other config
// edits preserve progress by design.
function syncAfterRunBaselinesOnSave(workflowId, prevList, nextList) {
  const prevById = new Map((prevList || []).map((w) => [String(w.id), w]));
  const counters = (() => {
    try { return db.prepare('SELECT * FROM after_run_counters WHERE workflow_id = ?').all(workflowId); } catch { return []; }
  })();
  if (counters.length === 0) return;
  const resets = [];
  for (const next of (nextList || [])) {
    const prev = prevById.get(String(next.id));
    const prevInterval = prev ? (prev.interval ?? prev.after_run_interval) : null;
    const isNew = !prev;
    const intervalChanged = prev && Number(prevInterval) !== Number(next.interval);
    if (!isNew && !intervalChanged) continue;
    resets.push(next);
  }
  if (resets.length === 0) return;
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const next of resets) {
      for (const counter of counters) {
        const root = counter.project_root;
        const existing = (() => {
          try { return db.prepare('SELECT * FROM after_run_state WHERE workflow_id = ? AND project_root = ? AND worker_id = ?').get(workflowId, root, String(next.id)); } catch { return null; }
        })();
        if (existing) {
          db.prepare('UPDATE after_run_state SET after_interval = ?, baseline_count = ?, updated_at = ? WHERE workflow_id = ? AND project_root = ? AND worker_id = ?')
            .run(Number(next.interval), counter.success_count, now, workflowId, root, String(next.id));
        } else {
          db.prepare('INSERT INTO after_run_state(workflow_id, project_root, worker_id, after_interval, baseline_count, last_success_count, last_status, last_job_id, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(workflowId, root, String(next.id), Number(next.interval), counter.success_count, null, 'pending', null, now);
        }
      }
    }
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch {}
  }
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
function classifyError(message) {
  const text = String(message || '');
  if (/exceeded the .* time limit|stopped as stalled/i.test(text)) return 'timeout';
  if (/\bcould not start\b/i.test(text)) return 'startup_failure';
  if (/reported that it could not complete the work/i.test(text)) return 'worker_blocked';
  if (/did not produce a valid handoff|handoff exceeds/i.test(text)) return 'handoff_missing';
  if (/skill .* cannot be read|invalid skill assignment|assigned skill .* was not found|Failed to snapshot assigned skill/i.test(text)) return 'skill_unreadable';
  if (/did not match the worker result contract|was not valid JSON|malformed|no structured result|no final result|invalid\b.*\bstatus|did not return a valid result/i.test(text)) return 'contract_violation';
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
function stopJobFromNode(jobId, worker, nodeRuns, i, { error, errorCategory, activitySuffix = 'failed', eventType = 'node.failed' } = {}) {
  finishNodeTiming(nodeRuns[i]);
  nodeRuns[i].status = 'failed';
  nodeRuns[i].error = error;
  nodeRuns[i].error_category = errorCategory;
  // Durable events first, then the broadcast: the live terminal frame must
  // carry a last_event_seq that already includes the final events.
  appendJobEvent(jobId, eventType, {
    nodeId: worker.id,
    payload: { duration_ms: nodeRuns[i].duration_ms, error_category: errorCategory, error: sanitizeUntrustedText(error, MAX_ACTIVITY_CHARS) },
  });
  appendJobEvent(jobId, 'job.finished', { payload: { status: 'failed', error_category: errorCategory } });

  // Handle acceptance checks: if configured, mark as unknown (skipped due to failure)
  const current = jobSelect.get(jobId);
  let acceptancePatch = {};
  if (current?.acceptance_checks_json) {
    try {
      const checks = JSON.parse(current.acceptance_checks_json);
      if (checks.length > 0) {
        const unknownResults = checks.map(c => ({
          check_id: c.id,
          check_type: c.type,
          status: 'unknown',
          expected: c.config,
          actual: { skipped: true, reason: 'execution_failed' },
          evidence: `Acceptance check skipped: job failed during execution (${errorCategory})`,
          timestamp: new Date().toISOString(),
          baseline_captured: false,
        }));
        acceptancePatch = {
          acceptance_status: 'unknown',
          acceptance_results_json: JSON.stringify(unknownResults),
        };
        appendJobEvent(jobId, 'job.acceptance_completed', {
          payload: { status: 'unknown', checks: unknownResults.map(r => ({ check_id: r.check_id, type: r.check_type, status: r.status, evidence: r.evidence.slice(0, MAX_EVENT_PAYLOAD_CHARS) })) },
        });
      }
    } catch {}
  }

  updateJob(jobId, {
    status: 'failed',
    error,
    activity: `${worker.name} ${activitySuffix}`,
    node_runs_json: JSON.stringify(nodeRuns),
    ...acceptancePatch,
  }, { immediate: true });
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
  // Handle acceptance checks: if configured, mark as unknown (skipped due to cancellation)
  let acceptancePatch = {};
  if (current.acceptance_checks_json) {
    try {
      const checks = JSON.parse(current.acceptance_checks_json);
      if (checks.length > 0) {
        const unknownResults = checks.map(c => ({
          check_id: c.id,
          check_type: c.type,
          status: 'unknown',
          expected: c.config,
          actual: { skipped: true, reason: 'canceled' },
          evidence: `Acceptance check skipped: job was canceled (${safeReason})`,
          timestamp: new Date().toISOString(),
          baseline_captured: false,
        }));
        acceptancePatch = {
          acceptance_status: 'unknown',
          acceptance_results_json: JSON.stringify(unknownResults),
        };
        appendJobEvent(jobId, 'job.acceptance_completed', {
          payload: { status: 'unknown', checks: unknownResults.map(r => ({ check_id: r.check_id, type: r.check_type, status: r.status, evidence: r.evidence.slice(0, MAX_EVENT_PAYLOAD_CHARS) })) },
        });
      }
    } catch {}
  }
  let afterRunPatch = {};
  try {
    const existingAfter = parseAfterRunRuns(current);
    if (existingAfter) {
      const now = new Date().toISOString();
      const marked = existingAfter.map((r) => {
        if (r.status === 'running') {
          return { ...r, status: 'failed', finished_at: r.finished_at || now, error: message, error_category: 'canceled', reason: `${r.reason || ''} (canceled)`.trim() };
        }
        if (r.status === 'pending') {
          return { ...r, status: 'skipped', finished_at: r.finished_at || now, reason: `${r.reason || 'not due yet'} (canceled; remaining after-run workers stopped)`.trim() };
        }
        return r;
      });
      afterRunPatch = { after_run_runs_json: JSON.stringify(marked) };
    }
  } catch {}
  updateJob(jobId, {
    status: 'canceled',
    error: message,
    activity: 'Canceled',
    ...(runs ? { node_runs_json: JSON.stringify(runs) } : {}),
    ...acceptancePatch,
    ...afterRunPatch,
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

  // Handle acceptance checks: if configured, mark as unknown (skipped due to interruption)
  let acceptancePatch = {};
  if (current.acceptance_checks_json) {
    try {
      const checks = JSON.parse(current.acceptance_checks_json);
      if (checks.length > 0) {
        const unknownResults = checks.map(c => ({
          check_id: c.id,
          check_type: c.type,
          status: 'unknown',
          expected: c.config,
          actual: { skipped: true, reason: 'interrupted' },
          evidence: `Acceptance check skipped: job was interrupted (${safeReason})`,
          timestamp: new Date().toISOString(),
          baseline_captured: false,
        }));
        acceptancePatch = {
          acceptance_status: 'unknown',
          acceptance_results_json: JSON.stringify(unknownResults),
        };
        appendJobEvent(jobId, 'job.acceptance_completed', {
          payload: { status: 'unknown', checks: unknownResults.map(r => ({ check_id: r.check_id, type: r.check_type, status: r.status, evidence: r.evidence.slice(0, MAX_EVENT_PAYLOAD_CHARS) })) },
        });
      }
    } catch {}
  }

  updateJob(jobId, {
    status: 'interrupted',
    error: message,
    activity: 'Interrupted',
    ...(runs ? { node_runs_json: JSON.stringify(runs) } : {}),
    ...acceptancePatch,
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
      if(runs[idx]) stopJobFromNode(row.job_id,{id:runs[idx].id,name:runs[idx].name},runs,idx,{error:scrubOpaqueTokens(error.message || 'Runtime failed.'),errorCategory:'runtime_failure'});
      else {updateJob(row.job_id,{status:'failed',error:'Runtime failed.',activity:'Runtime failed'},{immediate:true});releaseJobState(row.job_id);}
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
    if (row.before_run_snapshot_json) updateJob(jobId, { status: 'canceled', error: message, activity: 'Canceled before start' }, { immediate: true });
    else broadcastJob(jobSelect.get(jobId), 'job-updated', { immediate: true });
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
    handoff_present: Boolean(node.handoff),
  };
}

function buildJobSummary(row) {
  const nodeRuns = publicJob(row).node_runs;
  const nodes = (Array.isArray(nodeRuns) ? nodeRuns : []).map(summarizeNodeRun);
  let queueMs = null;
  const firstStart = [...nodes, ...executionsFor(row.job_id).filter(e=>e.placement === 'before-run')].map((n) => n.started_at).filter(Boolean).sort()[0];
  if (firstStart && row.created_at) {
    const ms = Date.parse(firstStart) - Date.parse(row.created_at);
    if (Number.isFinite(ms) && ms >= 0) queueMs = ms;
  }
  const failedNode = [...nodes].reverse().find((n) => n.status === 'failed');
  const queueInfo = row.status === 'queued' ? getQueueInfo(row.job_id) : { queue_position: null, wait_reason: null };
  let acceptanceResults = null;
  if (row.acceptance_results_json) {
    try { acceptanceResults = JSON.parse(row.acceptance_results_json); } catch {}
  }
  const afterRunRuns = parseAfterRunRuns(row);
  const afterRunWarnings = afterRunWarningsFor(afterRunRuns || []);
  const afterRunNodes = (afterRunRuns || []).map((r) => ({
    id: r.id,
    name: r.name,
    adapter: r.type,
    model: r.model,
    interval: r.interval,
    status: r.status,
    reason: r.reason || null,
    started_at: r.started_at || null,
    finished_at: r.finished_at || null,
    duration_ms: typeof r.duration_ms === 'number' ? r.duration_ms : null,
    error_category: r.error_category || null,
    handoff_present: false,
  }));
  return {
    ...jobRuntime(row),
    job_id: row.job_id,
    submission_id: row.submission_id,
    project_root: row.project_root || canonicalProjectRoot,
    status: row.status,
    activity: row.activity,
    queue_ms: queueMs,
    queue_position: queueInfo.queue_position,
    wait_reason: queueInfo.wait_reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
    error: row.error,
    error_category: executionsFor(row.job_id).find(e=>e.placement === 'before-run' && e.status === 'failed')?.error_category || failedNode?.error_category || (row.status === 'failed' && ['failed','unknown'].includes(row.acceptance_status) ? `acceptance_${row.acceptance_status}` : null),
    nodes,
    after_run_runs: afterRunRuns,
    after_run_nodes: afterRunNodes,
    after_run_warnings: afterRunWarnings,
    last_event_seq: getLastEventSeq(row.job_id),
    acceptance_status: row.acceptance_status || 'not_configured',
    acceptance_results: acceptanceResults,
    workflow_id: row.workflow_id || null,
    workflow_name: row.workflow_name || null,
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

async function getEffectiveWorkflow(workflowId = null) {
  const collection = readWorkflowsCollection();
  if (!collection || collection.workflows.length === 0) return { ...initialWorkflow };
  const raw = workflowId == null
    ? getDefaultWorkflowRaw(collection)
    : findWorkflowRaw(collection, String(workflowId));
  if (!raw) throw new Error(`Unknown workflow '${workflowId}'.`);
  const wf = raw;
  if (!wf || !Array.isArray(wf.nodes)) return wf;

  const effectiveNodes = [];
  for (const node of wf.nodes) {
    if (!node || !isValidWorkerId(node.id)) {
      throw new Error(`Invalid worker ID '${node?.id}'. Worker IDs must contain only letters, numbers, underscores, and hyphens (1-100 characters).`);
    }
    let manifest = await loadWorkerManifest(wf.id, node.id);
    if (!manifest) {
      const fallbackType = isKnownAdapter(node.type) ? node.type : 'agy';
      manifest = await saveWorkerManifest(wf.id, {
        id: node.id,
        name: node.name || 'Worker',
        type: fallbackType,
        model: node.model || getDefaultModel(fallbackType) || 'gemini-3.8-flash-low',
        effort: normalizeWorkerEffort(fallbackType, node.effort),
        variant: typeof node.variant === 'string' ? node.variant : '',
        instructions: node.instructions || defaultInstructions,
        ending_prompt: node.ending_prompt || '',
        handoff_prompt: node.handoff_prompt || '',
        handoff_enabled: node.handoff_enabled !== false,
        context_sources: Array.isArray(node.context_sources) ? node.context_sources : [],
        skills: Array.isArray(node.skills) ? node.skills : [],
      });
    }
    effectiveNodes.push({
      id: node.id,
      name: manifest.name,
      type: manifest.type,
      model: manifest.model,
      effort: manifest.effort || '',
      variant: manifest.variant || '',
      instructions: manifest.instructions,
      ending_prompt: manifest.ending_prompt || '',
      handoff_prompt: manifest.handoff_prompt || '',
      handoff_enabled: manifest.handoff_enabled !== false,
      context_sources: manifest.context_sources || [],
      skills: Array.isArray(manifest.skills) ? manifest.skills : [],
      position: node.position || { x: 100, y: 100 },
    });
  }

  const rawAfterRun = Array.isArray(wf.after_run) ? wf.after_run : [];
  const effectiveAfterRun = [];
  for (const rawEntry of rawAfterRun) {
    if (!rawEntry || !isValidWorkerId(rawEntry.id)) {
      throw new Error(`Invalid after-run worker ID '${rawEntry?.id}'.`);
    }
    const { interval } = parseAfterRunInterval(rawEntry.interval ?? rawEntry.after_run_interval);
    const fallbackInterval = interval ?? 1;
    let manifest = await loadWorkerManifest(wf.id, rawEntry.id);
    if (!manifest) {
      const fallbackType = isKnownAdapter(rawEntry.type) ? rawEntry.type : 'agy';
      manifest = await saveWorkerManifest(wf.id, {
        id: rawEntry.id,
        name: rawEntry.name || 'After-run worker',
        type: fallbackType,
        model: rawEntry.model || getDefaultModel(fallbackType) || 'gemini-3.8-flash-low',
        effort: normalizeWorkerEffort(fallbackType, rawEntry.effort),
        variant: typeof rawEntry.variant === 'string' ? rawEntry.variant : '',
        instructions: rawEntry.instructions || defaultInstructions,
        ending_prompt: rawEntry.ending_prompt || '',
        handoff_prompt: rawEntry.handoff_prompt || '',
        handoff_enabled: rawEntry.handoff_enabled !== false,
        skills: Array.isArray(rawEntry.skills) ? rawEntry.skills : [],
        after_run_interval: fallbackInterval,
      });
    }
    effectiveAfterRun.push({
      id: rawEntry.id,
      name: manifest.name,
      type: manifest.type,
      model: manifest.model,
      effort: manifest.effort || '',
      variant: manifest.variant || '',
      instructions: manifest.instructions,
      ending_prompt: manifest.ending_prompt || '',
      handoff_prompt: manifest.handoff_prompt || '',
      handoff_enabled: manifest.handoff_enabled !== false,
      context_sources: manifest.context_sources || [],
      skills: Array.isArray(manifest.skills) ? manifest.skills : [],
      interval: interval ?? manifest.after_run_interval ?? fallbackInterval,
      position: rawEntry.position || { x: 100, y: 100 },
    });
  }

  const beforeRun = await effectiveBeforeRun(wf.id, wf.before_run);
  return {
    ...wf,
    before_run: beforeRun,
    nodes: effectiveNodes,
    after_run: effectiveAfterRun,
    missing_models: workersMissingModel({ nodes: effectiveNodes, after_run: effectiveAfterRun, before_run: beforeRun }).map((w) => w.id),
    unknown_models: workersUnknownModel({ nodes: effectiveNodes, after_run: effectiveAfterRun, before_run: beforeRun }).map((w) => w.id),
  };
}

// Starting adapter for workers built from the catalog: the requested one, else
// the first whose executable is installed. Only a starting point; the model
// stays empty either way.
async function catalogAdapter(requested) {
  if (isKnownAdapter(requested)) return requested;
  for (const id of listAdapterIds()) {
    if (await adapterExecutable(getAdapterCommand(id))) return id;
  }
  return listAdapterIds()[0];
}

// Workers saved without a model. Such a workflow is a draft: it can be edited
// and inspected but not submitted.
// A check path that is absolute or climbs out of the target. Both separators
// count: Windows accepts '/' too.
function escapesTarget(p) {
  return path.isAbsolute(p) || path.win32.isAbsolute(p) || /(^|[\\/])\.\.([\\/]|$)/.test(p);
}

function workersMissingModel(workflow) {
  return [...(workflow?.nodes || []), ...(workflow?.after_run || []), ...(workflow?.before_run ? [workflow.before_run] : [])].filter((w) => !String(w?.model || '').trim());
}
// Workers whose model is not in their CLI's last successful model listing:
// usually a typo, which only shows as a provider error at run time. A warning,
// never a block: the CLIs accept custom models and the cache can be
// stale. Uses the cache only, so it never starts a CLI.
function workersUnknownModel(workflow) {
  return [...(workflow?.nodes || []), ...(workflow?.after_run || []), ...(workflow?.before_run ? [workflow.before_run] : [])].filter((w) => {
    const model = String(w?.model || '').trim();
    const listed = modelsCache[w?.type];
    if (!model || !Array.isArray(listed) || !listed.length || modelsCache.errors?.[w.type]) return false;
    return !listed.some((item) => item.id === model);
  });
}
function missingModelError(workflow) {
  const missing = workersMissingModel(workflow);
  if (!missing.length) return null;
  return `Workflow '${workflow.name}' cannot run yet: choose a model for ${missing.map((w) => `'${w.name}' (${w.id})`).join(', ')}.`;
}

async function listEffectiveWorkflows() {
  const collection = readWorkflowsCollection();
  if (!collection) return { workflows: [], defaultId: null };
  const workflows = [];
  for (const raw of collection.workflows) {
    workflows.push(await getEffectiveWorkflow(raw.id));
  }
  return { workflows, defaultId: collection.defaultId };
}

function clampPosition(node, fallback) {
  return {
    x: Number.isFinite(node?.position?.x) ? Math.max(-10_000, Math.min(10_000, node.position.x)) : fallback.x,
    y: Number.isFinite(node?.position?.y) ? Math.max(-10_000, Math.min(10_000, node.position.y)) : fallback.y,
  };
}

// Rebuild the embedded settings copy of a workflow's nodes from the current
// scoped manifests without writing anything: used when an update carries no
// node payload (e.g. a rename) so direct manifest edits are never clobbered
// by a stale embedded copy. Nodes whose manifest is missing keep their
// embedded entry so nothing is lost.
async function refreshEmbeddedNodesFromManifests(workflowId, existingNodes) {
  const refreshed = [];
  for (const node of (existingNodes || [])) {
    if (!node || !isValidWorkerId(node.id)) {
      refreshed.push(node);
      continue;
    }
    const manifest = await loadWorkerManifest(workflowId, node.id);
    if (!manifest) {
      refreshed.push(node);
      continue;
    }
    refreshed.push({
      id: node.id,
      name: manifest.name,
      type: manifest.type,
      model: manifest.model,
      effort: manifest.effort || '',
      variant: manifest.variant || '',
      instructions: manifest.instructions,
      ending_prompt: manifest.ending_prompt || '',
      handoff_prompt: manifest.handoff_prompt || '',
      handoff_enabled: manifest.handoff_enabled !== false,
      context_sources: manifest.context_sources || [],
      skills: Array.isArray(manifest.skills) ? manifest.skills : [],
      position: node.position || { x: 100, y: 100 },
    });
  }
  return refreshed;
}

async function refreshEmbeddedAfterRunFromManifests(workflowId, existingAfterRun) {
  const refreshed = [];
  for (const node of (existingAfterRun || [])) {
    if (!node || !isValidWorkerId(node.id)) {
      refreshed.push(node);
      continue;
    }
    const manifest = await loadWorkerManifest(workflowId, node.id);
    if (!manifest) {
      refreshed.push(node);
      continue;
    }
    const { interval } = parseAfterRunInterval(node.interval ?? node.after_run_interval ?? manifest.after_run_interval ?? 1);
    refreshed.push({
      id: node.id,
      name: manifest.name,
      type: manifest.type,
      model: manifest.model,
      effort: manifest.effort || '',
      variant: manifest.variant || '',
      instructions: manifest.instructions,
      ending_prompt: manifest.ending_prompt || '',
      handoff_prompt: manifest.handoff_prompt || '',
      handoff_enabled: manifest.handoff_enabled !== false,
      context_sources: manifest.context_sources || [],
      skills: Array.isArray(manifest.skills) ? manifest.skills : [],
      interval: interval ?? 1,
      position: node.position || { x: 100, y: 100 },
    });
  }
  return refreshed;
}

async function saveWorkflowNodesToManifests(workflowId, nodes) {
  const savedNodes = [];
  for (let idx = 0; idx < nodes.length; idx++) {
    const n = nodes[idx];
    const workerId = String(n.id).slice(0, 100);
    const manifest = await saveWorkerManifest(workflowId, {
      id: workerId,
      name: String(n.name || `Worker ${idx + 1}`).slice(0, 100),
      type: n.type,
      model: String(n.model || ''),
      effort: normalizeWorkerEffort(n.type, n.effort),
      variant: typeof n.variant === 'string' ? n.variant : '',
      instructions: String(n.instructions).slice(0, 20_000),
      ending_prompt: typeof n.ending_prompt === 'string' ? n.ending_prompt.slice(0, 20_000) : '',
      handoff_prompt: typeof n.handoff_prompt === 'string' ? n.handoff_prompt.slice(0, 20_000) : '',
      handoff_enabled: n.handoff_enabled !== false,
      context_sources: Array.isArray(n.context_sources) ? n.context_sources : [],
      skills: Array.isArray(n.skills) ? n.skills.map((s) => String(s).slice(0, 100)) : [],
    });
    savedNodes.push({
      id: workerId,
      name: manifest.name,
      type: manifest.type,
      model: manifest.model,
      effort: manifest.effort || '',
      variant: manifest.variant || '',
      instructions: manifest.instructions,
      ending_prompt: manifest.ending_prompt || '',
      handoff_prompt: manifest.handoff_prompt || '',
      handoff_enabled: manifest.handoff_enabled !== false,
      context_sources: manifest.context_sources || [],
      skills: manifest.skills,
      position: clampPosition(n, { x: 180 + idx * 280, y: 140 }),
    });
  }
  return savedNodes;
}

async function saveAfterRunToManifests(workflowId, afterRun) {
  const saved = [];
  for (let idx = 0; idx < (afterRun || []).length; idx++) {
    const n = afterRun[idx];
    const workerId = String(n.id).slice(0, 100);
    const { interval } = parseAfterRunInterval(n.interval ?? n.after_run_interval ?? 1);
    const manifest = await saveWorkerManifest(workflowId, {
      id: workerId,
      name: String(n.name || `After-run ${idx + 1}`).slice(0, 100),
      type: n.type,
      model: String(n.model || ''),
      effort: normalizeWorkerEffort(n.type, n.effort),
      variant: typeof n.variant === 'string' ? n.variant : '',
      instructions: String(n.instructions).slice(0, 20_000),
      ending_prompt: typeof n.ending_prompt === 'string' ? n.ending_prompt.slice(0, 20_000) : '',
      handoff_prompt: typeof n.handoff_prompt === 'string' ? n.handoff_prompt.slice(0, 20_000) : '',
      handoff_enabled: n.handoff_enabled !== false,
      context_sources: Array.isArray(n.context_sources) ? n.context_sources : [],
      skills: Array.isArray(n.skills) ? n.skills.map((s) => String(s).slice(0, 100)) : [],
      after_run_interval: interval ?? 1,
    });
    saved.push({
      id: workerId,
      name: manifest.name,
      type: manifest.type,
      model: manifest.model,
      effort: manifest.effort || '',
      variant: manifest.variant || '',
      instructions: manifest.instructions,
      ending_prompt: manifest.ending_prompt || '',
      handoff_prompt: manifest.handoff_prompt || '',
      handoff_enabled: manifest.handoff_enabled !== false,
      context_sources: manifest.context_sources || [],
      skills: manifest.skills,
      interval: interval ?? 1,
      position: clampPosition(n, { x: 180 + idx * 280, y: 420 }),
    });
  }
  return saved;
}

// Migrate saved workers to configuration folders on startup
await getEffectiveWorkflow();
// Backfill frozen workflow identity for jobs accepted before slice 06.
try {
  const collection = readWorkflowsCollection();
  const fallback = collection ? getDefaultWorkflowRaw(collection) : null;
  const fallbackId = fallback?.id || initialWorkflow.id;
  const fallbackName = fallback?.name || initialWorkflow.name;
  db.prepare('UPDATE jobs SET workflow_id = ? WHERE workflow_id IS NULL').run(fallbackId);
  db.prepare('UPDATE jobs SET workflow_name = ? WHERE workflow_name IS NULL').run(fallbackName);
} catch {}

const jobSelect = db.prepare('SELECT * FROM jobs WHERE job_id = ?');
const jobBySubmission = db.prepare('SELECT * FROM jobs WHERE submission_id = ?');
// Lists carry only what a run list shows; the snapshots, node runs and results
// are loaded per job (`GET /v1/jobs/<id>`).
const JOB_LIST_MAX = 200;
const jobsList = db.prepare(`SELECT job_id, submission_id, project_root, status, activity, error, created_at, updated_at,
  workflow_id, workflow_name, acceptance_status, from_job_id, substr(work_order, 1, 500) AS work_order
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

function validateLinearChain(workflow, options = {}) {
 if (workflow?.mode !== undefined && !WORKFLOW_MODES.includes(workflow.mode)) return {valid:false,error:`Workflow mode must be one of: ${WORKFLOW_MODES.join(', ')}.`};
 if (!workflow || !Array.isArray(workflow.edges)) return validateForwardChain(workflow, options);
 const loops=workflow.edges.filter(e => e?.kind === 'loop');
 if ((workflow.mode === 'room' || isLedMode(workflow.mode)) && loops.length) return {valid:false,error:'A team-room or Queen-led workflow has no repair loop: teammates ask each other for fixes directly. Remove the loop connection or use chain mode.'};
 if (loops.length > 1) return {valid:false,error:'Only one repair loop is allowed.'};
 if (workflow.edges.some(e => e?.kind !== undefined && e.kind !== 'loop')) return {valid:false,error:'Unknown connection kind.'};
 const result=validateForwardChain({...workflow,edges:workflow.edges.filter(e => e?.kind !== 'loop')}, options);
 if (!result.valid) return result;
 const ids=result.chain.map(w=>w.id);
 for (let i=0;i<result.chain.length;i++) {
  const sources=result.chain[i].context_sources;
  if(Array.isArray(sources) && sources.some(id=>result.chain.find(w=>w.id === id)?.handoff_enabled === false)) return {valid:false,error:`Worker '${result.chain[i].name}' selected context source has handoff disabled.`};
  if (sources !== undefined && (!Array.isArray(sources) || new Set(sources).size !== sources.length || sources.some(id => typeof id !== 'string' || ids.indexOf(id) < 0 || ids.indexOf(id) >= i))) return {valid:false,error:`Worker '${result.chain[i].name}' context sources must be distinct earlier workers in chain order.`};
 }
 if (!loops.length) return {...result,loop:null};
 const edge=loops[0], targetIndex=ids.indexOf(edge.target), sourceIndex=ids.indexOf(edge.source);
 if (targetIndex < 0 || sourceIndex <= targetIndex) return {valid:false,error:'Repair loop must point backward to an earlier worker in chain order.'};
 if (typeof edge.criteria !== 'string' || !edge.criteria.trim() || edge.criteria.length > 20000) return {valid:false,error:'Loop acceptance criteria must be nonempty text (max 20,000 characters).'};
 const maxPasses=edge.max_passes === undefined ? 3 : edge.max_passes;
 if (!Number.isSafeInteger(maxPasses) || maxPasses < 1) return {valid:false,error:'Loop max_passes must be a positive safe integer.'};
 const checks=validateAcceptanceChecks(edge.acceptance_checks);
 if (checks.error) return {valid:false,error:checks.error};
 for (const worker of result.chain.slice(targetIndex,sourceIndex+1)) if (!getAdapter(worker.type)?.metadata?.().supportsResume) return {valid:false,error:`Worker '${worker.name}' adapter cannot resume repair sessions.`};
 return {...result,loop:{...edge,id:edge.id || `${edge.source}-${edge.target}`,max_passes:maxPasses,acceptance_checks:checks.checks,target_index:targetIndex,source_index:sourceIndex}};
}
function savedEdge(edge) {
 const base={id:String(edge.id || `${edge.source}-${edge.target}`).slice(0,100),source:String(edge.source),target:String(edge.target)};
 return edge.kind === 'loop' ? {...base,kind:'loop',criteria:edge.criteria,max_passes:edge.max_passes ?? 3,acceptance_checks:validateAcceptanceChecks(edge.acceptance_checks).checks} : base;
}
function workflowVersionError(body, existing, candidate) {
 const required=[...(Array.isArray(existing.edges) ? existing.edges : []),...(Array.isArray(candidate.edges) ? candidate.edges : [])].some(e=>e.kind === 'loop');
 if (required && body.expected_version === undefined) return 'Loop workflow updates require expected_version.';
 if (body.expected_version !== undefined && body.expected_version !== existing.version) return 'Workflow version changed; reload before saving.';
 return null;
}
function validateForwardChain(workflow, options = {}) {
  if (!workflow || typeof workflow !== 'object') {
    return { valid: false, error: 'Workflow must be an object.' };
  }
  if (typeof workflow.name !== 'string' || !workflow.name.trim()) {
    return { valid: false, error: 'Workflow name is required.' };
  }
  if (!Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges)) {
    return { valid: false, error: 'Workflow must contain nodes and edges arrays.' };
  }
  const nodes = workflow.nodes;
  const edges = workflow.edges;

  if (nodes.length === 0) {
    if (edges.length > 0) return { valid: false, error: 'Cannot have connections with no workers.' };
    return { valid: true, chain: [] };
  }

  const nodeMap = new Map();
  for (const node of nodes) {
    if (!node || typeof node.id !== 'string' || !isValidWorkerId(node.id)) {
      return { valid: false, error: `Worker ID '${node?.id}' is invalid. Worker IDs must contain only letters, numbers, underscores, and hyphens (1-100 characters).` };
    }
    if (nodeMap.has(node.id)) {
      return { valid: false, error: `Duplicate worker ID: ${node.id}` };
    }
    if (typeof node.name !== 'string' || !node.name.trim()) {
      return { valid: false, error: 'Worker name must be non-empty text.' };
    }
    const adapterError = validateWorkerConfig(node, options);
    if (adapterError) {
      return { valid: false, error: adapterError };
    }
    if (typeof node.instructions !== 'string' || !node.instructions.trim()) {
      return { valid: false, error: `Worker '${node.name}' must have instructions.` };
    }
    if (node.instructions.length > 20_000) {
      return { valid: false, error: `Worker '${node.name}' instructions exceed 20,000 characters.` };
    }
    if (node.skills !== undefined && !Array.isArray(node.skills)) {
      return { valid: false, error: `Worker '${node.name}' has invalid skills configuration.` };
    }
    if (Array.isArray(node.skills)) {
      for (const s of node.skills) {
        if (typeof s !== 'string' || !isValidWorkerId(s)) {
          return { valid: false, error: `Worker '${node.name}' contains an invalid skill ID '${s}'. Skill IDs must contain only letters, numbers, underscores, and hyphens.` };
        }
      }
    }
    if (node.handoff_prompt !== undefined && typeof node.handoff_prompt !== 'string') {
      return { valid: false, error: `Worker '${node.name}' has an invalid handoff prompt.` };
    }
    if (typeof node.handoff_prompt === 'string' && node.handoff_prompt.length > 20_000) {
      return { valid: false, error: `Worker '${node.name}' handoff prompt exceeds 20,000 characters.` };
    }
    if (node.handoff_enabled !== undefined && typeof node.handoff_enabled !== 'boolean') {
      return { valid: false, error: `Worker '${node.name}' has an invalid handoff toggle.` };
    }
    nodeMap.set(node.id, node);
  }

  if (nodes.length === 1) {
    if (edges.length > 0) {
      return { valid: false, error: 'A single worker cannot have connections.' };
    }
    return { valid: true, chain: [nodes[0]] };
  }

  const inDegree = new Map();
  const outDegree = new Map();
  const adjacency = new Map();

  for (const node of nodes) {
    inDegree.set(node.id, 0);
    outDegree.set(node.id, 0);
  }

  for (const edge of edges) {
    if (!edge || !edge.source || !edge.target) {
      return { valid: false, error: 'Invalid connection.' };
    }
    if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) {
      return { valid: false, error: 'Connection references a non-existent worker.' };
    }
    if (edge.source === edge.target) {
      return { valid: false, error: `Worker '${nodeMap.get(edge.source).name}' cannot connect to itself (cycles are not allowed).` };
    }
    if (outDegree.get(edge.source) >= 1) {
      return { valid: false, error: `Worker '${nodeMap.get(edge.source).name}' has multiple outputs (branching is not allowed).` };
    }
    if (inDegree.get(edge.target) >= 1) {
      return { valid: false, error: `Worker '${nodeMap.get(edge.target).name}' has multiple inputs (joining is not allowed).` };
    }
    outDegree.set(edge.source, outDegree.get(edge.source) + 1);
    inDegree.set(edge.target, inDegree.get(edge.target) + 1);
    adjacency.set(edge.source, edge.target);
  }

  const startNodes = nodes.filter((n) => inDegree.get(n.id) === 0);
  if (startNodes.length === 0) {
    return { valid: false, error: 'Workflow contains a cycle and has no starting worker.' };
  }
  if (startNodes.length > 1) {
    return { valid: false, error: 'Workflow contains disconnected workers. All workers must be connected in a single linear sequence.' };
  }

  const chain = [];
  const visited = new Set();
  let current = startNodes[0];

  while (current) {
    if (visited.has(current.id)) {
      return { valid: false, error: 'Workflow contains a cycle.' };
    }
    visited.add(current.id);
    chain.push(current);
    const nextId = adjacency.get(current.id);
    current = nextId ? nodeMap.get(nextId) : null;
  }

  if (chain.length !== nodes.length) {
    return { valid: false, error: 'Workflow contains disconnected workers or separate chains.' };
  }

  return { valid: true, chain };
}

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

function validateAcceptanceChecks(checks) {
  if (checks === undefined || checks === null) {
    return { checks: [], error: null };
  }
  if (!Array.isArray(checks)) {
    return { checks: null, error: 'acceptance_checks must be an array of check objects.' };
  }
  if (checks.length > MAX_CHECKS) {
    return { checks: null, error: `Too many acceptance checks (max ${MAX_CHECKS}).` };
  }
  const seenIds = new Set();
  const validated = [];
  for (const check of checks) {
    if (!check || typeof check !== 'object') {
      return { checks: null, error: 'Each acceptance check must be an object.' };
    }
    const id = check.id;
    if (!id || typeof id !== 'string' || id.length === 0 || id.length > MAX_CHECK_ID_LENGTH || !/^[a-zA-Z0-9_-]+$/.test(id)) {
      return { checks: null, error: `Invalid check ID '${id}'. Must be 1-100 alphanumeric, underscore, or hyphen characters.` };
    }
    if (seenIds.has(id)) {
      return { checks: null, error: `Duplicate check ID: ${id}` };
    }
    seenIds.add(id);

    const type = check.type;
    if (!type || !ACCEPTANCE_CHECK_TYPES.has(type)) {
      return { checks: null, error: `Invalid check type '${type}'. Must be one of: ${[...ACCEPTANCE_CHECK_TYPES].join(', ')}.` };
    }

    const config = check.config || {};
    if (typeof config !== 'object' || Array.isArray(config)) {
      return { checks: null, error: `Check '${id}' config must be an object.` };
    }
    const configStr = JSON.stringify(config);
    if (configStr.length > MAX_CONFIG_CHARS) {
      return { checks: null, error: `Check '${id}' config exceeds ${MAX_CONFIG_CHARS} characters.` };
    }

    // Type-specific validation
    if (type === 'required_text' || type === 'forbidden_text') {
      if (typeof config.text !== 'string' || config.text.length === 0) {
        return { checks: null, error: `Check '${id}' requires non-empty 'text' string.` };
      }
      if (config.text.length > 10_000) {
        return { checks: null, error: `Check '${id}' text exceeds 10,000 characters.` };
      }
      if (typeof config.case_sensitive !== 'undefined' && typeof config.case_sensitive !== 'boolean') {
        return { checks: null, error: `Check '${id}' case_sensitive must be boolean.` };
      }
    } else if (type === 'expected_files' || type === 'forbidden_files') {
      if (!Array.isArray(config.paths) || config.paths.length === 0) {
        return { checks: null, error: `Check '${id}' requires non-empty 'paths' array.` };
      }
      for (const p of config.paths) {
        if (typeof p !== 'string' || p.length === 0 || p.length > 500) {
          return { checks: null, error: `Check '${id}' paths must be non-empty strings (max 500 chars).` };
        }
        if (escapesTarget(p)) {
          return { checks: null, error: `Check '${id}' paths must be relative and not traverse outside target.` };
        }
      }
      if (config.paths.length > 200) {
        return { checks: null, error: `Check '${id}' paths array exceeds 200 entries.` };
      }
    } else if (type === 'allowed_changed_paths') {
      if (!Array.isArray(config.paths)) {
        return { checks: null, error: `Check '${id}' requires 'paths' array (may be empty).` };
      }
      for (const p of config.paths) {
        if (typeof p !== 'string' || p.length === 0 || p.length > 500) {
          return { checks: null, error: `Check '${id}' paths must be non-empty strings (max 500 chars).` };
        }
        if (escapesTarget(p)) {
          return { checks: null, error: `Check '${id}' paths must be relative and not traverse outside target.` };
        }
      }
      if (config.paths.length > 200) {
        return { checks: null, error: `Check '${id}' paths array exceeds 200 entries.` };
      }
    } else if (type === 'git_diff_clean') {
      if (typeof config.allow_untracked !== 'undefined' && typeof config.allow_untracked !== 'boolean') {
        return { checks: null, error: `Check '${id}' allow_untracked must be boolean.` };
      }
    } else if (type === 'verification_command') {
      if (!Array.isArray(config.argv) || config.argv.length === 0) {
        return { checks: null, error: `Check '${id}' requires non-empty 'argv' array (command + args, no shell).` };
      }
      if (config.argv.length > MAX_VERIFICATION_COMMAND_ARGS) {
        return { checks: null, error: `Check '${id}' argv exceeds ${MAX_VERIFICATION_COMMAND_ARGS} arguments.` };
      }
      for (const arg of config.argv) {
        if (typeof arg !== 'string' || arg.length === 0 || arg.length > MAX_VERIFICATION_COMMAND_ARG_LENGTH) {
          return { checks: null, error: `Check '${id}' argv entries must be non-empty strings (max ${MAX_VERIFICATION_COMMAND_ARG_LENGTH} chars).` };
        }
      }
      if (typeof config.cwd !== 'undefined') {
        if (typeof config.cwd !== 'string' || config.cwd.length === 0 || config.cwd.length > 500) {
          return { checks: null, error: `Check '${id}' cwd must be a relative path (max 500 chars).` };
        }
        if (escapesTarget(config.cwd)) {
          return { checks: null, error: `Check '${id}' cwd must be relative and not traverse outside target.` };
        }
      }
      const timeoutMs = Number(config.timeout_ms || 60_000);
      if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_VERIFICATION_TIMEOUT_MS) {
        return { checks: null, error: `Check '${id}' timeout_ms must be 1000-${MAX_VERIFICATION_TIMEOUT_MS}.` };
      }
      config.timeout_ms = timeoutMs;
    }

    validated.push({ id, type, config });
  }
  return { checks: validated, error: null };
}

// Capture baseline for checks that need it (git diff, file listings)
// Secret-safe: stores counts and hashes, not raw diff text or file contents
async function captureBaseline(jobId, projectRoot, checks, baselineDir) {
  const results = {};

  for (const check of checks) {
    if (check.type === 'git_diff_clean' || check.type === 'allowed_changed_paths') {
      try {
        // Use -uall to show individual untracked files, not directories
        const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain', '-uall'], { cwd: projectRoot, timeout: 10_000, maxBuffer: MAX_BASELINE_BYTES });
        const { stdout: diffOut } = await execFileAsync('git', ['diff', '--no-color'], { cwd: projectRoot, timeout: 10_000, maxBuffer: MAX_BASELINE_BYTES });
        const { stdout: diffCachedOut } = await execFileAsync('git', ['diff', '--cached', '--no-color'], { cwd: projectRoot, timeout: 10_000, maxBuffer: MAX_BASELINE_BYTES });

        // Parse status into categories
        // Git status format: "XY path" where X=index status, Y=worktree status
        const statusLines = statusOut.split('\n').filter(l => l.length > 0);
        const staged = statusLines.filter(l => l[0] !== ' ' && l[0] !== '?').map(l => l.slice(3));
        const unstaged = statusLines.filter(l => l[1] !== ' ' && l[1] !== '?').map(l => l.slice(3));
        const untracked = statusLines.filter(l => l.startsWith('??')).map(l => l.slice(3));

        // Check if baseline was truncated
        const truncated = staged.length > 100 || unstaged.length > 100 || untracked.length > 100;
        const dirtyTruncated = (staged.length + unstaged.length) > 50;
        const untrackedTruncated = untracked.length > 50;

        // Store hashes of diffs, not raw content (secret-safe)
        const diffHash = createHash('sha256').update(diffOut).digest('hex').slice(0, 16);
        const diffCachedHash = createHash('sha256').update(diffCachedOut).digest('hex').slice(0, 16);

        // Compute content hashes for dirty files (to detect content changes)
        // Bounded: only hash regular files up to 100KB, max 50 files
        // Symlinks and non-regular files are treated as unhashable
        const MAX_HASH_FILE_SIZE = 100_000;
        const dirtyFileHashes = {};
        const allDirtyFiles = [...new Set([...staged, ...unstaged])];
        for (const filePath of allDirtyFiles.slice(0, 50)) { // bounded
          try {
            const stat = await lstat(path.join(projectRoot, filePath));
            if (stat.isSymbolicLink() || !stat.isFile()) {
              dirtyFileHashes[filePath] = null;
              continue;
            }
            if (stat.size > MAX_HASH_FILE_SIZE) {
              dirtyFileHashes[filePath] = 'oversized';
              continue;
            }
            const content = await readFile(path.join(projectRoot, filePath));
            dirtyFileHashes[filePath] = createHash('sha256').update(content).digest('hex').slice(0, 16);
          } catch {
            dirtyFileHashes[filePath] = null;
          }
        }

        // Compute content hashes for untracked files (to detect content changes)
        // Bounded: only hash regular files up to 100KB, max 50 files
        // Symlinks and non-regular files are treated as unhashable
        const untrackedFileHashes = {};
        for (const filePath of untracked.slice(0, 50)) { // bounded
          try {
            const stat = await lstat(path.join(projectRoot, filePath));
            if (stat.isSymbolicLink() || !stat.isFile()) {
              untrackedFileHashes[filePath] = null;
              continue;
            }
            if (stat.size > MAX_HASH_FILE_SIZE) {
              untrackedFileHashes[filePath] = 'oversized';
              continue;
            }
            const content = await readFile(path.join(projectRoot, filePath));
            untrackedFileHashes[filePath] = createHash('sha256').update(content).digest('hex').slice(0, 16);
          } catch {
            untrackedFileHashes[filePath] = null;
          }
        }

        results[check.id] = {
          captured: true,
          git_available: true,
          truncated,
          dirty_truncated: dirtyTruncated,
          untracked_truncated: untrackedTruncated,
          status_count: statusLines.length,
          staged_count: staged.length,
          unstaged_count: unstaged.length,
          untracked_count: untracked.length,
          staged_files: staged.slice(0, 100), // bounded
          unstaged_files: unstaged.slice(0, 100), // bounded
          untracked_files: untracked.slice(0, 100), // bounded
          diff_hash: diffHash,
          diff_cached_hash: diffCachedHash,
          diff_bytes: diffOut.length,
          diff_cached_bytes: diffCachedOut.length,
          dirty_file_hashes: dirtyFileHashes,
          untracked_file_hashes: untrackedFileHashes,
        };
      } catch (err) {
        results[check.id] = {
          captured: false,
          git_available: false,
          reason: err.message?.slice(0, 200) || 'Git baseline capture failed',
        };
      }
    } else if (check.type === 'expected_files' || check.type === 'forbidden_files') {
      const fileResults = {};
      for (const relPath of check.config.paths) {
        const fullPath = path.join(projectRoot, relPath);
        try {
          const stat = await lstat(fullPath);
          // Store file hash for secret-safe comparison
          let contentHash = null;
          if (stat.isFile() && stat.size < 100_000) {
            try {
              const content = await readFile(fullPath);
              contentHash = createHash('sha256').update(content).digest('hex').slice(0, 16);
            } catch {}
          }
          fileResults[relPath] = {
            exists: true,
            is_file: stat.isFile(),
            is_dir: stat.isDirectory(),
            size: stat.size,
            mtime_ms: stat.mtimeMs,
            content_hash: contentHash,
          };
        } catch {
          fileResults[relPath] = { exists: false };
        }
      }
      results[check.id] = { captured: true, files: fileResults };
    }
  }

  // Write baseline results
  for (const [checkId, data] of Object.entries(results)) {
    await writeFile(path.join(baselineDir, `${checkId}.json`), JSON.stringify(data, null, 2), { mode: 0o600 });
  }
  return results;
}

// Load baselines from job snapshot
async function loadBaselines(jobId, checks, baselineDir = path.join(dataDir, 'jobs', jobId, 'snapshot', 'baselines')) {
  const results = {};
  for (const check of checks) {
    try {
      const content = await readFile(path.join(baselineDir, `${check.id}.json`), 'utf8');
      results[check.id] = JSON.parse(content);
    } catch {
      results[check.id] = { captured: false, reason: 'Baseline not found in snapshot' };
    }
  }
  return results;
}

// Run a single acceptance check
async function runAcceptanceCheck(jobId, projectRoot, check, nodeRuns, baselineData) {
  const startTime = Date.now();
  const timestamp = new Date().toISOString();

  try {
    if (check.type === 'required_text') {
      const text = check.config.text;
      const caseSensitive = check.config.case_sensitive !== false;
      const searchText = caseSensitive ? text : text.toLowerCase();

      // Search in final result and all handoffs
      let haystack = '';
      for (const node of nodeRuns) {
        if (node.result) haystack += node.result + '\n';
        if (node.handoff) haystack += node.handoff + '\n';
      }
      const searchHaystack = caseSensitive ? haystack : haystack.toLowerCase();
      const found = searchHaystack.includes(searchText);

      return {
        check_id: check.id,
        check_type: check.type,
        status: found ? 'passed' : 'failed',
        expected: { text, case_sensitive: caseSensitive },
        actual: { found, haystack_length: haystack.length },
        evidence: found
          ? `Required text found in worker output/handoffs`
          : `Required text "${text.slice(0, 100)}${text.length > 100 ? '...' : ''}" not found in any worker result or handoff`,
        timestamp,
        baseline_captured: false,
      };
    }

    if (check.type === 'forbidden_text') {
      const text = check.config.text;
      const caseSensitive = check.config.case_sensitive !== false;
      const searchText = caseSensitive ? text : text.toLowerCase();

      let haystack = '';
      for (const node of nodeRuns) {
        if (node.result) haystack += node.result + '\n';
        if (node.handoff) haystack += node.handoff + '\n';
      }
      const searchHaystack = caseSensitive ? haystack : haystack.toLowerCase();
      const found = searchHaystack.includes(searchText);

      return {
        check_id: check.id,
        check_type: check.type,
        status: found ? 'failed' : 'passed',
        expected: { text, case_sensitive: caseSensitive, should_not_appear: true },
        actual: { found, haystack_length: haystack.length },
        evidence: found
          ? `Forbidden text "${text.slice(0, 100)}${text.length > 100 ? '...' : ''}" found in worker output/handoffs`
          : `Forbidden text not found in any worker result or handoff`,
        timestamp,
        baseline_captured: false,
      };
    }

    if (check.type === 'expected_files') {
      const results = {};
      let allFound = true;
      for (const relPath of check.config.paths) {
        const fullPath = path.join(projectRoot, relPath);
        try {
          const stat = await lstat(fullPath);
          results[relPath] = { exists: true, is_file: stat.isFile(), is_dir: stat.isDirectory() };
        } catch {
          results[relPath] = { exists: false };
          allFound = false;
        }
      }
      return {
        check_id: check.id,
        check_type: check.type,
        status: allFound ? 'passed' : 'failed',
        expected: { paths: check.config.paths },
        actual: results,
        evidence: allFound
          ? `All expected files exist`
          : `Missing expected files: ${Object.entries(results).filter(([, v]) => !v.exists).map(([k]) => k).join(', ')}`,
        timestamp,
        baseline_captured: baselineData[check.id]?.captured === true,
      };
    }

    if (check.type === 'forbidden_files') {
      const results = {};
      let anyFound = false;
      for (const relPath of check.config.paths) {
        const fullPath = path.join(projectRoot, relPath);
        try {
          const stat = await lstat(fullPath);
          results[relPath] = { exists: true, is_file: stat.isFile(), is_dir: stat.isDirectory() };
          anyFound = true;
        } catch {
          results[relPath] = { exists: false };
        }
      }
      return {
        check_id: check.id,
        check_type: check.type,
        status: anyFound ? 'failed' : 'passed',
        expected: { paths: check.config.paths, should_not_exist: true },
        actual: results,
        evidence: anyFound
          ? `Forbidden files found: ${Object.entries(results).filter(([, v]) => v.exists).map(([k]) => k).join(', ')}`
          : `No forbidden files found`,
        timestamp,
        baseline_captured: baselineData[check.id]?.captured === true,
      };
    }

    if (check.type === 'allowed_changed_paths') {
      const baseline = baselineData[check.id];

      if (!baseline?.captured) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { allowed_paths: check.config.paths, baseline_required: true },
          actual: { baseline_available: false },
          evidence: `No submission-time baseline captured; cannot verify allowed changed paths. ${baseline?.reason || ''}`,
          timestamp,
          baseline_captured: false,
        };
      }

      if (!baseline.git_available) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { allowed_paths: check.config.paths, baseline_required: true },
          actual: { git_available: false, baseline_available: true },
          evidence: 'Git not available at submission time; cannot verify allowed changed paths',
          timestamp,
          baseline_captured: true,
        };
      }

      if (baseline.truncated) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { allowed_paths: check.config.paths, baseline_required: true },
          actual: { baseline_truncated: true, baseline_status_count: baseline.status_count },
          evidence: `Baseline path list truncated (${baseline.status_count} files); cannot authoritatively verify allowed changed paths`,
          timestamp,
          baseline_captured: true,
        };
      }

      if (baseline.dirty_truncated) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { allowed_paths: check.config.paths, baseline_required: true },
          actual: { dirty_truncated: true, baseline_dirty_count: baseline.staged_count + baseline.unstaged_count },
          evidence: `Too many dirty files (${baseline.staged_count + baseline.unstaged_count}) to hash; cannot authoritatively verify content unchanged`,
          timestamp,
          baseline_captured: true,
        };
      }

      if (baseline.untracked_truncated) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { allowed_paths: check.config.paths, baseline_required: true },
          actual: { untracked_truncated: true, baseline_untracked_count: baseline.untracked_count },
          evidence: `Too many untracked files (${baseline.untracked_count}) to hash; cannot authoritatively verify content unchanged`,
          timestamp,
          baseline_captured: true,
        };
      }

      // Get current git state
      let currentStatus = '', currentDiff = '', currentDiffCached = '';
      let gitAvailable = true;
      try {
        const r1 = await execFileAsync('git', ['status', '--porcelain', '-uall'], { cwd: projectRoot, timeout: 10_000, maxBuffer: MAX_BASELINE_BYTES });
        currentStatus = r1.stdout;
        const r2 = await execFileAsync('git', ['diff', '--no-color'], { cwd: projectRoot, timeout: 10_000, maxBuffer: MAX_BASELINE_BYTES });
        currentDiff = r2.stdout;
        const r3 = await execFileAsync('git', ['diff', '--cached', '--no-color'], { cwd: projectRoot, timeout: 10_000, maxBuffer: MAX_BASELINE_BYTES });
        currentDiffCached = r3.stdout;
      } catch {
        gitAvailable = false;
      }

      if (!gitAvailable) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { allowed_paths: check.config.paths, baseline_required: true },
          actual: { git_available: false, baseline_available: true },
          evidence: 'Git not available at verification time; baseline was captured at submission',
          timestamp,
          baseline_captured: true,
        };
      }

      // Parse current state
      const currentStatusLines = currentStatus.split('\n').filter(l => l.length > 0);
      const currentStaged = currentStatusLines.filter(l => l[0] !== ' ' && l[0] !== '?').map(l => l.slice(3));
      const currentUnstaged = currentStatusLines.filter(l => l[1] !== ' ' && l[1] !== '?').map(l => l.slice(3));
      const currentUntracked = currentStatusLines.filter(l => l.startsWith('??')).map(l => l.slice(3));

      // Compare with baseline: find new changes since submission
      const baselineStaged = new Set(baseline.staged_files || []);
      const baselineUnstaged = new Set(baseline.unstaged_files || []);
      const baselineUntracked = new Set(baseline.untracked_files || []);

      const newStaged = currentStaged.filter(f => !baselineStaged.has(f));
      const newUnstaged = currentUnstaged.filter(f => !baselineUnstaged.has(f));
      const newUntracked = currentUntracked.filter(f => !baselineUntracked.has(f));

      // For files that were already dirty at baseline, check if content changed
      const baselineHashes = baseline.dirty_file_hashes || {};
      const contentChangedFiles = [];
      const oversizedFiles = [];
      const unhashableFiles = [];
      for (const filePath of [...baselineStaged, ...baselineUnstaged]) {
        if (baselineHashes[filePath] === 'oversized') {
          oversizedFiles.push(filePath);
          continue;
        }
        if (!baselineHashes[filePath]) {
          unhashableFiles.push(filePath);
          continue;
        }
        try {
          const stat = await lstat(path.join(projectRoot, filePath));
          if (stat.isSymbolicLink() || !stat.isFile()) {
            unhashableFiles.push(filePath);
            continue;
          }
          if (stat.size > 100_000) {
            oversizedFiles.push(filePath);
            continue;
          }
          const content = await readFile(path.join(projectRoot, filePath));
          const currentHash = createHash('sha256').update(content).digest('hex').slice(0, 16);
          if (currentHash !== baselineHashes[filePath]) {
            contentChangedFiles.push(filePath);
          }
        } catch {
          unhashableFiles.push(filePath);
        }
      }

      // For untracked files at baseline, check if content changed
      const baselineUntrackedHashes = baseline.untracked_file_hashes || {};
      for (const filePath of currentUntracked) {
        if (!baselineUntracked.has(filePath)) continue; // new untracked file
        if (baselineUntrackedHashes[filePath] === 'oversized') {
          oversizedFiles.push(filePath);
          continue;
        }
        if (!baselineUntrackedHashes[filePath]) {
          unhashableFiles.push(filePath);
          continue;
        }
        try {
          const stat = await lstat(path.join(projectRoot, filePath));
          if (stat.isSymbolicLink() || !stat.isFile()) {
            unhashableFiles.push(filePath);
            continue;
          }
          if (stat.size > 100_000) {
            oversizedFiles.push(filePath);
            continue;
          }
          const content = await readFile(path.join(projectRoot, filePath));
          const currentHash = createHash('sha256').update(content).digest('hex').slice(0, 16);
          if (currentHash !== baselineUntrackedHashes[filePath]) {
            contentChangedFiles.push(filePath);
          }
        } catch {
          unhashableFiles.push(filePath);
        }
      }

      // If any oversized or unhashable files exist, we cannot prove content unchanged
      if (oversizedFiles.length > 0 || unhashableFiles.length > 0) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { allowed_paths: check.config.paths, baseline_captured: true },
          actual: { oversized_files: oversizedFiles.slice(0, 50), unhashable_files: unhashableFiles.slice(0, 50), content_changed: contentChangedFiles.slice(0, 50) },
          evidence: `${oversizedFiles.length} oversized, ${unhashableFiles.length} unhashable file(s); cannot verify content unchanged. Note: gitignored files and external changes are not tracked.`,
          timestamp,
          baseline_captured: true,
        };
      }

      const allNewChanges = [...new Set([...newStaged, ...newUnstaged, ...newUntracked, ...contentChangedFiles])];
      // Each entry allows that file or everything under that folder. Git
      // reports '/' separators on every OS, so Windows-style entries are
      // normalised to match.
      const allowed = check.config.paths.map((entry) => entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''));
      const disallowed = allNewChanges.filter((file) => !allowed.some((entry) => entry === '' || entry === '.' || file === entry || file.startsWith(`${entry}/`)));

      const evidence = disallowed.length === 0
        ? `New changes since submission: ${allNewChanges.length} file(s), all within allowed paths. Note: gitignored files and external changes are not tracked.`
        : `Disallowed new changes: ${disallowed.join(', ')}. Note: gitignored files and external changes are not tracked.`;

      return {
        check_id: check.id,
        check_type: check.type,
        status: disallowed.length === 0 ? 'passed' : 'failed',
        expected: { allowed_paths: check.config.paths, baseline_captured: true },
        actual: {
          new_staged: newStaged.slice(0, 50),
          new_unstaged: newUnstaged.slice(0, 50),
          new_untracked: newUntracked.slice(0, 50),
          content_changed: contentChangedFiles.slice(0, 50),
          disallowed: disallowed.slice(0, 50),
          baseline_staged_count: baseline.staged_count,
          baseline_unstaged_count: baseline.unstaged_count,
          baseline_untracked_count: baseline.untracked_count,
        },
        evidence,
        timestamp,
        baseline_captured: true,
      };
    }

    if (check.type === 'git_diff_clean') {
      const allowUntracked = check.config.allow_untracked === true;
      const baseline = baselineData[check.id];

      if (!baseline?.captured) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { clean: true, allow_untracked: allowUntracked, baseline_required: true },
          actual: { baseline_available: false },
          evidence: `No submission-time baseline captured; cannot verify git diff state. ${baseline?.reason || ''}`,
          timestamp,
          baseline_captured: false,
        };
      }

      if (!baseline.git_available) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { clean: true, allow_untracked: allowUntracked, baseline_required: true },
          actual: { git_available: false, baseline_available: true },
          evidence: 'Git not available at submission time; cannot verify git diff state',
          timestamp,
          baseline_captured: true,
        };
      }

      if (baseline.truncated) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { clean: true, allow_untracked: allowUntracked, baseline_required: true },
          actual: { baseline_truncated: true, baseline_status_count: baseline.status_count },
          evidence: `Baseline path list truncated (${baseline.status_count} files); cannot authoritatively verify git diff state`,
          timestamp,
          baseline_captured: true,
        };
      }

      if (baseline.dirty_truncated) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { clean: true, allow_untracked: allowUntracked, baseline_required: true },
          actual: { dirty_truncated: true, baseline_dirty_count: baseline.staged_count + baseline.unstaged_count },
          evidence: `Too many dirty files (${baseline.staged_count + baseline.unstaged_count}) to hash; cannot authoritatively verify content unchanged`,
          timestamp,
          baseline_captured: true,
        };
      }

      if (baseline.untracked_truncated) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { clean: true, allow_untracked: allowUntracked, baseline_required: true },
          actual: { untracked_truncated: true, baseline_untracked_count: baseline.untracked_count },
          evidence: `Too many untracked files (${baseline.untracked_count}) to hash; cannot authoritatively verify content unchanged`,
          timestamp,
          baseline_captured: true,
        };
      }

      // Get current git state
      let currentStatus = '', currentDiff = '', currentDiffCached = '';
      let gitAvailable = true;
      try {
        const r1 = await execFileAsync('git', ['status', '--porcelain', '-uall'], { cwd: projectRoot, timeout: 10_000, maxBuffer: MAX_BASELINE_BYTES });
        currentStatus = r1.stdout;
        const r2 = await execFileAsync('git', ['diff', '--no-color'], { cwd: projectRoot, timeout: 10_000, maxBuffer: MAX_BASELINE_BYTES });
        currentDiff = r2.stdout;
        const r3 = await execFileAsync('git', ['diff', '--cached', '--no-color'], { cwd: projectRoot, timeout: 10_000, maxBuffer: MAX_BASELINE_BYTES });
        currentDiffCached = r3.stdout;
      } catch {
        gitAvailable = false;
      }

      if (!gitAvailable) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { clean: true, allow_untracked: allowUntracked, baseline_required: true },
          actual: { git_available: false, baseline_available: true },
          evidence: 'Git not available at verification time; baseline was captured at submission',
          timestamp,
          baseline_captured: true,
        };
      }

      // Parse current state
      const currentStatusLines = currentStatus.split('\n').filter(l => l.length > 0);
      const currentStaged = currentStatusLines.filter(l => l[0] !== ' ' && l[0] !== '?').map(l => l.slice(3));
      const currentUnstaged = currentStatusLines.filter(l => l[1] !== ' ' && l[1] !== '?').map(l => l.slice(3));
      const currentUntracked = currentStatusLines.filter(l => l.startsWith('??')).map(l => l.slice(3));

      // Compare with baseline
      const baselineStaged = new Set(baseline.staged_files || []);
      const baselineUnstaged = new Set(baseline.unstaged_files || []);
      const baselineUntracked = new Set(baseline.untracked_files || []);

      const newStaged = currentStaged.filter(f => !baselineStaged.has(f));
      const newUnstaged = currentUnstaged.filter(f => !baselineUnstaged.has(f));
      const newUntracked = currentUntracked.filter(f => !baselineUntracked.has(f));

      // For files that were already dirty at baseline, check if content changed
      const baselineHashes = baseline.dirty_file_hashes || {};
      let contentChanged = false;
      let oversizedFiles = [];
      let unhashableFiles = [];
      const changedFiles = [];
      for (const filePath of [...baselineStaged, ...baselineUnstaged]) {
        if (baselineHashes[filePath] === 'oversized') {
          oversizedFiles.push(filePath);
          continue;
        }
        if (!baselineHashes[filePath]) {
          unhashableFiles.push(filePath);
          continue;
        }
        try {
          const stat = await lstat(path.join(projectRoot, filePath));
          if (stat.isSymbolicLink() || !stat.isFile()) {
            unhashableFiles.push(filePath);
            continue;
          }
          if (stat.size > 100_000) {
            oversizedFiles.push(filePath);
            continue;
          }
          const content = await readFile(path.join(projectRoot, filePath));
          const currentHash = createHash('sha256').update(content).digest('hex').slice(0, 16);
          if (currentHash !== baselineHashes[filePath]) {
            contentChanged = true;
            changedFiles.push(filePath);
          }
        } catch {
          unhashableFiles.push(filePath);
        }
      }

      // For untracked files at baseline, check if content changed
      const baselineUntrackedHashes = baseline.untracked_file_hashes || {};
      for (const filePath of currentUntracked) {
        if (!baselineUntracked.has(filePath)) continue; // new untracked file
        if (baselineUntrackedHashes[filePath] === 'oversized') {
          oversizedFiles.push(filePath);
          continue;
        }
        if (!baselineUntrackedHashes[filePath]) {
          unhashableFiles.push(filePath);
          continue;
        }
        try {
          const stat = await lstat(path.join(projectRoot, filePath));
          if (stat.isSymbolicLink() || !stat.isFile()) {
            unhashableFiles.push(filePath);
            continue;
          }
          if (stat.size > 100_000) {
            oversizedFiles.push(filePath);
            continue;
          }
          const content = await readFile(path.join(projectRoot, filePath));
          const currentHash = createHash('sha256').update(content).digest('hex').slice(0, 16);
          if (currentHash !== baselineUntrackedHashes[filePath]) {
            contentChanged = true;
            changedFiles.push(filePath);
          }
        } catch {
          unhashableFiles.push(filePath);
        }
      }

      // If any oversized or unhashable files exist, we cannot prove content unchanged
      if (oversizedFiles.length > 0 || unhashableFiles.length > 0) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'unknown',
          expected: { clean: true, allow_untracked: allowUntracked, baseline_captured: true },
          actual: { oversized_files: oversizedFiles.slice(0, 50), unhashable_files: unhashableFiles.slice(0, 50), content_changed: contentChanged },
          evidence: `${oversizedFiles.length} oversized, ${unhashableFiles.length} unhashable file(s); cannot verify content unchanged. Note: gitignored files and external changes are not tracked.`,
          timestamp,
          baseline_captured: true,
        };
      }

      const currentDiffHash = createHash('sha256').update(currentDiff).digest('hex').slice(0, 16);
      const currentDiffCachedHash = createHash('sha256').update(currentDiffCached).digest('hex').slice(0, 16);
      const diffUnchanged = currentDiffHash === baseline.diff_hash && currentDiffCachedHash === baseline.diff_cached_hash;

      const hasNewChanges = newStaged.length > 0 || newUnstaged.length > 0 || (newUntracked.length > 0 && !allowUntracked);
      const clean = !hasNewChanges && !contentChanged && diffUnchanged;

      const evidence = clean
        ? `Git working tree matches submission baseline${allowUntracked ? ' (untracked allowed)' : ''}. Note: gitignored files and external changes are not tracked.`
        : `Git working tree differs from submission baseline: ${newStaged.length} new staged, ${newUnstaged.length} new unstaged, ${newUntracked.length} new untracked${contentChanged ? `, content changed: ${changedFiles.slice(0, 5).join(', ')}` : ''}. Note: gitignored files and external changes are not tracked.`;

      return {
        check_id: check.id,
        check_type: check.type,
        status: clean ? 'passed' : 'failed',
        expected: { clean: true, allow_untracked: allowUntracked, baseline_captured: true },
        actual: {
          new_staged: newStaged.slice(0, 50),
          new_unstaged: newUnstaged.slice(0, 50),
          new_untracked: newUntracked.slice(0, 50),
          content_changed: contentChanged,
          changed_files: changedFiles.slice(0, 50),
          diff_unchanged: diffUnchanged,
          baseline_staged_count: baseline.staged_count,
          baseline_unstaged_count: baseline.unstaged_count,
          baseline_untracked_count: baseline.untracked_count,
        },
        evidence,
        timestamp,
        baseline_captured: true,
      };
    }

    if (check.type === 'verification_command') {
      const argv = check.config.argv;
      const cwd = check.config.cwd ? path.join(projectRoot, check.config.cwd) : projectRoot;
      const timeoutMs = check.config.timeout_ms || 60_000;

      // Ensure cwd is within projectRoot (resolve symlinks)
      const resolvedCwd = await realpath(cwd).catch(() => null);
      const resolvedProjectRoot = await realpath(projectRoot);
      if (!resolvedCwd || !within(resolvedProjectRoot, resolvedCwd)) {
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'failed',
          expected: { argv_count: argv.length, cwd: check.config.cwd || '.', timeout_ms: timeoutMs },
          actual: { error: 'cwd escapes project root' },
          evidence: `Verification command cwd "${check.config.cwd || '.'}" is outside the approved target directory`,
          timestamp,
          baseline_captured: false,
        };
      }

      // Run command with bounded output - use spawn for better control
      // Track child process for cancel/shutdown
      const { spawn } = await import('node:child_process');
      let exitCode = null, timedOut = false;
      let stdoutBytes = 0, stderrBytes = 0;
      let childRef = null;

      try {
        const result = await new Promise((resolve, reject) => {
          // spawnCli: `npm` is npm.cmd on Windows, run through cmd.exe.
          const child = spawnCli(argv[0], argv.slice(1), {
            cwd: resolvedCwd,
            timeout: timeoutMs,
            env: { ...process.env, QUEEN_JOB_ID: jobId },
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: true, // create new process group for tree kill
          });
          childRef = child;

          // Track for cancel/shutdown
          if (typeof child.pid === 'number' && child.pid > 0) {
            activeChildren.set(`${jobId}:acceptance-${check.id}`, child);
            activeGroups.set(`${jobId}:acceptance-${check.id}`, { pgid: child.pid, startedAt: Date.now() });
          }

          let stdout = '', stderr = '';
          const timer = setTimeout(() => {
            timedOut = true;
            // Kill the entire process tree
            if (!killProcessGroup(child.pid, 'SIGTERM')) { try { child.kill('SIGTERM'); } catch {} }
            setTimeout(() => {
              if (!killProcessGroup(child.pid, 'SIGKILL')) { try { child.kill('SIGKILL'); } catch {} }
            }, 2000);
          }, timeoutMs);

          child.stdout.on('data', (chunk) => {
            stdoutBytes += chunk.length;
            if (stdout.length < 50_000) stdout += chunk.toString();
          });
          child.stderr.on('data', (chunk) => {
            stderrBytes += chunk.length;
            if (stderr.length < 50_000) stderr += chunk.toString();
          });

          child.on('close', (code) => {
            clearTimeout(timer);
            // Untrack
            activeChildren.delete(`${jobId}:acceptance-${check.id}`);
            activeGroups.delete(`${jobId}:acceptance-${check.id}`);
            resolve({ code, stdout, stderr });
          });

          child.on('error', (err) => {
            clearTimeout(timer);
            // Untrack
            activeChildren.delete(`${jobId}:acceptance-${check.id}`);
            activeGroups.delete(`${jobId}:acceptance-${check.id}`);
            reject(err);
          });
        });

        exitCode = result.code;
        // Secret-safe: only store byte counts and exit code, not raw output
        const passed = exitCode === 0 && !timedOut;
        const evidence = `Command exited with code ${exitCode}${timedOut ? ' (timeout)' : ''}; stdout: ${stdoutBytes} bytes, stderr: ${stderrBytes} bytes`;

        return {
          check_id: check.id,
          check_type: check.type,
          status: passed ? 'passed' : 'failed',
          expected: { argv_count: argv.length, cwd: check.config.cwd || '.', timeout_ms: timeoutMs, expected_exit_code: 0 },
          actual: { exit_code: exitCode, timed_out: timedOut, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes },
          evidence,
          timestamp,
          baseline_captured: false,
        };
      } catch (err) {
        // Untrack on error
        activeChildren.delete(`${jobId}:acceptance-${check.id}`);
        activeGroups.delete(`${jobId}:acceptance-${check.id}`);
        const exitCode = err.code === 'ENOENT' ? 127 : (err.code === 'EACCES' ? 126 : 1);
        const evidence = `Command failed to execute: ${err.code || 'unknown'}; stdout: ${stdoutBytes} bytes, stderr: ${stderrBytes} bytes`;
        return {
          check_id: check.id,
          check_type: check.type,
          status: 'failed',
          expected: { argv_count: argv.length, cwd: check.config.cwd || '.', timeout_ms: timeoutMs, expected_exit_code: 0 },
          actual: { exit_code: exitCode, timed_out: timedOut, stdout_bytes: stdoutBytes, stderr_bytes: stderrBytes, error_code: err.code || null },
          evidence,
          timestamp,
          baseline_captured: false,
        };
      }
    }

    // Unknown check type (should not happen due to validation)
    return {
      check_id: check.id,
      check_type: check.type,
      status: 'unknown',
      expected: check.config,
      actual: { error: 'Unsupported check type' },
      evidence: `Unsupported check type: ${check.type}`,
      timestamp,
      baseline_captured: false,
    };
  } catch (err) {
    return {
      check_id: check.id,
      check_type: check.type,
      status: 'unknown',
      expected: check.config,
      actual: { error: err.message?.slice(0, 500) || 'Check execution failed' },
      evidence: `Check execution error: ${err.message?.slice(0, 500) || 'unknown'}`,
      timestamp,
      baseline_captured: false,
    };
  }
}

// Run all acceptance checks after successful worker chain completion
async function runAcceptanceChecks(jobId, projectRoot, checks, nodeRuns, {loop=false} = {}) {
  if (!checks || checks.length === 0) return {status:'passed',results:[]};

  // Load baselines from snapshot (captured at submission time)
  const baselineData = await loadBaselines(jobId, checks, loop ? path.join(dataDir,'jobs',jobId,'snapshot','loop','baselines') : undefined);

  // Run each check
  const results = [];
  for (const check of checks) {
    // Check if job was canceled/interrupted before running this check
    const currentStatus = jobSelect.get(jobId);
    if (!currentStatus || currentStatus.status !== 'running') {
      // Job was canceled or interrupted; mark remaining checks as unknown
      const remainingChecks = checks.slice(results.length);
      for (const remaining of remainingChecks) {
        results.push({
          check_id: remaining.id,
          check_type: remaining.type,
          status: 'unknown',
          expected: remaining.config,
          actual: { skipped: true, reason: 'job_canceled_or_interrupted' },
          evidence: `Acceptance check skipped: job was ${currentStatus?.status || 'canceled/interrupted'} during verification`,
          timestamp: new Date().toISOString(),
          baseline_captured: false,
        });
      }
      break;
    }
    const result = await runAcceptanceCheck(jobId, projectRoot, check, nodeRuns, baselineData);
    results.push(result);
  }

  // Determine aggregate status
  let aggregateStatus = 'passed';
  for (const r of results) {
    if (r.status === 'unknown') { aggregateStatus = 'unknown'; break; }
    if (r.status === 'failed') aggregateStatus = 'failed';
  }

  // Final check: don't overwrite canceled/interrupted job's acceptance
  const finalStatus = jobSelect.get(jobId);
  if (!finalStatus || finalStatus.status !== 'running') {
    // Job was canceled or interrupted during verification; don't write results
    return;
  }

  if (loop) return {status:aggregateStatus,results};
  // Update job with results
  db.prepare(`
    UPDATE jobs SET acceptance_status = ?, acceptance_results_json = ?, updated_at = ? WHERE job_id = ?
  `).run(aggregateStatus, JSON.stringify(results), new Date().toISOString(), jobId);

  // Append acceptance completion event
  appendJobEvent(jobId, 'job.acceptance_completed', {
    payload: {
      status: aggregateStatus,
      checks: results.map(r => ({
        check_id: r.check_id,
        type: r.check_type,
        status: r.status,
        evidence: r.evidence.slice(0, MAX_EVENT_PAYLOAD_CHARS),
      })),
    },
  });
  return {status:aggregateStatus,results};
}

function publicJob(row) {
  let nodeRuns = [];
  if (row.node_runs_json) {
    try { nodeRuns = JSON.parse(row.node_runs_json); } catch {}
  }
  if (!Array.isArray(nodeRuns)) nodeRuns = [];

  let finalResult = null;
  if (row.result_json) {
    try { finalResult = JSON.parse(row.result_json); } catch { finalResult = row.result_json; }
  } else if (nodeRuns.length > 0) {
    finalResult = nodeRuns[nodeRuns.length - 1].result;
  }

  let finalHandoff = null;
  if (row.handoff_json) {
    try { finalHandoff = JSON.parse(row.handoff_json); } catch { finalHandoff = row.handoff_json; }
  } else if (nodeRuns.length > 0) {
    finalHandoff = nodeRuns.map((n) => n.handoff).filter(Boolean).at(-1) || null;
  }

  const queueInfo = row.status === 'queued' ? getQueueInfo(row.job_id) : { queue_position: null, wait_reason: null };
  let acceptanceResults = null;
  if (row.acceptance_results_json) {
    try { acceptanceResults = JSON.parse(row.acceptance_results_json); } catch {}
  }
  let afterRunSnapshot = [];
  if (row.after_run_snapshot_json) {
    try { afterRunSnapshot = JSON.parse(row.after_run_snapshot_json) || []; } catch { afterRunSnapshot = []; }
  }
  const afterRunRuns = parseAfterRunRuns(row);
  const afterRunWarnings = afterRunWarningsFor(afterRunRuns || []);
  return {
    ...jobRuntime(row),
    job_id: row.job_id,
    submission_id: row.submission_id,
    project_root: row.project_root || canonicalProjectRoot,
    work_order: row.work_order,
    status: row.status,
    node_runs: nodeRuns,
    handoff: finalHandoff,
    activity: row.activity,
    result: finalResult,
    error: row.error,
    queue_position: queueInfo.queue_position,
    wait_reason: queueInfo.wait_reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_event_seq: getLastEventSeq(row.job_id),
    acceptance_status: row.acceptance_status || 'not_configured',
    acceptance_results: acceptanceResults,
    workflow_id: row.workflow_id || null,
    workflow_name: row.workflow_name || null,
    after_run_snapshot: afterRunSnapshot,
    after_run_runs: afterRunRuns,
    after_run_warnings: afterRunWarnings,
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
  let afterRun = '';
  try {
    afterRun = (JSON.parse(row.after_run_runs_json || '[]') || []).map((n) => `${n.id}:${n.status}`).join(',');
  } catch {}
  // Only jobs with a before-run agent pay for its lookup, and only its row is read.
  const before = row.before_run_snapshot_json ? parseJson(beforeRunExecutionSelect.get(row.job_id)?.run_json) : null;
  return `${row.status}|${nodes}|${afterRun}|${before?.status || ''}:${before?.decision || ''}`;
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
      const current=jobSelect.get(jobId);
      const beforeChain=current.before_run_snapshot_json && !executionsFor(jobId).some(e=>e.placement !== 'before-run');
      if(beforeChain) {
        const reason=`Workflow did not start: ${fields.status}.`;
        fields.node_runs_json=JSON.stringify(parseJson(fields.node_runs_json || current.node_runs_json,[]).map(run=>({...run,status:'skipped',reason})));
        
        if(parseJson(current.acceptance_checks_json,[]).length) {
          fields.acceptance_status='unknown';
          fields.acceptance_results_json=JSON.stringify(parseJson(current.acceptance_checks_json,[]).map(c=>({check_id:c.id,check_type:c.type,status:'unknown',expected:c.config,
            actual:{skipped:true,reason:fields.status},evidence:reason,timestamp:new Date().toISOString(),baseline_captured:false})));
        }
      }
      fields.active_execution_id=null;
      const loop=parseJson(jobSelect.get(jobId)?.loop_state_json);
      if(loop && loop.status !== 'accepted') fields.loop_state_json=JSON.stringify({...loop,status:beforeChain ? 'skipped' : 'failed'});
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

// --- Slice 08: after-run execution ------------------------------------------
// Frozen snapshot drives execution; live workflow edits never affect a queued
// or running job. Counts are keyed by (workflow_id, canonical project_root).
function parseAfterRunSnapshot(row) {
  if (!row?.after_run_snapshot_json) return [];
  try {
    const parsed = JSON.parse(row.after_run_snapshot_json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseAfterRunRuns(row) {
  if (!row?.after_run_runs_json) return null;
  try {
    const parsed = JSON.parse(row.after_run_runs_json);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function afterRunWarningsFor(runs) {
  const warnings = [];
  for (const r of (runs || [])) {
    if (r.status === 'failed' || r.status === 'uncertain') {
      const detail = (r.error || r.result || 'unknown error').slice(0, 300);
      warnings.push(`${r.name || r.id} ${r.status}: ${detail}`);
    }
  }
  return warnings;
}

// Live intervals for a workflow (best effort; the workflow may have been
// renamed or deleted since the job was accepted — then the map is empty and
// the frozen snapshot alone drives both execution and stored state).
function liveAfterRunIntervals(workflowId) {
  try {
    const collection = readWorkflowsCollection();
    const raw = collection ? findWorkflowRaw(collection, workflowId) : null;
    const map = new Map();
    for (const w of (raw?.after_run || [])) {
      if (!w || w.id === undefined) continue;
      const { interval } = parseAfterRunInterval(w.interval ?? w.after_run_interval);
      if (interval) map.set(String(w.id), interval);
    }
    return map;
  } catch {
    return new Map();
  }
}

// Advance the success count once and persist the job's due-state record in a
// single SQLite transaction, so a crash can never leave a counted main
// success without a visible after-run record (or vice versa). Due is judged
// by each job's FROZEN snapshot interval against shared progress; the shared
// interval/baseline is never rewritten from a snapshot — only live workflow
// saves reset baselines, and the stored interval only converges toward live
// (baseline untouched). Renames, reorders, and other config edits preserve
// progress by design.
function commitAfterRunCountAndDueState(jobId, workflowId, projectRoot, snapshotWorkers, nodeRuns) {
  const now = new Date().toISOString();
  const liveIntervals = liveAfterRunIntervals(workflowId);
  db.exec('BEGIN IMMEDIATE');
  try {
    let counter = getAfterRunCounter(workflowId, projectRoot);
    const prevCount = counter?.success_count ?? 0;
    const nextCount = prevCount + 1;
    if (counter) {
      db.prepare('UPDATE after_run_counters SET success_count = ?, last_job_id = ?, updated_at = ? WHERE workflow_id = ? AND project_root = ?')
        .run(nextCount, jobId, now, workflowId, projectRoot);
    } else {
      db.prepare('INSERT INTO after_run_counters(workflow_id, project_root, success_count, last_job_id, updated_at) VALUES(?, ?, ?, ?, ?)')
        .run(workflowId, projectRoot, nextCount, jobId, now);
    }
    const plans = [];
    for (const w of (snapshotWorkers || [])) {
      const workerId = String(w.id);
      const snapInterval = Number(w.interval);
      let state = null;
      try {
        state = db.prepare('SELECT * FROM after_run_state WHERE workflow_id = ? AND project_root = ? AND worker_id = ?').get(workflowId, projectRoot, workerId) || null;
      } catch { state = null; }
      if (!state) {
        // First sighting for this project: store the live interval when known
        // so later jobs converge, but judge THIS job by its frozen interval.
        const storedInterval = liveIntervals.has(workerId) ? liveIntervals.get(workerId) : snapInterval;
        db.prepare('INSERT INTO after_run_state(workflow_id, project_root, worker_id, after_interval, baseline_count, last_success_count, last_status, last_job_id, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(workflowId, projectRoot, workerId, storedInterval, prevCount, null, 'pending', null, now);
        state = { after_interval: storedInterval, baseline_count: prevCount, last_success_count: null };
      } else {
        const live = liveIntervals.has(workerId) ? liveIntervals.get(workerId) : null;
        if (live !== null && Number(state.after_interval) !== Number(live)) {
          db.prepare('UPDATE after_run_state SET after_interval = ?, updated_at = ? WHERE workflow_id = ? AND project_root = ? AND worker_id = ?')
            .run(Number(live), now, workflowId, projectRoot, workerId);
          state = { ...state, after_interval: Number(live) };
        }
      }
      const baseline = state.baseline_count ?? 0;
      const lastSuccess = state.last_success_count ?? null;
      const cursor = Math.max(baseline, lastSuccess ?? baseline);
      const elapsed = nextCount - cursor;
      const due = elapsed >= snapInterval;
      plans.push({ worker: w, due, elapsed, baseline, lastSuccess, count: nextCount });
    }
    const afterRuns = plans.map((plan) => ({
      id: String(plan.worker.id),
      name: plan.worker.name,
      type: plan.worker.type,
      model: plan.worker.model,
      interval: Number(plan.worker.interval),
      status: plan.due ? 'pending' : 'skipped',
      reason: plan.due
        ? `due after ${nextCount} successful runs (${plan.elapsed}/${plan.worker.interval} since last run)`
        : `skipped: ${plan.elapsed}/${plan.worker.interval} successes since last run`,
      success_count: nextCount,
      elapsed: plan.elapsed,
      result: null,
      error: null,
      error_category: null,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      exit: null,
    }));
    db.prepare('UPDATE jobs SET activity = ?, node_runs_json = ?, after_run_runs_json = ?, updated_at = ? WHERE job_id = ?')
      .run('Main chain succeeded; evaluating after-run workers', JSON.stringify(nodeRuns), JSON.stringify(afterRuns), new Date().toISOString(), jobId);
    db.exec('COMMIT');
    const row = jobSelect.get(jobId);
    if (row) broadcastJob(row, 'job-updated', { immediate: true });
    // Keep the status-signature cache consistent with the committed write.
    try {
      const signature = row ? statusSignature(row) : '';
      lastStatusSignature.set(jobId, signature);
    } catch {}
    return { count: nextCount, plans, afterRuns };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function buildAfterRunPrompt(worker, workOrder, jobId) {
  let prompt = `${worker.instructions}\n\n`;
  if (Array.isArray(worker.skills) && worker.skills.length > 0) {
    prompt += `## Assigned skills\n\nBefore starting the task, read the SKILL.md file of every skill assigned to you at the paths below. Then apply only the skills that are relevant to the work order, including any supporting files they reference. Skill bodies are not reproduced here.\n\n`;
    for (const skill of worker.skills) {
      const sName = skill.name || skill.id;
      const sDesc = skill.description || 'Assigned skill';
      const skillId = typeof skill === 'string' ? skill : (skill.id || '');
      const sPath = skill.snapshotPath || path.join(dataDir, 'jobs', jobId, 'snapshot', 'skills', skillId, 'SKILL.md');
      prompt += `- **${sName}**: ${sDesc}\n  Path: ${sPath}\n`;
    }
    prompt += '\n';
  }
  prompt += `## Original work order\n\n${workOrder}\n\n`;
  if (worker.ending_prompt && worker.ending_prompt.trim()) {
    prompt += `## Ending instructions\n\n${worker.ending_prompt.trim()}\n\n`;
  }
  prompt += `## After-run note\n\nThis is an independent after-run execution: there is no predecessor handoff and no handoff is required.\n\n`;
  prompt += `## Result contract\n\nReturn a JSON object with:\n- status: "completed" or "blocked"\n- result: a concise report of what you did and verified, or why you are blocked\n`;
  return prompt;
}

// Finalize a running job whose main chain had already succeeded and whose
// after-run count was already advanced, when the process restarts or shuts
// down mid-after-run. The job stays succeeded with a visible uncertain
// warning; nothing is replayed.
function finalizeAfterRunUncertain(jobId, reason) {
  const current = jobSelect.get(jobId);
  if (!current || isTerminalStatus(current.status)) return jobSelect.get(jobId);
  const existingRuns = parseAfterRunRuns(current);
  if (!existingRuns) return finishJobInterrupted(jobId, { reason });
  const safeReason = String(reason || 'Service restarted during after-run execution; the worker may have partially edited files.').slice(0, 500);
  const now = new Date().toISOString();
  const runs = existingRuns.map((r) => {
    if (r.status === 'pending' || r.status === 'running') {
      return {
        ...r,
        status: 'uncertain',
        finished_at: r.finished_at || now,
        duration_ms: r.started_at ? Math.max(0, Date.parse(now) - Date.parse(r.started_at)) : null,
        error: `${safeReason} ${PARTIAL_CHANGES_NOTE}`,
        error_category: 'uncertain',
      };
    }
    return r;
  });
  let nodeRuns = [];
  try { nodeRuns = current.node_runs_json ? JSON.parse(current.node_runs_json) : []; } catch { nodeRuns = []; }
  const finalResult = nodeRuns.length > 0 ? nodeRuns[nodeRuns.length - 1]?.result || null : null;
  const warnings = afterRunWarningsFor(runs);
  appendJobEvent(jobId, 'job.finished', { payload: { status: 'succeeded', after_run: 'uncertain' } });
  updateJob(jobId, {
    status: 'succeeded',
    activity: warnings.length > 0 ? `Workflow completed with after-run warning (${warnings.length})` : 'Workflow completed',
    result_json: JSON.stringify(finalResult),
    error: null,
    node_runs_json: JSON.stringify(nodeRuns),
    after_run_runs_json: JSON.stringify(runs),
  }, { immediate: true });
  releaseJobState(jobId);
  return jobSelect.get(jobId);
}

// Adapter errors that mean "exited cleanly but the final report was unusable".
const REPORT_CONTRACT_ERROR = /result contract|not valid JSON|without a final|did not emit a final|final result did not/i;
// A worker process failure unrelated to its judgement (nonzero exit, provider/transient
// error, malformed stream, stall), which Queen reruns automatically. Clean report-contract
// failures, full time limits, startup failures, denied actions and coded errors are not.
function rerunnableFailure(error) {
 const message=String(error?.message || '');
 if(error?.code || (!error?.exit && REPORT_CONTRACT_ERROR.test(message)) || /could not start|denied actions/i.test(message)) return false;
 const category=classifyError(message);
 return /stopped as stalled|malformed/i.test(message) || Boolean(error?.exit && !error.exit.timedOut) || category === 'transient' || category === 'provider_failure';
}
function controlsFor(jobId, executionId) {
 return db.prepare('SELECT kind,payload_json FROM worker_controls WHERE job_id = ? AND execution_id = ? ORDER BY rowid').all(jobId,executionId).map(r=>({kind:r.kind,...JSON.parse(r.payload_json)}));
}
function acceptWorkerControl(jobId,nodeId,body,kind) {
 if(!body || typeof body !== 'object' || Array.isArray(body)) return {status:400,error:'Control must be a JSON object.'};
 const row=jobSelect.get(jobId);
 if(!row) return {status:404,error:'Job not found.'};
 if(isLedMode(row.mode) && !(kind === 'finish' && body.status === 'blocked')) return {status:409,error:'In a Queen-led job the Queen decides when the work is done: end your turn with your report to her (complete --blocked is only for work that cannot be done).'};
 if(row.mode === 'room' && kind !== 'finish') return {status:409,error:'This job is a team room: talk to teammates with queenctl ask / tell, and finish the job with queenctl complete.'};
 let executionId=body.execution_id;
 const legacy=kind === 'handoff' && !executionId && !row.loop_snapshot_json;
 if(legacy) executionId=executionsFor(jobId).find(e=>e.node_id === nodeId && e.status === 'running' && e.placement !== 'before-run')?.execution_id;
 const submissionId=body.submission_id || (legacy ? randomUUID() : null);
 if(typeof executionId !== 'string' || typeof submissionId !== 'string' || !submissionId || submissionId.length > 200) return {status:400,error:'execution_id and submission_id are required.'};
 if(kind === 'before-run' && !['continue','stop'].includes(body.decision)) return {status:400,error:'decision must be continue or stop.'};
 const field=kind === 'before-run' ? 'report' : kind === 'complete' ? 'evidence' : kind === 'finish' ? 'result' : 'handoff';
 if(kind === 'finish' && !['completed','blocked'].includes(body.status)) return {status:400,error:'status must be completed or blocked.'};
 const text=body[field];
 if(typeof text !== 'string' || !text.trim() || text.length > 20000) return {status:400,error:`${field} must be nonempty text (max 20,000 characters).`};
 const payload={execution_id:executionId,node_id:nodeId,[field]:text.trim(),...(kind === 'finish' ? {status:body.status} : {}),...(kind === 'before-run' ? {decision:body.decision} : {})};
 const encoded=JSON.stringify(payload);
 const receipt=db.prepare('SELECT * FROM worker_controls WHERE job_id = ? AND submission_id = ?').get(jobId,submissionId);
 if(receipt) return receipt.kind === kind && receipt.payload_json === encoded ? {status:200,ok:true,job_id:jobId,node_id:nodeId,execution_id:executionId,submission_id:submissionId,idempotent_replay:true} : {status:409,error:'Control submission ID is already bound to a different payload.'};
 const run=executionsFor(jobId).find(e=>e.execution_id === executionId);
 if(row.status !== 'running' || row.active_execution_id !== executionId || run?.node_id !== nodeId || run.status !== 'running') return {status:409,error:'Control targets a stale or inactive worker execution.'};
 if((run.placement === 'before-run') !== (kind === 'before-run')) return {status:409,error:'Control does not match the active execution placement.'};
 const loop=parseJson(row.loop_snapshot_json), evaluator=loop?.source === nodeId;
 if(row.mode === 'talkback') {
  const blocked=kind === 'finish' && body.status === 'blocked';
  if(run.placement !== 'talkback' && !blocked) return {status:409,error:'You are answering a teammate\'s ask: put your answer in your final message.'};
  if(kind === 'handoff' && !evaluator) return {status:409,error:'In a chain with talk-back your final message is passed to the next worker: no handoff is needed. End your turn with that message.'};
  if(kind === 'finish' && !blocked && !evaluator && parseJson(row.chain_snapshot_json,[]).at(-1)?.id !== nodeId) return {status:409,error:'In a chain with talk-back your final message is passed to the next worker; only the last worker finishes the job. Use queenctl complete --blocked only if the work cannot be done.'};
 }
 if(kind === 'complete' && !evaluator) return {status:409,error:'Only the active loop evaluator can complete the loop.'};
 if(kind === 'finish' && evaluator && body.status !== 'blocked') return {status:409,error:'Evaluator must request repair or loop completion.'};
 const existing=controlsFor(jobId,executionId);
 if(kind === 'before-run' && existing.some(c=>c.decision !== body.decision || c.report !== text.trim())) return {status:409,error:'Before-run decision is already bound to different content.'};
 if(existing.some(c=>c.status === 'blocked') && !(kind === 'finish' && body.status === 'blocked')) return {status:409,error:'Execution has already reported blocked.'};
 if(kind !== 'finish' && existing.some(c=>c.kind !== kind && c.kind !== 'finish' && evaluator)) return {status:409,error:'Conflicting loop decisions for this execution.'};
 if(!legacy && existing.some(c=>c.kind === kind && !(kind === 'finish' && body.status === 'blocked' && c.status === 'completed') && (c[field] !== text.trim() || (kind === 'finish' && c.status !== body.status)))) return {status:409,error:'Execution control is already bound to different content.'};
 db.prepare('INSERT INTO worker_controls VALUES(?,?,?,?,?)').run(jobId,submissionId,executionId,kind,encoded);
 appendJobEvent(jobId,kind === 'before-run' ? 'before_run.decision_recorded' : kind === 'finish' ? 'node.completion_recorded' : kind === 'complete' ? 'loop.decision_recorded' : 'node.handoff_recorded',{nodeId,payload:{execution_id:executionId,via:'cli',status:body.status,decision:kind === 'before-run' ? body.decision : evaluator && kind !== 'finish' ? (kind === 'complete' ? 'complete' : 'repeat') : null,length:text.trim().length}});
 return {status:200,ok:true,job_id:jobId,node_id:nodeId,execution_id:executionId,submission_id:submissionId,idempotent_replay:false};
}
function recordedWorkerResult(jobId, executionId, evaluator) {
 const controls=controlsFor(jobId,executionId);
 const finish=controls.find(c=>c.kind === 'finish' && c.status === 'blocked') || controls.find(c=>c.kind === 'finish');
 const handoff=controls.filter(c=>c.kind === 'handoff').at(-1)?.handoff;
 if(finish) return {status:finish.status,result:finish.result,handoff:handoff || (finish.status === 'completed' ? finish.result : null)};
 const decision=controls.at(-1);
 if(!decision) return null;
 const text=decision.evidence || decision.handoff;
 return {status:'completed',result:text,handoff:text,...(evaluator ? {loop:decision.kind === 'complete' ? {decision:'complete',evidence:text} : {decision:'repeat',feedback:text}} : {})};
}
function loopDecision(raw, controls) {
 const cli=controls.filter(c=>c.kind !== 'finish').at(-1);
 const staged=cli ? (cli.kind === 'complete' ? {decision:'complete',evidence:cli.evidence} : {decision:'repeat',feedback:cli.handoff}) : null;
 const structured=raw.loop;
 if(structured != null && (!structured || !['repeat','complete'].includes(structured.decision))) throw new Error('Evaluator returned an invalid loop decision.');
 if(structured && staged && structured.decision !== staged.decision) throw new Error('Evaluator returned conflicting loop decisions.');
 const decision=staged || structured;
 const field=decision?.decision === 'repeat' ? 'feedback' : 'evidence';
 if(structured && Object.keys(structured).some(key=>key !== 'decision' && key !== field)) throw new Error('Evaluator returned conflicting or unexpected loop decision fields.');
 if(!decision || typeof decision[field] !== 'string' || !decision[field].trim() || decision[field].length > 20000) throw new Error('Evaluator must explicitly repeat with repair feedback or complete with evaluation evidence.');
 return {...decision,[field]:decision[field].trim()};
}
function executionInputs(jobId,worker,i,chain,loop,repair) {
 const history=executionsFor(jobId), refs=[];
 const add=(source,purpose)=>{
  const entry=history.filter(e=>e.node_id === source && e.status === 'succeeded').at(-1);
  if(!entry || !entry.handoff || !entry.paths?.handoff) throw new Error(`Worker '${worker.name}' required context from '${source}' is unavailable.`);
  if(refs.some(r=>r.execution_id === entry.execution_id)) return;
  refs.push({execution_id:entry.execution_id,node_id:entry.node_id,name:entry.name,purpose,handoff:entry.handoff,path:entry.paths?.handoff});
 };
 if(repair && i === loop?.target_index) refs.push(repair);
 if(i > 0 && chain[i-1].handoff_enabled !== false) add(chain[i-1].id,'predecessor');
 for(const source of worker.context_sources || []) add(source,'selected upstream context');
 return refs;
}
async function runBeforeRun(jobId, worker, workOrder, projectRoot) {
  const executionId=randomUUID();
  const meta=getAdapter(worker.type)?.metadata();
  const run={id:worker.id,node_id:worker.id,name:worker.name,type:worker.type,model:worker.model,
    effort:meta?.supportsEffort ? (normalizeWorkerEffort(worker.type,worker.effort) || meta.defaultEffort || null) : null,
    variant:meta?.supportsVariant ? (worker.variant || '') : null,skills:(worker.skills || []).map(s=>s.id),
    placement:'before-run',execution_id:executionId,sequence:1,pass:1,status:'running',decision:null,
    result:null,handoff:null,error:null,error_category:null,started_at:new Date().toISOString(),finished_at:null,inputs:[]};
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO node_executions VALUES(?,?,?,?,?)').run(executionId,jobId,worker.id,1,JSON.stringify(run));
    db.prepare('UPDATE jobs SET active_execution_id = ? WHERE job_id = ?').run(executionId,jobId);
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
  appendJobEvent(jobId,'node.started',{nodeId:worker.id,payload:{placement:'before-run',execution_id:executionId,adapter:worker.type,model:worker.model}});
  updateJob(jobId,{activity:`Running before-run ${worker.name}`});
  const active=()=>jobSelect.get(jobId)?.status === 'running';
  try {
    for(const skill of worker.skills || []) await access(skill.snapshotPath,fsConstants.R_OK);
    const context=await prepareExecutionContext({dataDir,jobId,executionId,worker,workOrder,projectRoot,
      reference:workspaceReference(jobSelect.get(jobId)),placement:'before-run',serviceUrl:`http://${host}:${port}`});
    if(!active()) return null;
    run.paths=context.paths;run.prompt_path=context.paths.prompt;persistExecution(jobId,run);
    await runAdapterWorker(worker.type,{
      cwd:projectRoot,model:worker.model,effort:worker.effort || '',variant:worker.variant || '',prompt:context.prompt,
      completionMode:'control-only',getRecordedResult:()=>{
        const decision=controlsFor(jobId,executionId).find(c=>c.kind === 'before-run');
        return decision ? {status:'completed',result:decision.report,handoff:decision.report} : null;
      },
      schemaPath:workerSchemaPath,stderrPath:context.paths.stderr,timeoutMs:printTimeoutMs,timeoutLabel:printTimeout,
      env:{...prependPath(process.env,workerBinDir),...context.env,QUEEN_JOB_ID:jobId,QUEEN_NODE_ID:worker.id,
        QUEEN_TOKEN:workerToken(jobId),QUEEN_URL:`http://${host}:${port}`},
      onSession:({sessionId})=>{run.session_id=sessionId;persistExecution(jobId,run);},
      onUsage:usageRecorder(jobId,run),
      onSpawn:child=>trackChild(jobId,worker.id,child,executionId),
      onTranscript:event=>appendTranscriptEvent(jobId,worker.id,{...event,execution_id:executionId}),
      onActivity:signal=>{if(!active()) return;const described={...describeSignal(jobId,worker.id,signal),execution_id:executionId};updateJob(jobId,{activity:`${worker.name}: ${described.display}`.slice(0,300)});maybePersistActivity(jobId,worker.id,described);},
      onDiagnostic:signal=>{if(!active()) return;const described={...describeSignal(jobId,worker.id,signal),execution_id:executionId};if(described.kind) persistDiagnostic(jobId,worker.id,described);},
    });
    if(!active()) return null;
    const control=controlsFor(jobId,executionId).find(c=>c.kind === 'before-run');
    if(!control) throw Object.assign(new Error('Before-run execution ended without an explicit CLI decision.'),{code:'before_run_decision_missing'});
    run.paths=await publishExecutionOutputs({dataDir,jobId,executionId,projectRoot,result:control.report,handoff:control.report});
    if(!active()) return null;
    run.status='succeeded';run.decision=control.decision;run.result=control.report;run.handoff=control.report;finishNodeTiming(run);
    // No await between committing the decision and the terminal/start gate.
    persistExecution(jobId,run);
    appendTranscriptEvent(jobId,worker.id,{kind:'result',role:'assistant',content:control.report,milestone:true,execution_id:executionId});
    appendJobEvent(jobId,'before_run.decided',{nodeId:worker.id,payload:{execution_id:executionId,decision:control.decision}});
    appendJobEvent(jobId,'node.completed',{nodeId:worker.id,payload:{placement:'before-run',execution_id:executionId,duration_ms:run.duration_ms}});
    if(control.decision === 'stop') {
      appendJobEvent(jobId,'job.finished',{payload:{status:'stopped'}});
      updateJob(jobId,{status:'stopped',activity:'Stopped before workflow start',result_json:JSON.stringify(control.report),error:null},{immediate:true});
      releaseJobState(jobId);return null;
    }
    updateJob(jobId,{active_execution_id:null,activity:'Before-run continued; starting workflow'},{immediate:true});
    return {execution_id:executionId,node_id:worker.id,name:worker.name,purpose:'before-run handoff',handoff:control.report,path:run.paths.handoff};
  } catch(error) {
    if(!active()) return null;
    run.status='failed';run.error=scrubOpaqueTokens(error?.message || 'Before-run execution failed.',[worker.model]);
    run.error_category=error.code || classifyError(run.error);
    run.exit=error.exit ? {code:error.exit.code,signal:error.exit.signal,timeout:Boolean(error.exit.timedOut),stderr_bytes:error.exit.stderr_bytes} : null;
    run.result=controlsFor(jobId,executionId).find(c=>c.kind === 'before-run')?.report || null;
    finishNodeTiming(run);persistExecution(jobId,run);
    appendJobEvent(jobId,'node.failed',{nodeId:worker.id,payload:{placement:'before-run',execution_id:executionId,error_category:run.error_category,error:sanitizeUntrustedText(run.error,MAX_ACTIVITY_CHARS)}});
    appendJobEvent(jobId,'job.finished',{payload:{status:'failed',error_category:run.error_category}});
    updateJob(jobId,{status:'failed',activity:'Before-run failed; workflow did not start',error:run.error},{immediate:true});
    releaseJobState(jobId);return null;
  } finally {untrackChild(jobId,worker.id);}
}

// ---- Team room (mode 'room'): see src/room.js for the model. -------------------------
// One in-memory broker state per running room job. Turns run one at a time: the
// starting worker holds the floor; a teammate runs only while a worker waits on its ask.
const roomStates = new Map();
// Token balance for a room: work tokens (uncached input + output) the teammates have spent answering the
// starter. The starter's own turns are not counted (the starter is the one doing the work, usually the
// cheap model; the budget caps how much the others can be asked for). 0 turns the budget off. At 75% the
// starter gets one note, at 100% new asks are refused.
const ROOM_TOKEN_BUDGET = (() => { const v = Number(process.env.QUEEN_ROOM_TOKEN_BUDGET ?? 0); return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0; })();
function roomSpend(jobId) {
  const byWorker = {};
  const starterId = roomRoster(jobSelect.get(jobId))[0]?.id;
  for (const e of executionsFor(jobId)) if ((e.placement === 'room' || e.placement === 'talkback') && e.usage) { const w = byWorker[e.node_id] ||= { work: 0, turns: 0 }; w.work += Math.max(0, e.usage.input - e.usage.cached) + e.usage.output; w.turns += e.usage.turns; }
  return { by_worker: byWorker, work: Object.entries(byWorker).reduce((n, [id, w]) => n + (id === starterId ? 0 : w.work), 0), starter: starterId || null, budget: ROOM_TOKEN_BUDGET || null };
}
const ROOM_ASK_LIMIT_MS = (() => { const v = Number(process.env.QUEEN_ROOM_ASK_TIMEOUT_MS ?? 900_000); return Number.isFinite(v) && v >= 0 ? v : 900_000; })();
const ROOM_CACHE_MS = 600_000;
const ROOM_MAX_STARTER_TURNS = (() => { const v = Number(process.env.QUEEN_ROOM_MAX_TURNS ?? 12); return Number.isInteger(v) && v > 0 ? v : 12; })();
const workerQueenctl = path.join(workerBinDir, isWindows ? 'queenctl.cmd' : 'queenctl');

function roomRoster(row) {
  const chain = parseJson(row.chain_snapshot_json, []);
  return chain.map((w) => ({ ...w, summary: roleSummary(w) }));
}
function addRoomMessage(jobId, { kind, from, to = null, text, askId = null, executionId = null, delivered = false }) {
  const seq = (db.prepare('SELECT MAX(seq) AS seq FROM room_messages WHERE job_id = ?').get(jobId)?.seq || 0) + 1;
  const at = new Date().toISOString();
  db.prepare('INSERT INTO room_messages VALUES(?,?,?,?,?,?,?,?,?,?)').run(jobId, seq, at, kind, from, to, text, askId, executionId, delivered ? at : null);
  appendJobEvent(jobId, `room.${kind}`, { nodeId: isValidWorkerId(from) ? from : null, payload: { seq, to, ask_id: askId, chars: text.length } });
  if (isValidWorkerId(from)) appendTranscriptEvent(jobId, from, { kind: 'message', role: 'assistant', content: `[${kind}${to ? ` to ${to}` : ''}] ${text}`, milestone: true });
  return seq;
}
function roomMessages(jobId) {
  return db.prepare('SELECT seq, at, kind, from_id, to_id, text, ask_id, delivered_at FROM room_messages WHERE job_id = ? ORDER BY seq').all(jobId);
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

// One turn of one worker: a fresh or resumed native session, answer = final message.
async function runRoomTurn(jobId, row, worker, prompt, { depth, limitMs, placement = 'room', pass = null }) {
  const state = roomStates.get(jobId);
  const history = executionsFor(jobId);
  const resumeSessionId = history.filter((e) => e.node_id === worker.id && e.session_id).at(-1)?.session_id || null;
  const executionId = randomUUID();
  const paths = executionPaths({ dataDir, jobId, executionId, projectRoot: row.project_root || canonicalProjectRoot });
  await mkdir(paths.execution, { recursive: true, mode: 0o700 });
  await writeFile(paths.prompt, prompt, { mode: 0o600 });
  const run = { execution_id: executionId, node_id: worker.id, placement, sequence: history.length + 1, depth, ...(pass ? { pass } : {}),
    status: 'running', result: null, error: null, error_category: null, session_id: null, resumed_from_session_id: resumeSessionId,
    prompt_path: paths.prompt, paths: { execution: paths.execution, prompt: paths.prompt, stderr: paths.stderr }, started_at: new Date().toISOString() };
  db.prepare('INSERT INTO node_executions VALUES(?,?,?,?,?)').run(executionId, jobId, worker.id, run.sequence, JSON.stringify(run));
  state.stack.push(executionId); state.depth.set(executionId, depth); state.turns += 1;
  db.prepare('UPDATE jobs SET active_execution_id = ? WHERE job_id = ?').run(executionId, jobId);
  appendJobEvent(jobId, 'node.started', { nodeId: worker.id, payload: { adapter: worker.type, model: worker.model, execution_id: executionId, placement, depth, ...(pass ? { pass } : {}) } });
  updateJob(jobId, { activity: `Running ${worker.name}` });
  appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: `Started ${worker.name}${depth ? ' (answering a teammate)' : ''}.`, execution_id: executionId });
  const cli = worker.type;
  const hook = liveHookCommand(workerQueenctl, cli);
  try {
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
    Object.assign(run, { status: 'succeeded', result: result.result, finished_at: new Date().toISOString() });
    persistExecution(jobId, run);
    appendTranscriptEvent(jobId, worker.id, { kind: 'result', role: 'assistant', content: result.result, milestone: true, execution_id: executionId });
    appendJobEvent(jobId, 'node.completed', { nodeId: worker.id, payload: { execution_id: executionId, placement } });
    return { ok: true, text: result.result, executionId };
  } catch (error) {
    const message = scrubOpaqueTokens(error?.message || 'Worker process failed.', [worker.model]);
    const category = error?.code || classifyError(message);
    Object.assign(run, { status: 'failed', error: message, error_category: category, finished_at: new Date().toISOString() });
    persistExecution(jobId, run);
    appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: `Turn failed: ${message}`, milestone: true, execution_id: executionId });
    return { ok: false, error: message, category, executionId, cause: error };
  } finally {
    untrackChild(jobId, worker.id);
    state.stack.splice(state.stack.lastIndexOf(executionId), 1);
    if (jobSelect.get(jobId)?.status === 'running') db.prepare('UPDATE jobs SET active_execution_id = ? WHERE job_id = ?').run(state.stack.at(-1) || null, jobId);
  }
}

// queenctl ask: start (or join) an ask and return its id; the client long-polls for the answer.
function roomAsk(jobId, { from, to, text, execution_id: askerExecution }) {
  const row = jobSelect.get(jobId); const state = roomStates.get(jobId);
  if (!row || !isTalkMode(row.mode)) return { status: 409, error: 'This job is not a team room or a chain with talk-back.' };
  if (row.status !== 'running' || !state) return { status: 409, error: 'The job is not running.' };
  const roster = roomRoster(row); const target = roster.find((w) => w.id === to);
  const fromQueen = from === 'queen';
  if (!fromQueen && !roster.some((w) => w.id === from)) return { status: 400, error: `Unknown sender '${from}'.` };
  if (!fromQueen && row.mode === 'led') return { status: 409, error: 'In this job the Queen relays between workers: you cannot ask a teammate. Put what you need in your final message and she will pass it on.' };
  if (!target) return { status: 404, error: `No teammate '${to}'. Teammates: ${roster.map((w) => w.id).join(', ')}.` };
  if (to === from) return { status: 400, error: 'You cannot ask yourself.' };
  if (typeof text !== 'string' || !text.trim() || text.length > ROOM_MESSAGE_LIMIT) return { status: 400, error: `Message must be nonempty text (max ${ROOM_MESSAGE_LIMIT} characters).` };
  const key = `${from}|${to}|${text.trim()}`;
  const cached = fromQueen ? null : state.answered.get(key);
  if (cached && Date.now() - cached.at < ROOM_CACHE_MS) return { status: 200, ask_id: cached.ask_id, cached: true };
  for (const [askId, ask] of state.asks) if (ask.key === key && ask.status === 'pending') return { status: 200, ask_id: askId, joined: true };
  if (ROOM_TOKEN_BUDGET && !fromQueen) {
    const { work } = roomSpend(jobId);
    if (work >= ROOM_TOKEN_BUDGET) return { status: 409, error: `Your teammates' token budget is used up (${work} of ${ROOM_TOKEN_BUDGET}). Do not ask more questions: finish with what you have (queenctl complete, or --blocked if it is not good enough).` };
    if (work >= ROOM_TOKEN_BUDGET * 0.75 && !state.budgetWarned) {
      state.budgetWarned = true;
      addRoomMessage(jobId, { kind: 'tell', from: 'queen', to: roster[0].id, text: `Token budget: your teammates have spent ${work} of ${ROOM_TOKEN_BUDGET} tokens answering you. Ask only what is essential and wrap up soon.` });
    }
  }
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
    const workOrderPath = path.join(dataDir, 'jobs', jobId, 'snapshot', 'work-order.md');
    const brief = !firstTurn ? '' : isLedMode(row.mode)
      ? buildLedBrief({ worker: target, roster, workOrder: row.work_order, workOrderPath, jobId, direct: row.mode === 'led-direct', starter: false })
      : row.mode === 'talkback'
      ? buildTalkbackBrief({ worker: target, roster, workOrder: row.work_order, workOrderPath, jobId, loop: parseJson(row.loop_snapshot_json) })
      : buildRoomBrief({ worker: target, roster, workOrder: row.work_order, workOrderPath, jobId, starter: false, flow: roster.map((w) => w.id).join(' → ') });
    if (state.led) state.led.touched = Date.now();
    const prompt = fromQueen ? buildReplyPrompt({ text: ask.text, notes: drainRoomInbox(jobId, to), brief }) : buildAskPrompt({ from, text: ask.text, notes: drainRoomInbox(jobId, to), brief });
    const turn = await runRoomTurn(jobId, row, target, prompt, { depth, limitMs: ROOM_ASK_LIMIT_MS });
    if (state.led) { state.led.touched = Date.now(); if (fromQueen && turn.ok) state.led.held = { worker: to, report: turn.text, at: new Date().toISOString() }; }
    state.busy.delete(to);
    if (!turn.ok) { ask.status = 'failed'; ask.error = `${to} could not answer: ${turn.error}`; return; }
    ask.status = 'answered'; ask.answer = turn.text;
    if (!fromQueen) state.answered.set(key, { at: Date.now(), ask_id: askId });
    // An answer that arrives after the asker's turn ended reaches it as a note.
    const askerStillWaiting = fromQueen || !askerExecution || state.stack.includes(askerExecution);
    addRoomMessage(jobId, { kind: 'answer', from: to, to: from, text: turn.text, askId, executionId: turn.executionId, delivered: askerStillWaiting });
  })();
  return { status: 200, ask_id: askId };
}
async function roomAskResult(jobId, askId, waitMs) {
  const ask = roomStates.get(jobId)?.asks.get(askId);
  if (!ask) return { status: 404, error: 'Unknown ask (the job may have ended).' };
  if (ask.status === 'pending') await Promise.race([ask.promise, new Promise((r) => setTimeout(r, Math.min(Math.max(waitMs, 0), 25_000)))]);
  return { status: 200, ask_id: askId, state: ask.status, to: ask.to, ...(ask.status === 'answered' ? { answer: ask.answer } : {}), ...(ask.status === 'failed' ? { error: ask.error } : {}) };
}
function roomTell(jobId, { from, to, text }) {
  const row = jobSelect.get(jobId);
  if (!row || !isTalkMode(row.mode)) return { status: 409, error: 'This job is not a team room or a chain with talk-back.' };
  if (row.status !== 'running') return { status: 409, error: 'The job is not running.' };
  const roster = roomRoster(row);
  if (from !== 'queen' && !roster.some((w) => w.id === from)) return { status: 400, error: `Unknown sender '${from}'.` };
  if (!roster.some((w) => w.id === to) || to === from) return { status: 404, error: `No teammate '${to}'. Teammates: ${roster.map((w) => w.id).filter((id) => id !== from).join(', ')}.` };
  if (typeof text !== 'string' || !text.trim() || text.length > ROOM_MESSAGE_LIMIT) return { status: 400, error: `Message must be nonempty text (max ${ROOM_MESSAGE_LIMIT} characters).` };
  addRoomMessage(jobId, { kind: 'tell', from, to, text: text.trim() });
  const state = roomStates.get(jobId);
  const working = state && state.stack.some((id) => executionsFor(jobId).find((e) => e.execution_id === id)?.node_id === to);
  return { status: 200, delivered: working ? 'live' : 'next-turn', message: working ? `${to} is working and sees the note at its next step.` : `${to} sees the note when it next works.` };
}
function roomRead(jobId, peer) {
  const row = jobSelect.get(jobId);
  if (!row || !isTalkMode(row.mode)) return { status: 409, error: 'This job is not a team room or a chain with talk-back.' };
  const last = executionsFor(jobId).filter((e) => e.node_id === peer && (e.placement === 'room' || e.placement === 'talkback') && e.status === 'succeeded').at(-1);
  return { status: 200, peer, message: last?.result || null };
}

// AGY loads hooks from the directories it is given with --add-dir; the job record is one.
async function writeAgyRoomHook(jobDir) {
  await mkdir(path.join(jobDir, '.agents'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(jobDir, '.agents', 'hooks.json'), agyHooksFile(liveHookCommand(workerQueenctl, 'agy')), { mode: 0o600 });
}

// The room's driver: the starting worker holds the floor until someone completes the job.
async function runRoom(jobId, row, chain, nodeRuns, beforeInput) {
  roomStates.set(jobId, createRoomState());
  try {
    const roster = roomRoster(row); const starter = roster[0];
    const jobDir = path.join(dataDir, 'jobs', jobId);
    await writeAgyRoomHook(jobDir);
    const fail = (error, errorCategory) => {
      const i = Math.max(0, nodeRuns.findIndex((n) => n.status === 'running'));
      stopJobFromNode(jobId, chain[i], nodeRuns, i, { error, errorCategory });
      return null;
    };
    let prompt = buildRoomBrief({ worker: starter, roster, workOrder: row.work_order, workOrderPath: path.join(jobDir, 'snapshot', 'work-order.md'), jobId, starter: true, flow: roster.map((w) => w.id).join(' → ') });
    if (beforeInput?.handoff) prompt += `\n\n## Before-run report\n\n${beforeInput.handoff}`;
    let idleTurns = 0;
    for (let turn = 1; turn <= ROOM_MAX_STARTER_TURNS; turn += 1) {
      nodeRuns[0] = { ...nodeRuns[0], status: 'running', started_at: nodeRuns[0].started_at || new Date().toISOString() };
      updateJob(jobId, { node_runs_json: JSON.stringify(nodeRuns) });
      const result = await runRoomTurn(jobId, row, starter, prompt, { depth: 0, limitMs: 0 });
      if (jobSelect.get(jobId)?.status !== 'running') return null;
      const done = roomCompletion(jobId);
      if (done?.status === 'blocked') {
        nodeRuns[0].result = done.result;
        return fail(scrubOpaqueTokens(`The team reported that it could not complete the work: ${done.result}`), 'worker_blocked');
      }
      if (done) {
        // Every worker that took a turn is marked done; the others never spoke.
        const spoke = new Set(executionsFor(jobId).filter((e) => e.placement === 'room').map((e) => e.node_id));
        for (const n of nodeRuns) {
          const last = executionsFor(jobId).filter((e) => e.node_id === n.id && e.placement === 'room').at(-1);
          Object.assign(n, spoke.has(n.id) ? { status: 'succeeded', result: last?.result || null, execution_id: last?.execution_id, session_id: last?.session_id } : { status: 'skipped' });
          if (spoke.has(n.id)) finishNodeTiming(n);
        }
        appendTranscriptEvent(jobId, starter.id, { kind: 'result', role: 'assistant', content: done.result, milestone: true });
        return { nodeRuns, result: done.result };
      }
      if (!result.ok) return fail(`${starter.name}: ${result.error}`, result.category);
      const notes = drainRoomInbox(jobId, starter.id);
      if (notes) { prompt = notes; idleTurns = 0; continue; }
      idleTurns += 1;
      if (idleTurns > 2) return fail(`${starter.name} ended ${idleTurns} turns in a row without completing the job or getting new messages.`, 'room_stalled');
      appendJobEvent(jobId, 'node.nudged', { nodeId: starter.id, payload: { placement: 'room' } });
      prompt = ROOM_NUDGE;
    }
    return fail(`The room used its ${ROOM_MAX_STARTER_TURNS} turns for ${starter.name} without completing the job.`, 'room_turn_limit');
  } finally {
    roomStates.delete(jobId);
  }
}

// ---- Queen-led (modes 'led' / 'led-direct'): see src/led.js for the model. ----------
function ledView(jobId) {
  const held = roomStates.get(jobId)?.led?.held;
  return held ? { awaiting_queen: { worker: held.worker, report: held.report, since: held.at } } : {};
}
const LED_HOLD_MS = (() => { const v = Number(process.env.QUEEN_LED_HOLD_TIMEOUT_MS ?? LED_HOLD_TIMEOUT_MS); return Number.isFinite(v) && v > 0 ? v : LED_HOLD_TIMEOUT_MS; })();
// Closing is the Queen's decision: `queenctl close` (service token only).
function ledClose(jobId, { result, blocked } = {}) {
  const row = jobSelect.get(jobId); const state = roomStates.get(jobId);
  if (!row || !isLedMode(row.mode)) return { status: 409, error: 'This job is not Queen-led.' };
  if (row.status !== 'running' || !state?.led) return { status: 409, error: 'The job is not running.' };
  if (state.stack.length) return { status: 409, error: 'A worker is still answering; wait for its reply before closing.' };
  if (!state.led.held) return { status: 409, error: 'The first worker has not reported yet.' };
  if (result !== undefined && (typeof result !== 'string' || result.length > ROOM_MESSAGE_LIMIT)) return { status: 400, error: 'result must be text.' };
  state.led.closed = { result: (typeof result === 'string' && result.trim()) ? result.trim() : state.led.held.report, blocked: Boolean(blocked) };
  return { status: 200, closing: true };
}
async function runLed(jobId, row, chain, nodeRuns, beforeInput) {
  const state = createRoomState(); state.led = { held: null, closed: null, touched: Date.now() };
  roomStates.set(jobId, state);
  try {
    const roster = roomRoster(row); const starter = roster[0];
    const jobDir = path.join(dataDir, 'jobs', jobId);
    await writeAgyRoomHook(jobDir);
    const fail = (error, errorCategory) => { stopJobFromNode(jobId, chain[0], nodeRuns, 0, { error, errorCategory }); return null; };
    let prompt = buildLedBrief({ worker: starter, roster, workOrder: row.work_order, workOrderPath: path.join(jobDir, 'snapshot', 'work-order.md'), jobId, direct: row.mode === 'led-direct', starter: true });
    if (beforeInput?.handoff) prompt += `\n\n## Before-run report\n\n${beforeInput.handoff}`;
    nodeRuns[0] = { ...nodeRuns[0], status: 'running', started_at: nodeRuns[0].started_at || new Date().toISOString() };
    updateJob(jobId, { node_runs_json: JSON.stringify(nodeRuns) });
    let turn = await runRoomTurn(jobId, row, starter, prompt, { depth: 0, limitMs: 0 });
    if (jobSelect.get(jobId)?.status !== 'running') return null;
    const blocked = roomCompletion(jobId);
    if (blocked?.status === 'blocked') { nodeRuns[0].result = blocked.result; return fail(scrubOpaqueTokens(`${starter.name} reported that it could not complete the work: ${blocked.result}`), 'worker_blocked'); }
    if (!turn.ok && /without a final message/.test(turn.error || '')) turn = await runRoomTurn(jobId, row, starter, LED_NUDGE, { depth: 0, limitMs: 0 });
    if (jobSelect.get(jobId)?.status !== 'running') return null;
    if (!turn.ok) return fail(`${starter.name}: ${turn.error}`, turn.category);
    // The report goes to the Queen and the job stays open for her replies until she closes it.
    state.led.held = { worker: starter.id, report: turn.text, at: new Date().toISOString() };
    state.led.touched = Date.now();
    updateJob(jobId, { activity: 'Waiting for the Queen' });
    appendJobEvent(jobId, 'led.reported', { nodeId: starter.id, payload: { chars: turn.text.length } });
    while (!state.led.closed) {
      if (jobSelect.get(jobId)?.status !== 'running') return null;
      if (!state.stack.length && Date.now() - state.led.touched > LED_HOLD_MS) { state.led.closed = { result: state.led.held.report, blocked: false, timedOut: true }; appendJobEvent(jobId, 'led.timeout', {}); break; }
      await new Promise((r) => setTimeout(r, 300));
    }
    const closed = state.led.closed;
    if (closed.blocked) return fail(scrubOpaqueTokens(`The Queen closed the job as not done: ${closed.result}`), 'worker_blocked');
    const spoke = new Set(executionsFor(jobId).filter((e) => e.placement === 'room').map((e) => e.node_id));
    for (const n of nodeRuns) {
      const last = executionsFor(jobId).filter((e) => e.node_id === n.id && e.placement === 'room').at(-1);
      Object.assign(n, spoke.has(n.id) ? { status: 'succeeded', result: last?.result || null, execution_id: last?.execution_id, session_id: last?.session_id } : { status: 'skipped' });
      if (spoke.has(n.id)) finishNodeTiming(n);
    }
    appendTranscriptEvent(jobId, starter.id, { kind: 'result', role: 'assistant', content: closed.result, milestone: true });
    return { nodeRuns, result: closed.result };
  } finally {
    roomStates.delete(jobId);
  }
}

// ---- Chain + talk-back (mode 'talkback'): see src/talkback.js for the model. ---------
// Steps run in chain order as room turns (placement 'talkback', depth 0), so workers can
// use the room broker while they work. A step's result is its final message.
async function runTalkback(jobId, row, chain, nodeRuns, beforeInput) {
  roomStates.set(jobId, createRoomState());
  try {
    const roster = roomRoster(row);
    const jobDir = path.join(dataDir, 'jobs', jobId);
    const workOrderPath = path.join(jobDir, 'snapshot', 'work-order.md');
    const loop = parseJson(row.loop_snapshot_json);
    let loopState = parseJson(jobSelect.get(jobId)?.loop_state_json);
    await writeAgyRoomHook(jobDir);
    const running = () => jobSelect.get(jobId)?.status === 'running';
    const hasSession = (id) => executionsFor(jobId).some((e) => e.node_id === id && e.session_id);
    let pass = 1, repair = null, previous = null, result = null;
    for (let i = 0; i < chain.length; i += 1) {
      if (!running()) return null;
      const worker = chain[i];
      const fail = (error, errorCategory) => { stopJobFromNode(jobId, worker, nodeRuns, i, { error, errorCategory }); return null; };
      const inBody = Boolean(loop) && i >= loop.target_index && i <= loop.source_index;
      const isEvaluator = Boolean(loop) && i === loop.source_index;
      if (inBody && pass > 1 && !hasSession(worker.id)) return fail('Worker session is unavailable; repair step was not started.', 'session_unavailable');
      try { await assertSkillsReadable(jobId, worker); } catch (error) { return fail(error.message, 'contract_violation'); }
      const prompt = buildStepPrompt({ worker, position: i + 1, total: chain.length, next: roster[i + 1] || null,
        brief: hasSession(worker.id) ? '' : buildTalkbackBrief({ worker, roster, workOrder: row.work_order, workOrderPath, jobId, loop }),
        beforeReport: i === 0 && pass === 1 ? beforeInput?.handoff : null,
        repair: inBody && i === loop.target_index ? repair : null, previous,
        loopPass: inBody ? { pass, max_passes: loop.max_passes } : null,
        notes: drainRoomInbox(jobId, worker.id),
        evaluator: isEvaluator ? { pass, max_passes: loop.max_passes, criteria: loop.criteria, target: loop.target } : null });
      nodeRuns[i] = { ...nodeRuns[i], status: 'running', result: null, handoff: null, error: null, error_category: null, finished_at: null, duration_ms: null, pass: inBody ? pass : 1, started_at: new Date().toISOString() };
      updateJob(jobId, { node_runs_json: JSON.stringify(nodeRuns) });
      const stepTurn = (text) => runRoomTurn(jobId, row, worker, text, { depth: 0, limitMs: 0, placement: 'talkback', pass: nodeRuns[i].pass });
      let turn = await stepTurn(prompt);
      // Process failures unrelated to the work are rerun like a chain worker's, in the
      // captured session when there is one; never once a decision or block was staged.
      for (let retries = 1; !turn.ok && retries <= workerRetries && rerunnableFailure(turn.cause) && running()
        && !controlsFor(jobId, turn.executionId).length && roomCompletion(jobId)?.status !== 'blocked'; retries += 1) {
        nodeRuns[i].retries = retries;
        appendJobEvent(jobId, 'node.retried', { nodeId: worker.id, payload: { execution_id: turn.executionId, attempt: retries, error_category: turn.category } });
        appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: `Worker attempt failed (${turn.category}); rerunning automatically (${retries} of ${workerRetries}).`, milestone: true, execution_id: turn.executionId });
        if (workerRetryDelayMs) await new Promise((resolve) => setTimeout(resolve, workerRetryDelayMs));
        if (!running()) return null;
        turn = await stepTurn(hasSession(worker.id) ? STEP_RETRY_NOTE : `${STEP_RETRY_NOTE}\n\n${prompt}`);
      }
      const decisionOf = (t) => { try { return loopDecision({}, controlsFor(jobId, t.executionId)); } catch { return null; } };
      const textMissing = (t) => !t.ok && /without a final message/.test(t.error || '');
      // One reminder in the same session when the step ends without its result.
      if (running() && roomCompletion(jobId)?.status !== 'blocked' && hasSession(worker.id)
        && (isEvaluator ? !decisionOf(turn) && (turn.ok || textMissing(turn)) : textMissing(turn))) {
        appendJobEvent(jobId, 'node.nudged', { nodeId: worker.id, payload: { placement: 'talkback', execution_id: turn.executionId } });
        turn = await runRoomTurn(jobId, row, worker, isEvaluator ? EVALUATOR_NUDGE : STEP_NUDGE, { depth: 0, limitMs: 0, placement: 'talkback', pass: nodeRuns[i].pass });
      }
      if (!running()) return null;
      const last = executionsFor(jobId).find((e) => e.execution_id === turn.executionId);
      Object.assign(nodeRuns[i], { execution_id: turn.executionId, session_id: last?.session_id || null });
      const blocked = roomCompletion(jobId);
      if (blocked?.status === 'blocked') { nodeRuns[i].result = blocked.result; return fail(scrubOpaqueTokens(`${worker.name} reported that it could not complete the work: ${blocked.result}`), 'worker_blocked'); }
      const decision = isEvaluator ? decisionOf(turn) : null;
      if (isEvaluator && !decision) return fail(turn.ok || textMissing(turn) ? `${worker.name} did not decide: it must run queenctl loop complete or queenctl loop repair.` : `${worker.name}: ${turn.error}`, turn.ok || textMissing(turn) ? 'loop_decision_invalid' : turn.category);
      if (!isEvaluator && !turn.ok) return fail(`${worker.name}: ${turn.error}`, textMissing(turn) ? 'handoff_missing' : turn.category);
      // The last worker may finish with queenctl complete; its summary is the result.
      const finished = controlsFor(jobId, turn.executionId).find((c) => c.kind === 'finish' && c.status === 'completed')?.result;
      const text = finished || (turn.ok ? turn.text : decision?.evidence || decision?.feedback || '');
      Object.assign(nodeRuns[i], { status: 'succeeded', result: text });
      finishNodeTiming(nodeRuns[i]);
      updateJob(jobId, { activity: `${worker.name} completed`, node_runs_json: JSON.stringify(nodeRuns) });
      if (decision) {
        let checks = { status: 'passed', results: [] };
        if (decision.decision === 'complete') checks = await runAcceptanceChecks(jobId, row.project_root || canonicalProjectRoot, loop.acceptance_checks, nodeRuns.slice(loop.target_index, loop.source_index + 1), { loop: true });
        if (!running()) return null;
        loopState = { ...loopState, pass, rounds: [...(loopState?.rounds || []), { pass, evaluator_execution_id: turn.executionId, ...decision, check_status: checks?.status, check_results: checks?.results || [] }], latest_findings: decision.feedback || decision.evidence };
        if (checks?.status === 'unknown') {
          loopState = { ...loopState, status: 'failed', latest_findings: checks.results.filter((r) => r.status !== 'passed').map((r) => r.evidence).join('\n') };
          updateJob(jobId, { loop_state_json: JSON.stringify(loopState) });
          return fail('Loop acceptance checks are unknown; evaluation cannot safely continue.', 'loop_checks_unknown');
        }
        if (decision.decision === 'repeat' || checks?.status === 'failed') {
          const feedback = decision.feedback || `Machine acceptance checks failed:\n${checks.results.filter((r) => r.status !== 'passed').map((r) => r.evidence).join('\n')}`;
          loopState.latest_findings = feedback;
          if (pass >= loop.max_passes) {
            loopState.status = 'failed'; updateJob(jobId, { loop_state_json: JSON.stringify(loopState) });
            return fail(`Repair loop exhausted ${loop.max_passes} total passes. Latest findings: ${feedback}`, 'loop_exhausted');
          }
          repair = { from: worker.id, feedback };
          pass += 1; loopState.pass = pass; loopState.status = 'running';
          updateJob(jobId, { loop_state_json: JSON.stringify(loopState), node_runs_json: JSON.stringify(nodeRuns) });
          appendJobEvent(jobId, 'loop.repeated', { nodeId: worker.id, payload: { execution_id: turn.executionId, pass } });
          i = loop.target_index - 1;
          continue;
        }
        loopState.status = 'accepted'; updateJob(jobId, { loop_state_json: JSON.stringify(loopState) });
        appendJobEvent(jobId, 'loop.accepted', { nodeId: worker.id, payload: { execution_id: turn.executionId, pass } });
      }
      previous = { from: worker.id, text: clipStepMessage(text) };
      result = text;
    }
    return { nodeRuns, result };
  } finally {
    roomStates.delete(jobId);
  }
}

async function assertSkillsReadable(jobId, worker) {
  for (const skill of Array.isArray(worker.skills) ? worker.skills : []) {
    const skillId = typeof skill === 'string' ? skill : (skill.id || '');
    const checkPath = skill.snapshotPath || (skillId ? path.join(dataDir, 'jobs', jobId, 'snapshot', 'skills', skillId, 'SKILL.md') : null);
    if (!checkPath) throw new Error(`Worker '${worker.name}' has invalid skill assignment.`);
    try { await access(checkPath, fsConstants.R_OK); }
    catch { throw new Error(`Assigned skill '${skill.name || skill.id || skill}' path cannot be read: ${checkPath}`); }
  }
}

async function runJobOwned(jobId, claimedRoot) {
  let row = jobSelect.get(jobId);
  if (!row || row.status !== 'queued') return;
  // A queued-cancel may have landed after tryDispatch reserved the slot but
  // before we started: the DB status is the arbiter. Anything but queued
  // here means cancel won — release via the dispatcher's finally, start nothing.
  if (isTerminalStatus(row.status)) return;
  const jobProjectRoot = row.project_root || canonicalProjectRoot;
  if (claimedRoot && claimedRoot !== jobProjectRoot) return;

  let chain;
  if (row.chain_snapshot_json) {
    try { chain = JSON.parse(row.chain_snapshot_json); } catch {}
  }
  if (!Array.isArray(chain) || chain.length === 0) {
    updateJob(jobId, { status: 'failed', error: 'This job has no stored worker chain (it predates workflows) and cannot run.', activity: 'Cannot start' }, { immediate: true });
    releaseJobState(jobId);
    return;
  }

  let nodeRuns = chain.map((w) => {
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
  });

  const beforeWorker=parseJson(row.before_run_snapshot_json);
  // Atomic queued -> running gate against a concurrent cancel. Only the
  // winner proceeds; the loser is a no-op (cancel) or abort (dispatch).
  const startResult = db.prepare(
    "UPDATE jobs SET status = 'running', activity = ?, node_runs_json = ?, updated_at = ? WHERE job_id = ? AND status = 'queued'"
  ).run(
    `Starting ${beforeWorker?.name || chain[0].name}`,
    JSON.stringify(nodeRuns),
    new Date().toISOString(),
    jobId
  );
  if (startResult.changes !== 1) return;
  appendJobEvent(jobId, 'job.started', { payload: { node_ids: chain.map((w) => w.id) } });
  broadcastJob(jobSelect.get(jobId), 'job-updated', { immediate: true });

  const beforeInput=beforeWorker ? await runBeforeRun(jobId,beforeWorker,row.work_order,jobProjectRoot) : null;
  if(jobSelect.get(jobId)?.status !== 'running' || (beforeWorker && !beforeInput)) return;
  let currentHandoff = null, roomResult = null;
  const loop=parseJson(row.loop_snapshot_json);
  let loopState=parseJson(row.loop_state_json);
  let pass=1,repair=null;
  if(loopState) updateJob(jobId,{loop_state_json:JSON.stringify({...loopState,status:'running'})});

  if (isTalkMode(row.mode)) {
    const outcome = await (row.mode === 'room' ? runRoom : isLedMode(row.mode) ? runLed : runTalkback)(jobId, row, chain, nodeRuns, beforeInput);
    if (!outcome || jobSelect.get(jobId)?.status !== 'running') return;
    nodeRuns = outcome.nodeRuns; roomResult = outcome.result;
    updateJob(jobId, { node_runs_json: JSON.stringify(nodeRuns), active_execution_id: null });
  } else for (let i = 0; i < chain.length; i++) {
    const worker = chain[i];
    const isFinal = (i === chain.length - 1);

    // A cancel (or shutdown interrupt) may have landed between nodes: never
    // start later nodes once the job is no longer running.
    const gate = jobSelect.get(jobId);
    if (!gate || gate.status !== 'running') return;

    const history=executionsFor(jobId), prior=history.filter(e=>e.node_id === worker.id && e.session_id).at(-1);
    const inBody=loop && i >= loop.target_index && i <= loop.source_index;
    const resumeSessionId=inBody && pass > 1 ? prior?.session_id : null;
    const executionId=randomUUID();
    nodeRuns[i]={...nodeRuns[i],execution_id:executionId,node_id:worker.id,sequence:history.length+1,pass:inBody ? pass : 1,
      status:'running',result:null,handoff:null,error:null,error_category:null,finished_at:null,duration_ms:null,
      paths:null,inputs:[],input_refs:[],prompt_path:null,
      session_id:null,resumed_from_session_id:resumeSessionId,started_at:new Date().toISOString()};
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO node_executions VALUES(?,?,?,?,?)').run(executionId,jobId,worker.id,history.length+1,JSON.stringify(nodeRuns[i]));
      db.prepare('UPDATE jobs SET active_execution_id = ?, node_runs_json = ? WHERE job_id = ?').run(executionId,JSON.stringify(nodeRuns),jobId);
      db.exec('COMMIT');
    } catch(error) {db.exec('ROLLBACK');throw error;}
    if(inBody && pass > 1 && !resumeSessionId) {stopJobFromNode(jobId,worker,nodeRuns,i,{error:'Worker session is unavailable; repair execution was not started.',errorCategory:'session_unavailable'});return;}

    appendJobEvent(jobId, 'node.started', {
      nodeId: worker.id,
      payload: { adapter: worker.type, model: worker.model,execution_id:executionId,pass:nodeRuns[i].pass },
    });
    updateJob(jobId, {
      activity: `Running ${worker.name}`,
      node_runs_json: JSON.stringify(nodeRuns),
    });
    appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: `Started ${worker.name}.` });

    let prompt;
    let rawResult;
    const handoffEnabled = worker.handoff_enabled !== false;
    try {
      await assertSkillsReadable(jobId, worker);

      const inputs=executionInputs(jobId,worker,i,chain,loop,repair);
      if(beforeInput && i === 0 && pass === 1) inputs.unshift(beforeInput);
      const context=await prepareExecutionContext({dataDir,jobId,executionId,worker,workOrder:row.work_order,inputs,
       projectRoot:jobProjectRoot,reference:workspaceReference(row),position:i+1,totalWorkers:chain.length,nextWorkerName:chain[i+1]?.name,resumed:Boolean(resumeSessionId),
       loop:inBody ? {...loop,pass,is_evaluator:i === loop.source_index,guidance:i === loop.source_index ? EVALUATOR_GUIDANCE : ''} : null});
      if(jobSelect.get(jobId)?.status !== 'running') return;
      prompt=context.prompt;
      nodeRuns[i].inputs=context.inputs.map(({handoff,...ref})=>ref);
      nodeRuns[i].input_refs=nodeRuns[i].inputs;nodeRuns[i].paths=context.paths;nodeRuns[i].prompt_path=context.paths.prompt;
      persistExecution(jobId,nodeRuns[i]);

      const workerEnv = {
        ...prependPath(process.env, workerBinDir),
        ...context.env,
        QUEEN_JOB_ID: jobId,
        QUEEN_NODE_ID: worker.id,
        QUEEN_TOKEN: workerToken(jobId),
        QUEEN_URL: `http://${host}:${port}`,
      };

      const onActivity = (signal) => {
        if(jobSelect.get(jobId)?.status !== 'running') return;
        const described = {...describeSignal(jobId,worker.id,signal),execution_id:executionId};
        updateJob(jobId, { activity: `${worker.name}: ${described.display}`.slice(0, 300) });
        maybePersistActivity(jobId, worker.id, described);
      };
      const onDiagnostic = (signal) => {
        if(jobSelect.get(jobId)?.status !== 'running') return;
        const described = {...describeSignal(jobId,worker.id,signal),execution_id:executionId};
        if (described.kind) persistDiagnostic(jobId, worker.id, described);
      };
      const invoke = (invokePrompt, invokeSessionId) => runAdapterWorker(worker.type, {
        command: getAdapterCommand(worker.type),
        cwd: jobProjectRoot,
        model: worker.model,
        effort: worker.effort || '',
        variant: worker.variant || '',
        prompt: invokePrompt,
        resumeSessionId: invokeSessionId,
        getRecordedResult: () => recordedWorkerResult(jobId,executionId,loop?.source === worker.id),
        stderrPath: context.paths.stderr,
        onSession: ({sessionId}) => { nodeRuns[i].session_id=sessionId;persistExecution(jobId,nodeRuns[i]); },
        onUsage: usageRecorder(jobId, nodeRuns[i]),
        schemaPath: workerSchemaPath,
        timeoutMs: printTimeoutMs,
        timeoutLabel: printTimeout,
        onActivity,
        onDiagnostic,
        onTranscript: (event) => appendTranscriptEvent(jobId,worker.id,{...event,execution_id:executionId}),
        onSpawn: (child) => trackChild(jobId,worker.id,child,executionId),
        env: workerEnv,
      });
      // One same-session reminder when a worker finishes cleanly but never
      // delivers its report: finished work should not be discarded over a
      // missed final command. Process failures, time limits, and session
      // errors are never retried, and a fresh session is never substituted.
      const isEvaluator = Boolean(loop) && i === loop.source_index;
      const reportMissing = (result) => {
        if (controlsFor(jobId, executionId).length) return false;
        if (isEvaluator) return !result?.loop;
        if (!isFinal && handoffEnabled) return !(typeof result?.handoff === 'string' && result.handoff.trim());
        return !result;
      };
      // Automatic rerun of a worker whose process failed for a reason unrelated
      // to its judgement (nonzero exit, provider/transient error, malformed
      // stream, stall). It continues the captured native session when one
      // exists, so the worker keeps its context and knows what it already
      // changed; with no session yet it starts again from the original prompt.
      // Blocked reports, full time limits, session errors, and cancels are
      // never rerun.
      const attempt = async (attemptPrompt, attemptSessionId) => {
        for (;;) {
          try { return await invoke(attemptPrompt, attemptSessionId); }
          catch (error) {
            const category = error?.code || classifyError(String(error?.message || ''));
            const rerunnable = rerunnableFailure(error);
            // A report already staged by this execution keeps the existing rule:
            // a process failure after it fails the worker rather than inviting a second decision.
            if (!rerunnable || controlsFor(jobId, executionId).length || (nodeRuns[i].retries || 0) >= workerRetries || jobSelect.get(jobId)?.status !== 'running') throw error;
            untrackChild(jobId, worker.id);
            nodeRuns[i].retries = (nodeRuns[i].retries || 0) + 1;
            persistExecution(jobId, nodeRuns[i]);
            appendJobEvent(jobId, 'node.retried', { nodeId: worker.id, payload: { execution_id: executionId, attempt: nodeRuns[i].retries, error_category: category } });
            appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: `Worker attempt failed (${category}); rerunning automatically (${nodeRuns[i].retries} of ${workerRetries}).`, milestone: true, execution_id: executionId });
            if (workerRetryDelayMs) await new Promise((resolve) => setTimeout(resolve, workerRetryDelayMs));
            if (jobSelect.get(jobId)?.status !== 'running') throw error;
            const note = 'Your previous attempt at this execution stopped before it finished, because of a process or provider failure rather than anything in your work. It may have left partial changes in the target directory. Inspect the current state, continue from where it stopped without redoing finished work, and deliver your report exactly as instructed.';
            const sessionId = nodeRuns[i].session_id;
            attemptPrompt = sessionId ? note : `${note}\n\n${prompt}`;
            attemptSessionId = sessionId || resumeSessionId;
          }
        }
      };
      let contractError = null;
      try { rawResult = await attempt(prompt, resumeSessionId); }
      catch (error) {
        if (error?.exit || error?.code || !REPORT_CONTRACT_ERROR.test(error?.message || '')) throw error;
        contractError = error;
      }
      if ((contractError || reportMissing(rawResult)) && jobSelect.get(jobId)?.status === 'running') {
        const sessionId = nodeRuns[i].session_id;
        if (!sessionId) { if (contractError) throw contractError; }
        else {
          untrackChild(jobId, worker.id);
          const command = isEvaluator
            ? 'either `queenctl handoff "<repair findings>"` to request another pass, or `queenctl loop complete "<evaluation evidence>"` to accept. Submit exactly one'
            : !isFinal && handoffEnabled ? '`queenctl handoff "<summary>"` (or `queenctl handoff -f <report-file>`)'
              : '`queenctl complete "<summary>"` (or `queenctl complete -f <report-file>`)';
          appendJobEvent(jobId, 'node.nudged', { nodeId: worker.id, payload: { execution_id: executionId } });
          appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: 'Worker finished without delivering its report; reminding it once in the same session.', milestone: true, execution_id: executionId });
          rawResult = await attempt(`Your previous turn ended without delivering the required report, so nothing has been recorded and your work would be discarded. Do not redo the work. Deliver the report you already prepared now: run ${command}. If you are blocked, run \`queenctl complete --blocked "<reason>"\`. Wait for a successful receipt, then stop.`, sessionId);
        }
      }
    } catch (error) {
      untrackChild(jobId, worker.id);
      // Cancel/interrupt wins the race: the terminal state is already
      // persisted by cancelJob/shutdown — never overwrite it with a failure.
      const afterCancel = jobSelect.get(jobId);
      if (!afterCancel || afterCancel.status !== 'running') return;
      const message = scrubOpaqueTokens(error?.message || 'Worker process failed.', [worker.model]);
      appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: `Worker failed: ${message}`, milestone: true });
      const errorCategory = error?.code || classifyError(message);
      if (error?.exit && typeof error.exit === 'object') {
        nodeRuns[i].exit = {
          code: Number.isInteger(error.exit.code) ? error.exit.code : null,
          signal: typeof error.exit.signal === 'string' ? error.exit.signal : null,
          timeout: Boolean(error.exit.timedOut),
          stderr_bytes: Number.isInteger(error.exit.stderr_bytes) && error.exit.stderr_bytes >= 0
            ? error.exit.stderr_bytes
            : null,
        };
      } else if (errorCategory === 'timeout') {
        nodeRuns[i].exit = { code: null, signal: null, timeout: true, stderr_bytes: null };
      }
      stopJobFromNode(jobId, worker, nodeRuns, i, { error: message, errorCategory });
      return;
    } finally {
      untrackChild(jobId, worker.id);
    }

    // If a cancel landed while the worker was finishing, the terminal state
    // is already durable — do not record success/failure over it and do not
    // start later nodes.
    const postRun = jobSelect.get(jobId);
    if (!postRun || postRun.status !== 'running') return;

    if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) {
      const err = `${worker.name} returned no structured result.`;
      stopJobFromNode(jobId, worker, nodeRuns, i, { error: err, errorCategory: 'contract_violation' });
      return;
    }

    if (!['completed', 'blocked'].includes(rawResult.status)) {
      const err = scrubOpaqueTokens(`${worker.name} result status was invalid: ${rawResult.status}`);
      stopJobFromNode(jobId, worker, nodeRuns, i, { error: err, errorCategory: 'contract_violation' });
      return;
    }

    if (typeof rawResult.result !== 'string' || !rawResult.result.trim()) {
      const err = `${worker.name} did not return a valid result message.`;
      stopJobFromNode(jobId, worker, nodeRuns, i, { error: err, errorCategory: 'contract_violation' });
      return;
    }

    appendTranscriptEvent(jobId, worker.id, { kind: 'result', role: 'assistant', content: rawResult.result, milestone: true });
    if (typeof rawResult.handoff === 'string' && rawResult.handoff.trim()) {
      appendTranscriptEvent(jobId, worker.id, { kind: 'handoff', role: 'assistant', content: rawResult.handoff, milestone: true });
    }

    if (rawResult.status === 'blocked') {
      const reason = scrubOpaqueTokens(`${worker.name} reported that it could not complete the work: ${rawResult.result}`);
      nodeRuns[i].result = rawResult.result;
      appendTranscriptEvent(jobId, worker.id, { kind: 'status', role: 'status', content: 'Worker reported that it is blocked.', milestone: true });
      stopJobFromNode(jobId, worker, nodeRuns, i, {
        error: reason,
        errorCategory: 'worker_blocked',
        activitySuffix: 'blocked',
        eventType: 'node.blocked',
      });
      return;
    }

    const controls=controlsFor(jobId,executionId);
    const cliHandoff=controls.filter(c=>c.kind === 'handoff').at(-1)?.handoff;
    let decision=null;
    if(rawResult.loop != null && (!loop || i !== loop.source_index)) {stopJobFromNode(jobId,worker,nodeRuns,i,{error:'Only the loop evaluator can return a loop decision.',errorCategory:'loop_decision_invalid'});return;}
    if(inBody && !nodeRuns[i].session_id) {stopJobFromNode(jobId,worker,nodeRuns,i,{error:'Native worker session is unavailable; loop cannot continue.',errorCategory:'session_unavailable'});return;}
    if(loop && i === loop.source_index) {
     try { decision=loopDecision(rawResult,controls); }
     catch(error) {stopJobFromNode(jobId,worker,nodeRuns,i,{error:error.message,errorCategory:'loop_decision_invalid'});return;}
    }
    const resolvedHandoff=(decision?.decision === 'repeat' ? decision.feedback : cliHandoff) || (typeof rawResult.handoff === 'string' && rawResult.handoff.trim() ? rawResult.handoff.trim() : null);

    if (!handoffEnabled) {
      // This worker was never asked to generate a handoff. Record what it
      // volunteered (if anything) but never forward it: the next worker
      // starts from the work order alone.
      currentHandoff = null;
    } else if (!isFinal && !decision) {
      if (!resolvedHandoff) {
        const err = `${worker.name} did not produce a valid handoff for the next worker.`;
        nodeRuns[i].result = rawResult.result;
        stopJobFromNode(jobId, worker, nodeRuns, i, { error: err, errorCategory: 'handoff_missing' });
        return;
      }
      if (resolvedHandoff.length > 20_000) {
        const err = `${worker.name} handoff exceeds the 20,000 character limit.`;
        nodeRuns[i].result = rawResult.result;
        stopJobFromNode(jobId, worker, nodeRuns, i, { error: err, errorCategory: 'handoff_missing' });
        return;
      }
      currentHandoff = resolvedHandoff;
    } else {
      currentHandoff = resolvedHandoff;
    }

    try {nodeRuns[i].paths=await publishExecutionOutputs({dataDir,jobId,executionId,projectRoot:jobProjectRoot,result:rawResult.result,handoff:resolvedHandoff});}
    catch(error) {stopJobFromNode(jobId,worker,nodeRuns,i,{error:error.message,errorCategory:'artifact_publish_failed'});return;}
    if(jobSelect.get(jobId)?.status !== 'running') return;
    nodeRuns[i].status = 'succeeded';
    nodeRuns[i].result = rawResult.result;
    nodeRuns[i].handoff = resolvedHandoff;
    nodeRuns[i].error = null;
    nodeRuns[i].error_category = null;
    finishNodeTiming(nodeRuns[i]);
    if (resolvedHandoff && !(typeof cliHandoff === 'string' && cliHandoff.trim())) {
      appendJobEvent(jobId, 'node.handoff_recorded', {
        nodeId: worker.id,
        payload: { via: 'result', length: resolvedHandoff.length },
      });
    }
    appendJobEvent(jobId, 'node.completed', {
      nodeId: worker.id,
      payload: {
        duration_ms: nodeRuns[i].duration_ms,
        handoff_present: Boolean(resolvedHandoff),
      },
    });

    updateJob(jobId, {
      activity: `${worker.name} completed`,
      node_runs_json: JSON.stringify(nodeRuns),
    });
    if(decision) {
     let checks={status:'passed',results:[]};
     if(decision.decision === 'complete') checks=await runAcceptanceChecks(jobId,jobProjectRoot,loop.acceptance_checks,nodeRuns.slice(loop.target_index,loop.source_index+1),{loop:true});
     if(jobSelect.get(jobId)?.status !== 'running') return;
     const round={pass,evaluator_execution_id:executionId,...decision,check_status:checks?.status,check_results:checks?.results || []};
     loopState={...loopState,pass,rounds:[...loopState.rounds,round],latest_findings:decision.feedback || decision.evidence};
     if(checks?.status === 'unknown') {
      loopState.latest_findings=checks.results.filter(r=>r.status !== 'passed').map(r=>r.evidence).join('\n');
      loopState.status='failed';updateJob(jobId,{loop_state_json:JSON.stringify(loopState)});
      stopJobFromNode(jobId,worker,nodeRuns,i,{error:'Loop acceptance checks are unknown; evaluation cannot safely continue.',errorCategory:'loop_checks_unknown'});return;
     }
     if(decision.decision === 'repeat' || checks?.status === 'failed') {
      let feedback=decision.feedback || `Machine acceptance checks failed:\n${checks.results.filter(r=>r.status !== 'passed').map(r=>r.evidence).join('\n')}`;
      loopState.latest_findings=feedback;
      if(pass >= loop.max_passes) {loopState.status='failed';updateJob(jobId,{loop_state_json:JSON.stringify(loopState)});stopJobFromNode(jobId,worker,nodeRuns,i,{error:`Repair loop exhausted ${loop.max_passes} total passes. Latest findings: ${feedback}`,errorCategory:'loop_exhausted'});return;}
      if(chain.slice(loop.target_index,loop.source_index+1).some(w=>!executionsFor(jobId).some(e=>e.node_id === w.id && e.session_id))) {stopJobFromNode(jobId,worker,nodeRuns,i,{error:'Repair sessions are unavailable.',errorCategory:'session_unavailable'});return;}
      const feedbackPath=path.join(nodeRuns[i].paths.execution,'repair-feedback.md');await writeFile(feedbackPath,feedback,{mode:0o600});
      if(jobSelect.get(jobId)?.status !== 'running') return;
      repair={execution_id:executionId,node_id:worker.id,name:worker.name,purpose:'repair feedback',handoff:feedback,path:feedbackPath};
      pass++;loopState.pass=pass;loopState.status='running';
      updateJob(jobId,{loop_state_json:JSON.stringify(loopState),active_execution_id:null,node_runs_json:JSON.stringify(nodeRuns)});
      appendJobEvent(jobId,'loop.repeated',{nodeId:worker.id,payload:{execution_id:executionId,pass}});
      i=loop.target_index-1;continue;
     }
     if(!isFinal && handoffEnabled && (!resolvedHandoff || resolvedHandoff.length > 20000)) {stopJobFromNode(jobId,worker,nodeRuns,i,{error:'Accepted evaluator did not produce a valid handoff for the suffix.',errorCategory:'handoff_missing'});return;}
     loopState.status='accepted';updateJob(jobId,{loop_state_json:JSON.stringify(loopState),active_execution_id:null});
     appendJobEvent(jobId,'loop.accepted',{nodeId:worker.id,payload:{execution_id:executionId,pass}});
    }
  }

  const finalResult = roomResult ?? (nodeRuns[nodeRuns.length - 1]?.result || null);
  // Load acceptance checks from snapshot
  let acceptanceChecks = [];
  if (row?.acceptance_checks_json) {
    try { acceptanceChecks = JSON.parse(row.acceptance_checks_json); } catch {}
  }

  // Run acceptance checks BEFORE marking job as succeeded
  // This ensures wait/status observe a coherent final state
  if (acceptanceChecks.length > 0) {
    await runAcceptanceChecks(jobId, jobProjectRoot, acceptanceChecks, nodeRuns);
  }

  // Check if job was canceled/interrupted during acceptance verification
  const postAcceptance = jobSelect.get(jobId);
  if (!postAcceptance || postAcceptance.status !== 'running') {
    // Job was canceled or interrupted during acceptance; don't overwrite
    return;
  }

  if(acceptanceChecks.length && postAcceptance.acceptance_status !== 'passed') {
    const message=`Required acceptance checks ${postAcceptance.acceptance_status}. Inspect acceptance results for evidence.`;
    appendJobEvent(jobId,'job.finished',{payload:{status:'failed',error_category:'acceptance_'+postAcceptance.acceptance_status}});
    updateJob(jobId,{status:'failed',error:message,activity:'Acceptance checks did not pass',result_json:JSON.stringify(finalResult),node_runs_json:JSON.stringify(nodeRuns)},{immediate:true});releaseJobState(jobId);return;
  }
  // --- Slice 08: after main success, advance count once and run due workers.
  const afterSnapshot = parseAfterRunSnapshot(jobSelect.get(jobId));
  const workflowIdForCount = jobSelect.get(jobId)?.workflow_id || row.workflow_id || null;
  if (!workflowIdForCount || afterSnapshot.length === 0) {
    appendJobEvent(jobId, 'job.finished', { payload: { status: 'succeeded' } });
    updateJob(jobId, {
      status: 'succeeded',
      activity: 'Workflow completed',
      result_json: JSON.stringify(finalResult),
      error: null,
      node_runs_json: JSON.stringify(nodeRuns),
    }, { immediate: true });
    releaseJobState(jobId);
    return;
  }

  // Count advancement and the job due-state record commit atomically: a crash
  // can never leave a counted main success without a visible after-run record
  // (or vice versa). A restart with no record therefore implies the count was
  // NOT advanced (transaction rolled back) and `interrupted` is correct; a
  // restart with a record finalizes `succeeded` + `uncertain`, never a replay.
  const { count: successCount, plans, afterRuns } = commitAfterRunCountAndDueState(jobId, workflowIdForCount, jobProjectRoot, afterSnapshot, nodeRuns);
  let mutableAfterRuns = afterRuns;

  for (let a = 0; a < plans.length; a += 1) {
    const plan = plans[a];
    if (!plan.due) continue;
    const gate = jobSelect.get(jobId);
    if (!gate || gate.status !== 'running') return;
    const worker = plan.worker;
    mutableAfterRuns[a].status = 'running';
    mutableAfterRuns[a].started_at = new Date().toISOString();
    appendJobEvent(jobId, 'node.started', {
      nodeId: worker.id,
      payload: { adapter: worker.type, model: worker.model, after_run: true, interval: Number(worker.interval) },
    });
    updateJob(jobId, {
      activity: `Running after-run ${worker.name}`,
      after_run_runs_json: JSON.stringify(mutableAfterRuns),
    });
    let rawResult = null;
    try {
      if (Array.isArray(worker.skills)) {
        for (const skill of worker.skills) {
          const skillId = typeof skill === 'string' ? skill : (skill.id || '');
          const checkPath = skill.snapshotPath || (skillId ? path.join(dataDir, 'jobs', jobId, 'snapshot', 'skills', skillId, 'SKILL.md') : null);
          if (!checkPath) throw new Error(`After-run worker '${worker.name}' has invalid skill assignment.`);
          try { await access(checkPath, fsConstants.R_OK); } catch {
            throw new Error(`Assigned skill '${skill.name || skill.id || skill}' path cannot be read: ${checkPath}`);
          }
        }
      }
      const prompt = buildAfterRunPrompt(worker, row.work_order, jobId);
      const workerEnv = {
        ...prependPath(process.env, workerBinDir),
        QUEEN_JOB_ID: jobId,
        QUEEN_NODE_ID: worker.id,
        QUEEN_TOKEN: workerToken(jobId),
        QUEEN_URL: `http://${host}:${port}`,
      };
      const onActivity = (signal) => {
        const described = describeSignal(jobId, worker.id, signal);
        updateJob(jobId, { activity: `${worker.name}: ${described.display}`.slice(0, 300) });
        maybePersistActivity(jobId, worker.id, described);
      };
      const onDiagnostic = (signal) => {
        const described = describeSignal(jobId, worker.id, signal);
        if (described.kind) persistDiagnostic(jobId, worker.id, described);
      };
      rawResult = await runAdapterWorker(worker.type, {
        command: getAdapterCommand(worker.type),
        cwd: jobProjectRoot,
        model: worker.model,
        effort: worker.effort || '',
        variant: worker.variant || '',
        prompt,
        schemaPath: workerSchemaPath,
        timeoutMs: printTimeoutMs,
        timeoutLabel: printTimeout,
        onActivity,
        onDiagnostic,
        onSpawn: (child) => trackChild(jobId, worker.id, child),
        env: workerEnv,
      });
    } catch (error) {
      untrackChild(jobId, worker.id);
      const afterCancel = jobSelect.get(jobId);
      if (!afterCancel || afterCancel.status !== 'running') return;
      const message = scrubOpaqueTokens(error?.message || 'After-run worker process failed.', [worker.model]);
      const errorCategory = classifyError(message);
      if (error?.exit && typeof error.exit === 'object') {
        mutableAfterRuns[a].exit = {
          code: Number.isInteger(error.exit.code) ? error.exit.code : null,
          signal: typeof error.exit.signal === 'string' ? error.exit.signal : null,
          timeout: Boolean(error.exit.timedOut),
          stderr_bytes: Number.isInteger(error.exit.stderr_bytes) && error.exit.stderr_bytes >= 0 ? error.exit.stderr_bytes : null,
        };
      } else if (errorCategory === 'timeout') {
        mutableAfterRuns[a].exit = { code: null, signal: null, timeout: true, stderr_bytes: null };
      }
      mutableAfterRuns[a].status = 'failed';
      mutableAfterRuns[a].finished_at = new Date().toISOString();
      mutableAfterRuns[a].duration_ms = mutableAfterRuns[a].started_at ? Math.max(0, Date.parse(mutableAfterRuns[a].finished_at) - Date.parse(mutableAfterRuns[a].started_at)) : null;
      mutableAfterRuns[a].error = message;
      mutableAfterRuns[a].error_category = errorCategory;
      appendJobEvent(jobId, 'node.failed', {
        nodeId: worker.id,
        payload: { after_run: true, interval: Number(worker.interval), duration_ms: mutableAfterRuns[a].duration_ms, error_category: errorCategory, error: sanitizeUntrustedText(message, MAX_ACTIVITY_CHARS) },
      });
      updateJob(jobId, {
        activity: `After-run ${worker.name} failed (main result kept)`,
        after_run_runs_json: JSON.stringify(mutableAfterRuns),
      });
      continue;
    } finally {
      untrackChild(jobId, worker.id);
    }
    const postRun = jobSelect.get(jobId);
    if (!postRun || postRun.status !== 'running') return;
    if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult) || !['completed', 'blocked'].includes(rawResult.status) || typeof rawResult.result !== 'string' || !rawResult.result.trim()) {
      const err = `${worker.name} did not return a valid result message.`;
      mutableAfterRuns[a].status = 'failed';
      mutableAfterRuns[a].finished_at = new Date().toISOString();
      mutableAfterRuns[a].duration_ms = mutableAfterRuns[a].started_at ? Math.max(0, Date.parse(mutableAfterRuns[a].finished_at) - Date.parse(mutableAfterRuns[a].started_at)) : null;
      mutableAfterRuns[a].error = err;
      mutableAfterRuns[a].error_category = 'contract_violation';
      appendJobEvent(jobId, 'node.failed', {
        nodeId: worker.id,
        payload: { after_run: true, interval: Number(worker.interval), duration_ms: mutableAfterRuns[a].duration_ms, error_category: 'contract_violation', error: sanitizeUntrustedText(err, MAX_ACTIVITY_CHARS) },
      });
      updateJob(jobId, {
        activity: `After-run ${worker.name} failed (main result kept)`,
        after_run_runs_json: JSON.stringify(mutableAfterRuns),
      });
      continue;
    }
    if (rawResult.status === 'blocked') {
      const reason = scrubOpaqueTokens(`${worker.name} reported that it could not complete the work: ${rawResult.result}`);
      mutableAfterRuns[a].status = 'failed';
      mutableAfterRuns[a].result = rawResult.result;
      mutableAfterRuns[a].finished_at = new Date().toISOString();
      mutableAfterRuns[a].duration_ms = mutableAfterRuns[a].started_at ? Math.max(0, Date.parse(mutableAfterRuns[a].finished_at) - Date.parse(mutableAfterRuns[a].started_at)) : null;
      mutableAfterRuns[a].error = reason;
      mutableAfterRuns[a].error_category = 'worker_blocked';
      appendJobEvent(jobId, 'node.blocked', {
        nodeId: worker.id,
        payload: { after_run: true, interval: Number(worker.interval), duration_ms: mutableAfterRuns[a].duration_ms },
      });
      updateJob(jobId, {
        activity: `After-run ${worker.name} blocked (main result kept)`,
        after_run_runs_json: JSON.stringify(mutableAfterRuns),
      });
      continue;
    }
    mutableAfterRuns[a].status = 'succeeded';
    mutableAfterRuns[a].result = rawResult.result;
    mutableAfterRuns[a].error = null;
    mutableAfterRuns[a].error_category = null;
    mutableAfterRuns[a].finished_at = new Date().toISOString();
    mutableAfterRuns[a].duration_ms = mutableAfterRuns[a].started_at ? Math.max(0, Date.parse(mutableAfterRuns[a].finished_at) - Date.parse(mutableAfterRuns[a].started_at)) : null;
    appendJobEvent(jobId, 'node.completed', {
      nodeId: worker.id,
      payload: { after_run: true, interval: Number(worker.interval), duration_ms: mutableAfterRuns[a].duration_ms, handoff_present: false },
    });
    try {
      db.prepare('UPDATE after_run_state SET last_success_count = ?, last_status = ?, last_job_id = ?, updated_at = ? WHERE workflow_id = ? AND project_root = ? AND worker_id = ?')
        .run(successCount, 'succeeded', jobId, new Date().toISOString(), workflowIdForCount, jobProjectRoot, String(worker.id));
    } catch {}
    updateJob(jobId, {
      activity: `After-run ${worker.name} completed`,
      after_run_runs_json: JSON.stringify(mutableAfterRuns),
    });
  }

  const finalGate = jobSelect.get(jobId);
  if (!finalGate || finalGate.status !== 'running') return;
  const warnings = afterRunWarningsFor(mutableAfterRuns);
  appendJobEvent(jobId, 'job.finished', { payload: { status: 'succeeded', after_run_count: successCount, warnings: warnings.length } });
  updateJob(jobId, {
    status: 'succeeded',
    activity: warnings.length > 0 ? `Workflow completed with after-run warning (${warnings.length})` : 'Workflow completed',
    result_json: JSON.stringify(finalResult),
    error: null,
    node_runs_json: JSON.stringify(nodeRuns),
    after_run_runs_json: JSON.stringify(mutableAfterRuns),
  }, { immediate: true });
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
 const locked=pathname.startsWith('/v1/workflows') || pathname === '/v1/gui/workflow' || pathname === '/v1/gui/context' || ((pathname.startsWith('/v1/warehouse/') || pathname === '/v1/gui/jobs') && req.method !== 'GET');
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
    const control = /^\/v1\/jobs\/([^/]+)\/(?:nodes\/[^/]+\/(?:handoff|loop-complete|complete|before-run-decision)|room\/(?:ask|tell|inbox))$/.exec(pathname);
    let ownControl = false;
    try { ownControl = req.method === 'POST' && Boolean(control) && decodeURIComponent(control[1]) === workerJob; } catch {}
    if (req.headers.origin || (req.method !== 'GET' && !ownControl)) {
      return send(res, 403, { error: 'Workers cannot change Queen: workflows, workers, skills, personalities and jobs are managed by the Queen only. Report through handoff or complete for your own job.' });
    }
  } else if (!authorized(req, req.method !== 'GET')) return send(res, 401, { error: 'Queen service authentication required.' });
  if (req.method === 'POST' && pathname === '/v1/workflows/validate') {
    // Dry run of the save-time rules; nothing is written.
    const body = await readJson(req);
    const workflow = body.workflow && typeof body.workflow === 'object' ? body.workflow : body;
    const validation = validateLinearChain(workflow, { modelOptional: true });
    const after = validation.valid
      ? validateAfterRunList(Array.isArray(workflow.after_run) ? workflow.after_run : [], new Set(validation.chain.map((w) => String(w.id))), { modelOptional: true })
      : null;
    if (!validation.valid || !after.valid) return send(res, 200, { valid: false, error: validation.error || after.error });
    const before = validateBeforeRun(workflow.before_run, [...validation.chain, ...after.workers], { modelOptional: true });
    if (!before.valid) return send(res, 200, { valid: false, error: before.error });
    const missing = workersMissingModel({ nodes: validation.chain, after_run: after.workers, before_run: before.worker }).map((w) => w.id);
    const unknown = workersUnknownModel({ nodes: validation.chain, after_run: after.workers, before_run: before.worker }).map((w) => w.id);
    return send(res, 200, {
      valid: true, error: null, chain: validation.chain.map((w) => w.id),
      loop: validation.loop ? { from: validation.loop.source, to: validation.loop.target, max_passes: validation.loop.max_passes } : null,
      ...(before.worker ? { before_run: before.worker.id } : {}), after_run: after.workers.map((w) => w.id), missing_models: missing, unknown_models: unknown, runnable: validation.chain.length > 0 && missing.length === 0,
    });
  }
  if(req.method === 'POST' && pathname === '/v1/workflows/preview') {
   const body=await readJson(req);
   if (body.workflow?.before_run?.id === body.node_id) {
     const before=validateBeforeRun(body.workflow.before_run,[...(body.workflow.nodes || []),...(body.workflow.after_run || [])],{modelOptional:true});
     if(!before.valid) return send(res,400,{error:before.error});
     return send(res,200,{prompt:buildBeforeRunPrompt({worker:before.worker,workOrder:'[unchanged original work order]'})});
   }
   const worker=body.workflow?.nodes?.find(n=>n.id === body.node_id);
   if(!worker) return send(res,400,{error:'Preview worker was not found.'});
   const forward=validateForwardChain({...body.workflow,edges:(body.workflow.edges || []).filter(e=>e.kind !== 'loop')}, { modelOptional: true });
   if(!forward.valid) return send(res,400,{error:forward.error});
   const ordered=forward.chain,edge=body.workflow.edges?.find(e=>e.kind === 'loop');
   const workerIndex=ordered.indexOf(worker),predecessor=ordered[workerIndex-1];
   if(isTalkMode(body.workflow.mode)) {
    // Talk modes: the brief plus, for talk-back, the first-pass step instructions.
    const roster=ordered.map(w=>({...w,summary:roleSummary(w)})),self=roster[workerIndex],workOrder='[unchanged original work order]';
    if(isLedMode(body.workflow.mode)) return send(res,200,{prompt:buildLedBrief({worker:self,roster,workOrder,direct:body.workflow.mode === 'led-direct',starter:workerIndex === 0})});
    if(body.workflow.mode === 'room') return send(res,200,{prompt:buildRoomBrief({worker:self,roster,workOrder,starter:workerIndex === 0,flow:roster.map(w=>w.id).join(' → ')})});
    const loop=edge ? {...edge,max_passes:edge.max_passes ?? 3} : null;
    return send(res,200,{prompt:buildStepPrompt({worker:self,position:workerIndex+1,total:roster.length,next:roster[workerIndex+1] || null,
     brief:buildTalkbackBrief({worker:self,roster,workOrder,loop}),beforeReport:workerIndex === 0 && body.workflow.before_run ? '[before-run report]' : null,
     previous:predecessor ? {from:predecessor.id,text:`[${predecessor.id}'s final message]`} : null,
     evaluator:loop?.source === worker.id ? {pass:1,max_passes:loop.max_passes,criteria:loop.criteria,target:loop.target} : null})});
   }
   const targetIndex=ordered.findIndex(n=>n.id === edge?.target),sourceIndex=ordered.findIndex(n=>n.id === edge?.source);
   const loop=edge && workerIndex >= targetIndex && workerIndex <= sourceIndex ? {...edge,pass:1,is_evaluator:edge.source === worker.id,guidance:edge.source === worker.id ? EVALUATOR_GUIDANCE : ''}:null;
   const previewSources=[...(predecessor && predecessor.handoff_enabled !== false ? [predecessor.id]:[]),...(worker.context_sources || [])];
   const inputs=[...new Set(previewSources)].map(node_id=>({node_id,name:ordered.find(n=>n.id === node_id)?.name,purpose:node_id === predecessor?.id ? 'predecessor':'selected upstream context',path:`[${node_id} handoff path]`}));
   if(workerIndex === 0 && body.workflow.before_run) inputs.unshift({node_id:body.workflow.before_run.id,name:body.workflow.before_run.name,purpose:'before-run handoff',path:'[before-run handoff path]'});
   return send(res,200,{prompt:buildWorkerPrompt({worker,preview:true,inputs,loop,totalWorkers:ordered.length,position:workerIndex+1,nextWorkerName:ordered[workerIndex+1]?.name})});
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
  const transcriptHistoryMatch = /^\/v1\/workflows\/([^/]+)\/nodes\/([^/]+)\/transcripts$/.exec(pathname);
  if (req.method === 'GET' && transcriptHistoryMatch) {
    let workflowId, nodeId;
    try { workflowId = decodeURIComponent(transcriptHistoryMatch[1]); nodeId = decodeURIComponent(transcriptHistoryMatch[2]); }
    catch { return send(res, 400, { error: 'Invalid workflow or node ID.' }); }
    if (!isValidWorkflowId(workflowId) || !isValidWorkerId(nodeId)) return send(res, 400, { error: 'Invalid workflow or node ID.' });
    const historyLimit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get('limit') || 50)) || 50));
    const historyOffset = Math.max(0, Math.floor(Number(url.searchParams.get('offset') || 0)) || 0);
    const history = db.prepare('SELECT job_id, workflow_id, workflow_name, status, created_at, node_runs_json, chain_snapshot_json, before_run_snapshot_json FROM jobs WHERE workflow_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?').all(workflowId, historyLimit + 1, historyOffset);
    const hasMore = history.length > historyLimit;
    const runs = [];
    for (const job of history.slice(0, historyLimit)) {
      let chain = [], nodeRuns = [];
      try { chain = JSON.parse(job.chain_snapshot_json || '[]'); } catch {}
      try { nodeRuns = JSON.parse(job.node_runs_json || '[]'); } catch {}
      const worker = [...chain, parseJson(job.before_run_snapshot_json)].find((entry) => entry?.id === nodeId);
      if (!worker) continue;
      const historyRuns=executionsFor(job.job_id).filter(e=>e.node_id === nodeId);
      for(const run of historyRuns.length ? historyRuns : [nodeRuns.find(entry=>entry.id === nodeId)]) {
      const transcriptCount = db.prepare("SELECT COUNT(*) AS count FROM node_transcripts WHERE job_id = ? AND node_id = ? AND (? IS NULL OR json_extract(event_json,'$.execution_id') = ?)").get(job.job_id,nodeId,run?.execution_id || null,run?.execution_id || null).count;
      runs.push({
        execution_id:run?.execution_id || null,pass:run?.pass || null,
        job_id: job.job_id,
        workflow_id: job.workflow_id,
        workflow_name: job.workflow_name,
        node_id: nodeId,
        name: worker.name || nodeId,
        adapter: worker.type || null,
        model: worker.model || null,
        status: run?.status || 'unavailable',
        created_at: job.created_at,
        job_status: job.status,
        available: transcriptCount > 0,
        result: run?.result == null ? null : redactSecrets(typeof run.result === 'string' ? run.result : JSON.stringify(run.result)).slice(0, MAX_TRANSCRIPT_EVENT_CHARS),
        handoff: run?.handoff == null ? null : redactSecrets(typeof run.handoff === 'string' ? run.handoff : JSON.stringify(run.handoff)).slice(0, MAX_TRANSCRIPT_EVENT_CHARS),
        error: run?.error == null ? null : redactSecrets(String(run.error)).slice(0, 2_000),
      });
    }
    }
    return send(res, 200, { workflow_id: workflowId, node_id: nodeId, runs, limit: historyLimit, offset: historyOffset, next_offset: hasMore ? historyOffset + historyLimit : null, has_more: hasMore });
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
    const worker = [...chain,parseJson(row.before_run_snapshot_json)].find((entry) => entry?.id === nodeId);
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
      workflow_id: row.workflow_id || null,
      workflow_name: row.workflow_name || null,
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
  if (req.method === 'GET' && pathname === '/v1/gui/context') {
    const defaultWorkflow = await getEffectiveWorkflow();
    const listed = await listEffectiveWorkflows();
    return send(res, 200, {
      project_root: canonicalProjectRoot,
      workflow: defaultWorkflow,
      workflows: listed.workflows,
      default_id: listed.defaultId,
      default_workflow_id: listed.defaultId,
      warehouse_skills: await listWarehouseSkills(),
      jobs: listedJobs(),
      dispatcher: describeDispatcher(),
      cli: 'queenctl submit <work-order.md> [--submission-id <id>] [--workflow <name-or-id>] · queenctl wait <job-id>',
    });
  }
  if (req.method === 'GET' && pathname === '/v1/workflows') {
    const listed = await listEffectiveWorkflows();
    return send(res, 200, { workflows: listed.workflows, default_id: listed.defaultId, default_workflow_id: listed.defaultId });
  }
  if (req.method === 'POST' && pathname === '/v1/workflows') {
    const body = await readJson(req);
    const input = body.workflow && typeof body.workflow === 'object' ? body.workflow : body;
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 100) : '';
    if (!isValidWorkflowName(name)) return send(res, 400, { error: 'Workflow name is required (1-100 characters).' });
    const collection = readWorkflowsCollection();
    if (!collection) return send(res, 500, { error: 'Workflow store is unavailable.' });
    if (isWorkflowNameTaken(collection, name)) return send(res, 400, { error: `Workflow name '${name}' is already in use (names are case-insensitive).` });
    let id = typeof input.id === 'string' && input.id.trim() ? input.id.trim().slice(0, 100) : generateWorkflowId(collection);
    if (!isValidWorkflowId(id)) return send(res, 400, { error: `Workflow ID '${input.id}' is invalid. Workflow IDs must contain only letters, numbers, underscores, and hyphens (1-100 characters).` });
    if (findWorkflowRaw(collection, id)) return send(res, 400, { error: `Workflow ID '${id}' is already in use.` });
    const nodes = Array.isArray(input.nodes) ? input.nodes : [];
    const edges = Array.isArray(input.edges) ? input.edges : [];
    const afterRunInput = Array.isArray(input.after_run) ? input.after_run : [];
    const mode = input.mode === undefined ? 'chain' : input.mode;
    const candidate = { id, name, nodes, edges, mode };
    const validation = validateLinearChain(candidate, { modelOptional: true });
    if (!validation.valid) return send(res, 400, { error: validation.error });
    const chainIds = new Set(validation.chain.map((w) => String(w.id)));
    const afterValidation = validateAfterRunList(afterRunInput, chainIds, { modelOptional: true });
    if (!afterValidation.valid) return send(res, 400, { error: afterValidation.error });
    const before = validateBeforeRun(input.before_run, [...nodes, ...afterValidation.workers], { modelOptional: true });
    if (!before.valid) return send(res, 400, { error: before.error });
    const savedBeforeRun = await saveBeforeRun(id, before.worker);
    const savedNodes = await saveWorkflowNodesToManifests(id, nodes);
    const savedAfterRun = await saveAfterRunToManifests(id, afterValidation.workers);
    const savedEdges = edges.map(savedEdge);
    const saved = { id, name, version: 1, active: true, mode, nodes: savedNodes, edges: savedEdges, before_run: savedBeforeRun, after_run: savedAfterRun };
    collection.workflows.push(saved);
    writeWorkflowsCollection(collection);
    return send(res, 201, { workflow: await getEffectiveWorkflow(id), default_id: collection.defaultId });
  }
  const workflowIdMatch = /^\/v1\/workflows\/([^/]+)$/.exec(pathname);
  if (workflowIdMatch && (req.method === 'GET' || req.method === 'PUT' || req.method === 'DELETE')) {
    let workflowId;
    try { workflowId = decodeURIComponent(workflowIdMatch[1]); } catch { return send(res, 400, { error: 'Invalid workflow ID.' }); }
    const collection = readWorkflowsCollection();
    if (!collection) return send(res, 500, { error: 'Workflow store is unavailable.' });
    const existing = findWorkflowRaw(collection, workflowId);
    if (!existing) return send(res, 404, { error: `Unknown workflow '${workflowId}'.` });
    if (req.method === 'GET') {
      return send(res, 200, { workflow: await getEffectiveWorkflow(workflowId), default_id: collection.defaultId });
    }
    if (req.method === 'DELETE') {
      if (collection.workflows.length <= 1) return send(res, 400, { error: 'Cannot delete the last workflow.' });
      if (collection.defaultId === workflowId) return send(res, 400, { error: 'Cannot delete the default workflow until another default is chosen.' });
      collection.workflows = collection.workflows.filter((w) => w.id !== workflowId);
      writeWorkflowsCollection(collection);
      await rm(path.join(workersDir, workflowId), { recursive: true, force: true }).catch(() => {});
      const listed = await listEffectiveWorkflows();
      return send(res, 200, { ok: true, workflows: listed.workflows, default_id: listed.defaultId });
    }
    // PUT
    const body = await readJson(req);
    const input = body.workflow && typeof body.workflow === 'object' ? body.workflow : body;
    if (input.id !== undefined && String(input.id) !== workflowId) {
      return send(res, 400, { error: `Workflow ID mismatch: URL is '${workflowId}' but body is '${input.id}'.` });
    }
    const name = input.name !== undefined ? String(input.name).trim().slice(0, 100) : existing.name;
    if (!isValidWorkflowName(name)) return send(res, 400, { error: 'Workflow name is required (1-100 characters).' });
    if (isWorkflowNameTaken(collection, name, workflowId)) return send(res, 400, { error: `Workflow name '${name}' is already in use (names are case-insensitive).` });
    // A name-only update (no node payload) must not write the embedded node
    // copy back to the scoped manifests: manifests edited directly on disk
    // are authoritative and a stale embedded copy would erase them. Refresh
    // the embedded copy from disk instead.
    const nodes = input.nodes !== undefined
      ? input.nodes
      : await refreshEmbeddedNodesFromManifests(workflowId, existing.nodes);
    const edges = input.edges !== undefined ? input.edges : existing.edges.map((e) => ({ ...e }));
    const afterRunInput = input.after_run !== undefined
      ? input.after_run
      : await refreshEmbeddedAfterRunFromManifests(workflowId, existing.after_run);
    const mode = input.mode !== undefined ? input.mode : (existing.mode || 'chain');
    const candidate = { id: workflowId, name, nodes, edges, mode };
    const versionError=workflowVersionError(body,existing,candidate);
    if(versionError) return send(res,409,{error:versionError,current_version:existing.version});
    const validation = validateLinearChain(candidate, { modelOptional: true });
    if (!validation.valid) return send(res, 400, { error: validation.error });
    const chainIds = new Set(validation.chain.map((w) => String(w.id)));
    const afterValidation = validateAfterRunList(afterRunInput, chainIds, { modelOptional: true });
    if (!afterValidation.valid) return send(res, 400, { error: afterValidation.error });
    const beforeInput = input.before_run !== undefined ? input.before_run : await effectiveBeforeRun(workflowId, existing.before_run);
    const before = validateBeforeRun(beforeInput, [...nodes, ...afterValidation.workers], { modelOptional: true });
    if (!before.valid) return send(res, 400, { error: before.error });
    const savedBeforeRun = input.before_run !== undefined ? await saveBeforeRun(workflowId, before.worker) : before.worker;
    const savedNodes = input.nodes !== undefined
      ? await saveWorkflowNodesToManifests(workflowId, nodes)
      : nodes.map((n, idx) => ({
        id: String(n.id).slice(0, 100),
        name: String(n.name || `Worker ${idx + 1}`).slice(0, 100),
        type: isKnownAdapter(n.type) ? n.type : 'agy',
        model: String(n.model || ''),
        effort: normalizeWorkerEffort(n.type, n.effort),
        variant: typeof n.variant === 'string' ? n.variant : '',
        instructions: String(n.instructions || '').slice(0, 20_000),
        ending_prompt: typeof n.ending_prompt === 'string' ? n.ending_prompt.slice(0, 20_000) : '',
        handoff_prompt: typeof n.handoff_prompt === 'string' ? n.handoff_prompt.slice(0, 20_000) : '',
        handoff_enabled: n.handoff_enabled !== false,
        context_sources: Array.isArray(n.context_sources) ? n.context_sources : [],
      skills: Array.isArray(n.skills) ? n.skills.map((s) => String(s).slice(0, 100)) : [],
        position: clampPosition(n, { x: 180 + idx * 280, y: 140 }),
      }));
    const savedAfterRun = input.after_run !== undefined
      ? await saveAfterRunToManifests(workflowId, afterValidation.workers)
      : afterValidation.workers.map((n, idx) => ({
        id: String(n.id).slice(0, 100),
        name: String(n.name || `After-run ${idx + 1}`).slice(0, 100),
        type: isKnownAdapter(n.type) ? n.type : 'agy',
        model: String(n.model || ''),
        effort: normalizeWorkerEffort(n.type, n.effort),
        variant: typeof n.variant === 'string' ? n.variant : '',
        instructions: String(n.instructions || '').slice(0, 20_000),
        ending_prompt: typeof n.ending_prompt === 'string' ? n.ending_prompt.slice(0, 20_000) : '',
        handoff_prompt: typeof n.handoff_prompt === 'string' ? n.handoff_prompt.slice(0, 20_000) : '',
        handoff_enabled: n.handoff_enabled !== false,
        context_sources: Array.isArray(n.context_sources) ? n.context_sources : [],
      skills: Array.isArray(n.skills) ? n.skills.map((s) => String(s).slice(0, 100)) : [],
        interval: n.interval ?? 1,
        position: clampPosition(n, { x: 180 + idx * 280, y: 420 }),
      }));
    const savedEdges = edges.map(savedEdge);
    const prevAfterRun = Array.isArray(existing.after_run) ? existing.after_run : [];
    const saved = { id: workflowId, name, version: (existing.version || 0) + 1, active: true, mode, nodes: savedNodes, edges: savedEdges, before_run: savedBeforeRun, after_run: savedAfterRun };
    collection.workflows = collection.workflows.map((w) => (w.id === workflowId ? saved : w));
    writeWorkflowsCollection(collection);
    try { syncAfterRunBaselinesOnSave(workflowId, prevAfterRun, savedAfterRun); } catch {}
    return send(res, 200, { workflow: await getEffectiveWorkflow(workflowId), default_id: collection.defaultId });
  }
  const workflowDefaultMatch = /^\/v1\/workflows\/([^/]+)\/default$/.exec(pathname);
  if (req.method === 'POST' && workflowDefaultMatch) {
    let workflowId;
    try { workflowId = decodeURIComponent(workflowDefaultMatch[1]); } catch { return send(res, 400, { error: 'Invalid workflow ID.' }); }
    const collection = readWorkflowsCollection();
    if (!collection) return send(res, 500, { error: 'Workflow store is unavailable.' });
    const existing = findWorkflowRaw(collection, workflowId);
    if (!existing) return send(res, 404, { error: `Unknown workflow '${workflowId}'.` });
    collection.defaultId = workflowId;
    writeWorkflowsCollection(collection);
    return send(res, 200, { ok: true, default_id: workflowId, default_workflow_id: workflowId, workflow: await getEffectiveWorkflow(workflowId) });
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
  if (req.method === 'GET' && pathname === '/v1/catalog') {
    return send(res, 200, {
      agents: [...catalog.agents.values()].sort(byOrder).map(agentSummary),
      templates: [...catalog.templates.values()].sort(byOrder).map(templateSummary),
      default_adapter: await catalogAdapter(null),
    });
  }
  const catalogMatch = /^\/v1\/catalog\/(agents|templates)\/([^/]+)$/.exec(pathname);
  if (req.method === 'GET' && catalogMatch) {
    const requested = url.searchParams.get('type');
    if (requested && !isKnownAdapter(requested)) return send(res, 400, { error: `Unknown adapter '${requested}'. Must be ${listAdapterIds().join(', ')}.` });
    const type = await catalogAdapter(requested);
    if (catalogMatch[1] === 'agents') {
      const agent = catalog.agents.get(catalogMatch[2]);
      if (!agent) return send(res, 404, { error: `Unknown template agent '${catalogMatch[2]}'.` });
      return send(res, 200, { agent, worker: agentWorker(agent, { type }) });
    }
    const template = catalog.templates.get(catalogMatch[2]);
    if (!template) return send(res, 404, { error: `Unknown workflow template '${catalogMatch[2]}'.` });
    return send(res, 200, { template: templateSummary(template), workflow: templateWorkflow(template, catalog.agents, { type }) });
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
  if (req.method === 'PUT' && pathname === '/v1/gui/workflow') {
    // Legacy single-workflow alias for the designated default (slice 06 compat).
    const body = await readJson(req);
    const workflow = body.workflow;
    const validation = validateLinearChain(workflow, { modelOptional: true });
    if (!validation.valid) {
      return send(res, 400, { error: validation.error });
    }
    const collection = readWorkflowsCollection();
    if (!collection) return send(res, 500, { error: 'Workflow store is unavailable.' });
    const defaultRaw = getDefaultWorkflowRaw(collection);
    if (!defaultRaw) return send(res, 500, { error: 'Default workflow is unavailable.' });
    const versionError=workflowVersionError(body,defaultRaw,workflow);
    if(versionError) return send(res,409,{error:versionError,current_version:defaultRaw.version});
    // Legacy alias always edits the default: body.id is ignored for compat
    // with single-workflow clients that send arbitrary IDs.
    if (isWorkflowNameTaken(collection, String(workflow.name || defaultRaw.name), defaultRaw.id)) {
      return send(res, 400, { error: `Workflow name '${workflow.name}' is already in use (names are case-insensitive).` });
    }
    const chainIds = new Set(validation.chain.map((w) => String(w.id)));
    const legacyAfterRun = Array.isArray(workflow.after_run) ? workflow.after_run : (Array.isArray(defaultRaw.after_run) ? defaultRaw.after_run : []);
    const afterValidation = validateAfterRunList(legacyAfterRun, chainIds, { modelOptional: true });
    if (!afterValidation.valid) return send(res, 400, { error: afterValidation.error });
    const before = validateBeforeRun(workflow.before_run !== undefined ? workflow.before_run : await effectiveBeforeRun(defaultRaw.id, defaultRaw.before_run), [...workflow.nodes, ...afterValidation.workers], { modelOptional: true });
    if (!before.valid) return send(res, 400, { error: before.error });
    const savedBeforeRun = workflow.before_run !== undefined ? await saveBeforeRun(defaultRaw.id, before.worker) : before.worker;
    const savedNodes = await saveWorkflowNodesToManifests(defaultRaw.id, workflow.nodes);
    const savedEdges = workflow.edges.map(savedEdge);
    const afterRunTouched = Array.isArray(workflow.after_run);
    const savedAfterRun = afterRunTouched
      ? await saveAfterRunToManifests(defaultRaw.id, afterValidation.workers)
      : await refreshEmbeddedAfterRunFromManifests(defaultRaw.id, defaultRaw.after_run);
    const saved = {
      id: defaultRaw.id,
      name: String(workflow.name || defaultRaw.name).slice(0, 100),
      version: (defaultRaw.version || 0) + 1,
      active: true,
      // Legacy single-workflow clients never send a mode: keep the stored one.
      mode: WORKFLOW_MODES.includes(defaultRaw.mode) ? defaultRaw.mode : 'chain',
      nodes: savedNodes,
      edges: savedEdges,
      before_run: savedBeforeRun,
      after_run: savedAfterRun,
    };
    collection.workflows = collection.workflows.map((w) => (w.id === defaultRaw.id ? saved : w));
    writeWorkflowsCollection(collection);
    try { syncAfterRunBaselinesOnSave(defaultRaw.id, Array.isArray(defaultRaw.after_run) ? defaultRaw.after_run : [], savedAfterRun); } catch {}
    return send(res, 200, { workflow: await getEffectiveWorkflow(defaultRaw.id) });
  }
  if (req.method === 'POST' && pathname === '/v1/gui/jobs') {
    const body = await readJson(req);
    if (typeof body.work_order !== 'string' || !body.work_order.trim()) return send(res, 400, { error: 'Work order must be non-empty text.' });
    if (body.project_root !== undefined && (typeof body.project_root !== 'string' || !body.project_root.trim())) return send(res, 400, { error: 'Target directory must be non-empty text.' });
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
    const workflowsCollection = readWorkflowsCollection();
    if (!workflowsCollection) return send(res, 500, { error: 'Workflow store is unavailable.' });
    const rawSelectorA = body.workflow_id !== undefined ? body.workflow_id : null;
    const rawSelectorB = body.workflow !== undefined ? body.workflow : null;
    const rawSelectorC = body.workflowId !== undefined ? body.workflowId : null;
    const providedSelectors = [rawSelectorA, rawSelectorB, rawSelectorC].filter((v) => v !== undefined && v !== null && String(v).trim() !== '');
    const hasExplicitWorkflow = providedSelectors.length > 0;

    if (body.skip_before_run !== undefined && typeof body.skip_before_run !== 'boolean') return send(res, 400, { error: 'skip_before_run must be true or false.' });
    const skipBeforeRun = body.skip_before_run === true;
    if (body.from_job_id !== undefined && body.from_job_id !== null && (typeof body.from_job_id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(body.from_job_id))) return send(res, 400, { error: 'from_job_id must be a job ID.' });
    const fromJobId = body.from_job_id || null;

    // Validate acceptance checks if provided (syntactic only; needed for replay comparison).
    const acceptanceChecks = validateAcceptanceChecks(body.acceptance_checks);
    if (acceptanceChecks.error) {
      return send(res, 400, { error: acceptanceChecks.error });
    }

    // Submission-ID lookup comes before workflow resolution: a byte-identical
    // retry replays the accepted job from its frozen snapshot without depending
    // on current workflow state (deleted workflows, changed defaults, or a now
    // blank default chain must not break the replay).
    const submissionId = typeof body.submission_id === 'string' && body.submission_id.trim() ? body.submission_id.trim().slice(0, 200) : randomUUID();
    const existing = jobBySubmission.get(submissionId);
    if (existing) {
      if (existing.work_order !== body.work_order) return send(res, 409, { error: 'This submission ID is already bound to different work-order text.' });
      if ((existing.project_root || canonicalProjectRoot) !== projectRoot) return send(res, 409, { error: 'This submission ID is already bound to a different target directory.' });
      if (existing.acceptance_checks_json !== JSON.stringify(acceptanceChecks.checks || [])) {
        return send(res, 409, { error: 'This submission ID is already bound to different acceptance checks.' });
      }
      if (Boolean(existing.before_run_skip_json) !== skipBeforeRun) return send(res, 409, { error: 'This submission ID is already bound to a different before-run skip choice.' });
      if ((existing.from_job_id || null) !== fromJobId) return send(res, 409, { error: 'This submission ID is already bound to a different earlier job.' });
      if (hasExplicitWorkflow) {
        for (const sel of providedSelectors) {
          const text = String(sel).trim();
          const resolved = resolveWorkflowSelection(workflowsCollection, sel);
          if (resolved && resolved.id === existing.workflow_id) continue;
          // Fall back to the frozen identity so a replay that names the
          // original workflow still matches after a rename or deletion.
          if (existing.workflow_id && text === existing.workflow_id) continue;
          if (existing.workflow_name && text.toLowerCase() === String(existing.workflow_name).toLowerCase()) continue;
          if (resolved && resolved.id !== existing.workflow_id) {
            return send(res, 409, { error: 'This submission ID is already bound to a different workflow.' });
          }
          return send(res, 400, { error: `Unknown workflow selection '${text.slice(0, 100)}'.` });
        }
      }
      return send(res, 200, { job_id: existing.job_id, submission_id: submissionId, project_root: existing.project_root || canonicalProjectRoot, status: existing.status, idempotent_replay: true, workflow_id: existing.workflow_id || null, workflow_name: existing.workflow_name || null });
    }

    // New submission: the earlier job it continues from must still have its workspace.
    if (fromJobId) {
      const earlier = jobSelect.get(fromJobId);
      if (!earlier) return send(res, 400, { error: `Unknown job '${fromJobId}' to continue from.` });
      if (!(await workspaceExists(earlier.project_root || canonicalProjectRoot, fromJobId))) {
        return send(res, 400, { error: `Job '${fromJobId}' has no workspace on disk (it never ran or was pruned).` });
      }
    }

    // New submission: resolve the workflow and validate its current chain.
    if ((rawSelectorA !== undefined && rawSelectorA !== null && String(rawSelectorA).trim() !== '')
      && (rawSelectorB !== undefined && rawSelectorB !== null && String(rawSelectorB).trim() !== '')
      && String(rawSelectorA).trim() !== String(rawSelectorB).trim()) {
      return send(res, 400, { error: 'Conflicting workflow selections in request.' });
    }
    let selectedRaw = null;
    if (hasExplicitWorkflow) {
      selectedRaw = resolveWorkflowSelection(workflowsCollection, providedSelectors[0]);
      if (!selectedRaw) return send(res, 400, { error: `Unknown workflow selection '${String(providedSelectors[0]).slice(0, 100)}'.` });
      // If multiple selectors were given they must agree on one workflow.
      for (const sel of providedSelectors.slice(1)) {
        const other = resolveWorkflowSelection(workflowsCollection, sel);
        if (!other || other.id !== selectedRaw.id) return send(res, 400, { error: 'Conflicting workflow selections in request.' });
      }
    } else {
      selectedRaw = getDefaultWorkflowRaw(workflowsCollection);
      if (!selectedRaw) return send(res, 400, { error: 'No default workflow is configured.' });
    }
    let currentWorkflow;
    try {
      currentWorkflow = await getEffectiveWorkflow(selectedRaw.id);
    } catch {
      return send(res, 400, { error: `Unknown workflow selection '${selectedRaw.id}'.` });
    }
    const draftError = missingModelError(currentWorkflow);
    if (draftError) return send(res, 400, { error: draftError, missing_models: currentWorkflow.missing_models });
    const validation = validateLinearChain(currentWorkflow);
    if (!validation.valid || validation.chain.length === 0) {
      return send(res, 400, { error: validation.error || 'Active workflow must contain at least one worker in a valid linear chain.' });
    }
    const chainIds = new Set(validation.chain.map((w) => String(w.id)));
    const afterRunValidation = validateAfterRunList(currentWorkflow.after_run || [], chainIds);
    if (!afterRunValidation.valid) {
      return send(res, 400, { error: afterRunValidation.error });
    }
    const before = validateBeforeRun(currentWorkflow.before_run, [...validation.chain, ...afterRunValidation.workers]);
    if (!before.valid) return send(res, 400, { error: before.error });
    if (skipBeforeRun && !before.worker) return send(res, 400, { error: `Workflow '${selectedRaw.name}' has no before-run agent to skip.` });
    if (skipBeforeRun && before.worker.required) return send(res, 400, { error: `The before-run agent '${before.worker.name}' is required in workflow '${selectedRaw.name}' and cannot be skipped. Only the user can turn off "required".` });
    const jobId = randomUUID();
    const now = new Date().toISOString();

    // Create submission-time snapshot of worker configurations and assigned skills.
    // These are self-contained copies unaffected by later UI or warehouse changes.
    const jobDir = path.join(dataDir, 'jobs', jobId);
    let jobAccepted = false;
    try {
    const snapshotDir = path.join(jobDir, 'snapshot');
    const snapshotWorkersDir = path.join(snapshotDir, 'workers');
    const snapshotSkillsDir = path.join(snapshotDir, 'skills');
    const snapshotChecksDir = path.join(snapshotDir, 'acceptance_checks');
    await mkdir(snapshotWorkersDir, { recursive: true, mode: 0o700 });
    await mkdir(snapshotSkillsDir, { recursive: true, mode: 0o700 });
    await mkdir(snapshotChecksDir, { recursive: true, mode: 0o700 });

    await writeFile(path.join(snapshotDir,'work-order.md'),body.work_order,{mode:0o600});
    if(validation.loop) {
      const loopDir=path.join(snapshotDir,'loop'); await mkdir(path.join(loopDir,'baselines'),{recursive:true,mode:0o700});
      await writeFile(path.join(loopDir,'config.json'),JSON.stringify(validation.loop,null,2),{mode:0o600});
      await captureBaseline(jobId,projectRoot,validation.loop.acceptance_checks,path.join(loopDir,'baselines'));
    }
    // Snapshot acceptance checks
    if (acceptanceChecks.checks && acceptanceChecks.checks.length > 0) {
      await writeFile(path.join(snapshotChecksDir, 'checks.json'), JSON.stringify(acceptanceChecks.checks, null, 2), { mode: 0o600 });
    }

    // Capture baselines for checks that need them (at submission time, before any worker starts)
    const baselineDir = path.join(snapshotDir, 'baselines');
    await mkdir(baselineDir, { recursive: true, mode: 0o700 });
    if (acceptanceChecks.checks && acceptanceChecks.checks.length > 0) {
      await captureBaseline(jobId, projectRoot, acceptanceChecks.checks, baselineDir);
    }

    const chain = [];
    for (const w of [...(before.worker ? [before.worker] : []), ...validation.chain]) {
      // Snapshot worker manifest
      const workerSnapshotDir = path.join(snapshotWorkersDir, w.id);
      await mkdir(workerSnapshotDir, { recursive: true, mode: 0o700 });
      const workerManifest = {
        id: w.id,
        name: w.name,
        type: w.type,
        model: w.model,
        effort: normalizeWorkerEffort(w.type, w.effort),
        variant: typeof w.variant === 'string' ? w.variant : '',
        instructions: w.instructions,
        ending_prompt: w.ending_prompt || '',
        handoff_prompt: w.handoff_prompt || '',
        handoff_enabled: w.handoff_enabled !== false,
        context_sources: Array.isArray(w.context_sources) ? w.context_sources : [],
        skills: Array.isArray(w.skills) ? w.skills : [],
      };
      await writeFile(path.join(workerSnapshotDir, 'manifest.json'), JSON.stringify(workerManifest, null, 2), { mode: 0o600 });

      // Snapshot assigned skills
      const assignedSkills = [];
      for (const skillId of (w.skills || [])) {
        const warehouseSkill = await getWarehouseSkill(skillId);
        if (!warehouseSkill) {
          return send(res, 400, { error: `Worker '${w.name}' assigned skill '${skillId}' was not found in the warehouse.` });
        }
        const targetSkillDir = path.join(snapshotSkillsDir, skillId);
        try {
          await access(targetSkillDir, fsConstants.F_OK);
        } catch {
          try {
            await assertNoSymlinks(warehouseSkill.path, `Warehouse skill '${skillId}'`);
            await cp(warehouseSkill.path, targetSkillDir, { recursive: true });
            await assertNoSymlinks(targetSkillDir, `Job snapshot skill '${skillId}'`);
          } catch (err) {
            return send(res, 400, { error: `Failed to snapshot assigned skill '${skillId}': ${err.message}` });
          }
        }
        const snapshotSkillMd = path.join(targetSkillDir, 'SKILL.md');
        try {
          await access(snapshotSkillMd, fsConstants.R_OK);
        } catch {
          return send(res, 400, { error: `Failed to read SKILL.md for assigned skill '${skillId}' in job snapshot.` });
        }
        assignedSkills.push({
          id: skillId,
          name: warehouseSkill.name,
          description: warehouseSkill.description,
          snapshotPath: snapshotSkillMd,
          snapshotDir: targetSkillDir,
        });
      }

      chain.push({
        id: w.id,
        name: w.name,
        type: w.type,
        model: w.model,
        effort: normalizeWorkerEffort(w.type, w.effort),
        variant: typeof w.variant === 'string' ? w.variant : '',
        instructions: w.instructions,
        ending_prompt: w.ending_prompt || '',
        handoff_prompt: w.handoff_prompt || '',
        handoff_enabled: w.handoff_enabled !== false,
        context_sources: Array.isArray(w.context_sources) ? w.context_sources : [],
        skills: assignedSkills,
      });
    }

    const beforeRunFrozen = before.worker ? beforeRunFields(chain.shift()) : null;
    const beforeRunSnapshot = skipBeforeRun ? null : beforeRunFrozen;
    const beforeRunSkip = skipBeforeRun ? { id: beforeRunFrozen.id, name: beforeRunFrozen.name } : null;

    // Snapshot after-run workers (frozen intervals + configs + skills).
    const snapshotAfterRunDir = path.join(snapshotDir, 'after_run');
    await mkdir(snapshotAfterRunDir, { recursive: true, mode: 0o700 });
    const afterRunSnapshot = [];
    for (const w of (afterRunValidation.workers || [])) {
      const workerAfterDir = path.join(snapshotAfterRunDir, w.id);
      await mkdir(workerAfterDir, { recursive: true, mode: 0o700 });
      const workerManifest = {
        id: w.id,
        name: w.name,
        type: w.type,
        model: w.model,
        effort: normalizeWorkerEffort(w.type, w.effort),
        variant: typeof w.variant === 'string' ? w.variant : '',
        instructions: w.instructions,
        ending_prompt: w.ending_prompt || '',
        handoff_prompt: w.handoff_prompt || '',
        handoff_enabled: w.handoff_enabled !== false,
        context_sources: Array.isArray(w.context_sources) ? w.context_sources : [],
        skills: Array.isArray(w.skills) ? w.skills : [],
        interval: w.interval,
      };
      await writeFile(path.join(workerAfterDir, 'manifest.json'), JSON.stringify(workerManifest, null, 2), { mode: 0o600 });
      const assignedSkills = [];
      for (const skillId of (w.skills || [])) {
        const warehouseSkill = await getWarehouseSkill(skillId);
        if (!warehouseSkill) {
          return send(res, 400, { error: `After-run worker '${w.name}' assigned skill '${skillId}' was not found in the warehouse.` });
        }
        const targetSkillDir = path.join(snapshotSkillsDir, skillId);
        try {
          await access(targetSkillDir, fsConstants.F_OK);
        } catch {
          try {
            await assertNoSymlinks(warehouseSkill.path, `Warehouse skill '${skillId}'`);
            await cp(warehouseSkill.path, targetSkillDir, { recursive: true });
            await assertNoSymlinks(targetSkillDir, `Job snapshot skill '${skillId}'`);
          } catch (err) {
            return send(res, 400, { error: `Failed to snapshot assigned skill '${skillId}': ${err.message}` });
          }
        }
        const snapshotSkillMd = path.join(targetSkillDir, 'SKILL.md');
        try {
          await access(snapshotSkillMd, fsConstants.R_OK);
        } catch {
          return send(res, 400, { error: `Failed to read SKILL.md for assigned skill '${skillId}' in job snapshot.` });
        }
        assignedSkills.push({
          id: skillId,
          name: warehouseSkill.name,
          description: warehouseSkill.description,
          snapshotPath: snapshotSkillMd,
          snapshotDir: targetSkillDir,
        });
      }
      afterRunSnapshot.push({
        id: w.id,
        name: w.name,
        type: w.type,
        model: w.model,
        effort: normalizeWorkerEffort(w.type, w.effort),
        variant: typeof w.variant === 'string' ? w.variant : '',
        instructions: w.instructions,
        ending_prompt: w.ending_prompt || '',
        handoff_prompt: w.handoff_prompt || '',
        handoff_enabled: w.handoff_enabled !== false,
        context_sources: Array.isArray(w.context_sources) ? w.context_sources : [],
        skills: assignedSkills,
        interval: w.interval,
      });
    }

    await writeFile(path.join(snapshotDir, 'workflow.json'), JSON.stringify({
      id: currentWorkflow.id, name: currentWorkflow.name, version: currentWorkflow.version,
      before_run: beforeRunSnapshot, ...(beforeRunSkip ? { before_run_skipped: beforeRunSkip } : {}), nodes: chain, edges: currentWorkflow.edges, after_run: afterRunSnapshot,
    }, null, 2), { mode: 0o600 });
    const initialNodeRuns = chain.map((w) => {
      const meta = w?.type ? getAdapter(w.type)?.metadata?.() : null;
      return {
        id: w.id,
        name: w.name,
        type: w.type,
        model: w.model,
        effort: meta?.supportsEffort ? (normalizeWorkerEffort(w.type, w.effort) || meta.defaultEffort || null) : null,
        variant: meta?.supportsVariant ? (w.variant || '') : null,
        skills: w.skills.map((s) => s.id),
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
    });
    const acceptanceStatus = acceptanceChecks.checks && acceptanceChecks.checks.length > 0 ? 'pending' : 'not_configured';
    db.prepare(`
      INSERT INTO jobs(
        job_id, submission_id, work_order, profile_instructions, status, activity, created_at, updated_at,
        chain_snapshot_json, node_runs_json, project_root,
        acceptance_checks_json, acceptance_status, workflow_id, workflow_name,
        before_run_snapshot_json, after_run_snapshot_json, after_run_runs_json,loop_snapshot_json,loop_state_json,workflow_version,before_run_skip_json,from_job_id,mode
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      jobId, submissionId, body.work_order, chain[0].instructions, 'queued', `Queued for ${beforeRunSnapshot?.name || chain[0].name}`, now, now,
      JSON.stringify(chain), JSON.stringify(initialNodeRuns), projectRoot,
      JSON.stringify(acceptanceChecks.checks || []), acceptanceStatus, selectedRaw.id, selectedRaw.name,
      beforeRunSnapshot ? JSON.stringify(beforeRunSnapshot) : null, JSON.stringify(afterRunSnapshot), null,validation.loop ? JSON.stringify(validation.loop) : null,
      validation.loop ? JSON.stringify({...validation.loop,pass:1,status:'pending',rounds:[],latest_findings:null}) : null,currentWorkflow.version,
      beforeRunSkip ? JSON.stringify(beforeRunSkip) : null, fromJobId, WORKFLOW_MODES.includes(currentWorkflow.mode) ? currentWorkflow.mode : 'chain'
    );
    jobAccepted = true;
    appendJobEvent(jobId, 'job.accepted', {
      payload: { submission_id: submissionId, project_root: projectRoot, node_ids: chain.map((w) => w.id), workflow_id: selectedRaw.id, workflow_name: selectedRaw.name, after_run_ids: afterRunSnapshot.map((w) => w.id), ...(beforeRunSkip ? { before_run_skipped: beforeRunSkip.id } : {}), ...(fromJobId ? { from_job_id: fromJobId } : {}) },
    });
    broadcastJob(jobSelect.get(jobId), 'job-created');
    send(res, 202, { job_id: jobId, submission_id: submissionId, project_root: projectRoot, status: 'queued', idempotent_replay: false, workflow_id: selectedRaw.id, workflow_name: selectedRaw.name, ...(isTalkMode(currentWorkflow.mode) ? {} : { workspace_path: workspacePath(projectRoot, jobId) }), ...(fromJobId ? { from_job_id: fromJobId } : {}) });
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
  const ledMatch = /^\/v1\/jobs\/([^/]+)\/led\/close$/.exec(pathname);
  if (ledMatch && req.method === 'POST') {
    let jobId; try { jobId = decodeURIComponent(ledMatch[1]); } catch { return send(res, 400, { error: 'Invalid URL parameters.' }); }
    const { status, ...payload } = ledClose(jobId, await readJson(req)); return send(res, status, payload);
  }
  const roomMatch = /^\/v1\/jobs\/([^/]+)\/room(?:\/(ask|tell|inbox|read)(?:\/([^/]+))?)?$/.exec(pathname);
  if (roomMatch) {
    let jobId; try { jobId = decodeURIComponent(roomMatch[1]); } catch { return send(res, 400, { error: 'Invalid URL parameters.' }); }
    const row = jobSelect.get(jobId);
    if (!row) return send(res, 404, { error: 'Job not found.' });
    const [, , action, askId] = roomMatch;
    let result;
    if (!action && req.method === 'GET') result = { status: 200, job_id: jobId, mode: row.mode, team: roomRoster(row).map((w) => ({ id: w.id, name: w.name, type: w.type, summary: w.summary })), messages: roomMessages(jobId), spend: roomSpend(jobId) };
    else if (action === 'ask' && req.method === 'POST' && !askId) { const body = await readJson(req); result = roomAsk(jobId, workerTokenJob(req) ? (body.from === 'queen' ? { ...body, from: '' } : body) : { ...body, from: 'queen' }); }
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
      // After-run phase already advanced its count durably: preserve the main
      // success and report the in-flight attempt as uncertain, never replay.
      if (row.after_run_runs_json) {
        try {
          const parsed = JSON.parse(row.after_run_runs_json);
          if (Array.isArray(parsed)) {
            finalizeAfterRunUncertain(jobId, 'Service restarted during after-run execution; the worker may have partially edited files.');
            continue;
          }
        } catch {}
      }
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
        if (row.after_run_runs_json) {
          try {
            const parsed = JSON.parse(row.after_run_runs_json);
            if (Array.isArray(parsed)) {
              finalizeAfterRunUncertain(jobId, 'Service is shutting down during after-run execution; the worker may have partially edited files.');
              continue;
            }
          } catch {}
        }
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
