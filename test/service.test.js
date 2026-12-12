import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { availablePort, launchService, repoRoot } from '../test-support/service-harness.js';
import { SOLO_WORKER, closeWhenDone, openJob, roomOpen, soloJob, spawnWorker } from '../test-support/room.js';


async function startService(t, root, extraEnv = {}, cwd = repoRoot) {
  return launchService(t, { cwd, args: ['--dev'], env: {
    QUEEN_DATA_DIR: path.join(root, 'state'),
    QUEEN_PROJECT_ROOT: path.join(root, 'ordinary-folder'),
    QUEEN_AGY_PATH: path.join(root, 'fake-agy.mjs'),
    QUEEN_CODEX_PATH: path.join(root, 'fake-codex.mjs'),
    QUEEN_OPENCODE_PATH: path.join(root, 'fake-opencode.mjs'),
    QUEEN_CLAUDE_PATH: path.join(root, 'fake-claude.mjs'),
    QUEEN_PRINT_TIMEOUT: '10s',
    CAPTURE_DIR: path.join(root, 'capture'),
    ...extraEnv,
  } });
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-slice3-'));
  // Tests may end while a job still writes into the data dir: retry, and never let a
  // cleanup error skip the service's own stop hook (a leftover service hangs the run).
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {}));
  await Promise.all([
    mkdir(path.join(root, 'ordinary-folder')),
    mkdir(path.join(root, 'capture')),
    mkdir(path.join(root, 'state')),
  ]);

  const agy = `#!/usr/bin/env node
if (process.argv.slice(2).includes('models')) {
  console.log('Fetching available models...');
  console.log('gemini-3.8-flash-low\\tGemini 3.8 Flash (Low)');
  console.log('gemini-3.8-flash-high\\tGemini 3.8 Flash (High)');
  process.exit(0);
}
import { appendFileSync } from 'node:fs';
let input = '';
for await (const chunk of process.stdin) input += chunk;
const prompt = JSON.parse(input.trim()).message.content;
const execution = { cli: 'agy', prompt, args: process.argv.slice(2), cwd: process.cwd() };
appendFileSync(process.env.CAPTURE_DIR + '/executions.jsonl', JSON.stringify(execution) + '\\n');
appendFileSync(process.env.CAPTURE_DIR + '/order.txt', 'agy\\n');
appendFileSync(process.env.CAPTURE_DIR + '/worker-tokens.txt', process.env.QUEEN_TOKEN + '\\n');
  if (process.env.AGY_FAIL) process.exit(19);
  if (process.env.AGY_SECRET_STDERR) {
    process.stderr.write('upstream said Bearer sk-live-SECRET1234567890 for api_key=abcdef1234567890\\n');
    process.exit(19);
  }
  if (process.env.AGY_HANG) { await new Promise((resolve) => setTimeout(resolve, 60_000)); process.exit(0); }
  if (process.env.AGY_MALFORMED) { console.log('this is not stream-json {{{'); process.exit(0); }
  if (process.env.AGY_SPAWN_CHILD) {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', "setTimeout(() => { require('node:fs').appendFileSync(process.env.CAPTURE_DIR + '/child-sentinel.txt', 'child-ran\\\\n'); }, 2000);"], { env: process.env, stdio: 'ignore' });
    child.unref?.();
  }
  // Spawned without detached:true, so the child inherits the worker process
  // group and is stopped by group signals. The child writes a handshake
  // marker at startup so tests can prove it was alive before cancel/shutdown.
  // NOTE: newline escapes inside the -e script need four backslashes here:
  // test template -> fake source -> child argv -> child string literal.
  if (process.env.AGY_SPAWN_IGNORER) {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['-e', "require('node:fs').appendFileSync(process.env.CAPTURE_DIR + '/ignorer-spawned.txt', 'spawned\\\\n'); process.on('SIGTERM', () => {}); setTimeout(() => { require('node:fs').appendFileSync(process.env.CAPTURE_DIR + '/ignorer-sentinel.txt', 'ignorer-ran\\\\n'); }, 2500); setTimeout(() => {}, 15000);"], { env: process.env, stdio: 'ignore' });
    child.unref?.();
  }
  if (process.env.AGY_DELAY_MS) { await new Promise((resolve) => setTimeout(resolve, Number(process.env.AGY_DELAY_MS))); }
  if (process.env.AGY_SPAM) {
    for (let k = 0; k < 150; k += 1) {
      console.log(JSON.stringify({ event: 'step_update', message: 'spam step ' + k + ' filler text to inflate the event log volume' }));
    }
  }
if (process.env.AGY_CLI_HANDOFF) {
  const { execFileSync } = await import('node:child_process');
  execFileSync(process.execPath, [process.env.QUEENCTL_PATH, 'handoff', process.env.AGY_CLI_HANDOFF], {
    env: process.env,
    stdio: 'ignore',
  });
}
const blocked = Boolean(process.env.AGY_BLOCKED);
const badHandoff = Boolean(process.env.AGY_BAD_HANDOFF);
const result = {
  status: blocked ? 'blocked' : 'completed',
  result: blocked ? 'AGY blocker reported.' : 'AGY task verified.',
  ...(process.env.AGY_OMIT_STRUCTURED_HANDOFF ? {} : { handoff: badHandoff ? '' : 'AGY-HANDOFF-PAYLOAD' }),
};
if(process.env.AGY_LOOP_MODE) {
 const mode=JSON.parse(process.env.AGY_LOOP_MODE);
 const {readFileSync,writeFileSync,existsSync}=await import('node:fs');
 const id=process.env.QUEEN_NODE_ID,counter=process.env.CAPTURE_DIR+'/pass-'+process.env.QUEEN_JOB_ID+'-'+id;
 const pass=existsSync(counter) ? Number(readFileSync(counter,'utf8'))+1 : 1;writeFileSync(counter,String(pass));
 const sid=mode.mismatch && pass > 1 ? 'wrong-session' : 'session-'+process.env.QUEEN_JOB_ID+'-'+id;
 if(!mode.missingSession) console.log(JSON.stringify({event:'init',conversation_id:sid}));
 result.result=id+' result pass '+pass;
 result.handoff=id+' handoff pass '+pass;
 if(mode.cli && process.env.AGY_PROSE && id !== 'reviewer') {
  const {execFileSync}=await import('node:child_process');
  const report=process.env.QUEEN_OUTPUT_DIR+'/report.md';
  writeFileSync(report,id+' CLI report pass '+pass+'; supporting evidence: '+report);
  execFileSync(process.execPath,[process.env.QUEENCTL_PATH,'complete','-f',report],{env:process.env,stdio:'ignore'});
 }
 if(id === 'coder' && mode.machineFile && pass > 1) writeFileSync('repaired.txt','fixed');
 if(id === 'reviewer') {
  const decision=mode.alwaysRepeat || pass < (mode.repeatUntil || 1) ? 'repeat':'complete';
  const text=decision === 'repeat' ? 'Repair the exact defect from pass '+pass : 'Verified criteria pass '+pass;
  if(mode.cli) {
   const {execFileSync}=await import('node:child_process');
   const args=decision === 'repeat' ? ['handoff',text] : ['loop','complete',text];
   execFileSync(process.execPath,[process.env.QUEENCTL_PATH,...args],{env:process.env,stdio:'ignore'});
   if(mode.afterControlFail) process.exit(19);
   if(mode.afterControlBlocked) result.status='blocked';
  } else if(!mode.missingDecision) result.loop=decision === 'repeat' ? {decision,feedback:text}:{decision,evidence:text};
  if(mode.conflicting) {
   const {execFileSync}=await import('node:child_process');
   execFileSync(process.execPath,[process.env.QUEENCTL_PATH,'handoff','Conflicting repair findings'],{env:process.env,stdio:'ignore'});
   result.loop={decision:'complete',evidence:'Conflicting completion'};
  }
 }
}
if (process.env.AGY_USAGE) {
  const usage = { input_tokens: 123, output_tokens: 45, thinking_tokens: 5, cache_read_tokens: 25, total_tokens: 168 };
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 0, usage } }));
}
if (blocked) {
  const { execFileSync } = await import('node:child_process');
  execFileSync(process.execPath, [process.env.QUEENCTL_PATH, 'complete', '--blocked', 'AGY blocker reported.'], { env: process.env, stdio: 'ignore' });
}
console.log(JSON.stringify({ event: 'result', ...(process.env.AGY_USAGE ? { usage: { input_tokens: 123, output_tokens: 45, thinking_tokens: 5, cache_read_tokens: 25, total_tokens: 168 } } : {}), ...(process.env.AGY_BAD_USAGE ? { usage: { input_tokens: 'many' } } : {}), result: { result: { status: 'SUCCESS', denied_actions: [], response: process.env.AGY_PROSE ? 'Finished. Detailed report submitted through Queen CLI.' : result.result } } }));
`;

const codex = `#!/usr/bin/env node
if (process.argv.includes('debug') && process.argv.includes('models')) {
  console.log(JSON.stringify({ models: [
    { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }] },
    { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', visibility: 'list', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'ultra' }] },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide' },
  ] }));
  process.exit(0);
}
import { appendFileSync } from 'node:fs';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const execution = { cli: 'codex', prompt, args: process.argv.slice(2), cwd: process.cwd() };
appendFileSync(process.env.CAPTURE_DIR + '/executions.jsonl', JSON.stringify(execution) + '\\n');
appendFileSync(process.env.CAPTURE_DIR + '/order.txt', 'codex\\n');
const args = process.argv.slice(2);
// Real codex exec --json shapes (codex-cli 0.159.2): thread.started, then
// item.completed per tool and message, then turn.completed with usage.
const thread = args.includes('resume') ? args[args.length - 2] : 'codex-thread-' + (process.env.QUEEN_EXECUTION_ID || 'one');
const emit = (event) => console.log(JSON.stringify(event));
const item = (value) => emit({ type: 'item.completed', item: { id: 'item_' + Math.random().toString(36).slice(2), ...value } });
emit({ type: 'thread.started', thread_id: thread });
emit({ type: 'turn.started' });
if (process.env.CODER_FAIL) process.exit(17);
if (process.env.CODER_SECRET_STDERR) {
  process.stderr.write('background note password hunter2 with opaque-arbitrary-secret-xyz-987 and session=tok_abc123XYZ789 tail\\n');
}
const blocked = Boolean(process.env.CODER_BLOCKED);
const badHandoff = Boolean(process.env.CODER_BAD_HANDOFF);
const result = {
  status: blocked ? 'blocked' : 'completed',
  result: blocked ? 'Codex blocker reported.' : 'Codex task verified.',
  handoff: badHandoff ? '' : 'CODEX-HANDOFF-PAYLOAD',
};
item({ type: 'agent_message', text: JSON.stringify(result) });
emit({ type: 'turn.completed' });
`;

  const opencode = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';

// Real 2.0.19 shapes: \`api model.list\` answers { location, data: [{ id, providerID, name, variants: [{ id }] }] }.
if (process.argv[2] === 'api' && process.argv[3] === 'model.list') {
  appendFileSync(process.env.CAPTURE_DIR + '/model-calls.txt', JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), PWD: process.env.PWD }) + '\\n');
  const model = (providerID, id, variants) => ({ id, modelID: id, providerID, name: providerID + '/' + id, enabled: true, status: 'active', variants });
  const data = process.env.OPENCODE_BAD_CATALOG
    ? [{ ...model('broken', 'provider', 'not-a-list'), name: undefined }, { providerID: 'broken' }]
    : [
      model('openai', 'gpt-6-luna', [{ id: 'none' }, { id: 'low' }, { id: 'medium' }]),
      model('openai', 'gpt-6-luna/reasoning', []),
      model('anthropic', 'claude-4-sonnet', [{ id: 'high' }, { id: 'custom/fast' }]),
    ];
  console.log(JSON.stringify({ location: { directory: process.cwd() }, data }));
  process.exit(0);
}
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const execution = { cli: 'opencode', prompt, args: process.argv.slice(2), cwd: process.cwd(), PWD: process.env.PWD };
appendFileSync(process.env.CAPTURE_DIR + '/executions.jsonl', JSON.stringify(execution) + '\\n');
appendFileSync(process.env.CAPTURE_DIR + '/order.txt', 'opencode\\n');
if (process.env.OPENCODE_FAIL) process.exit(18);
if (process.env.OPENCODE_ERROR_EVENT) {
  console.log(JSON.stringify({ type: 'error', sessionID: 'ses-error', error: { type: 'provider.no-route', message: 'Provider rejected request' } }));
  process.exit(1);
}
const result = {
  status: process.env.OPENCODE_BLOCKED ? 'blocked' : 'completed',
  result: process.env.OPENCODE_BLOCKED ? 'OpenCode blocker reported.' : 'OpenCode task verified.',
  ...(process.env.OPENCODE_OMIT_HANDOFF ? {} : { handoff: process.env.OPENCODE_BAD_HANDOFF ? '' : 'OPENCODE-HANDOFF-PAYLOAD' }),
};
if(process.env.OPENCODE_PREEXPORT_DELAY) {
 const {existsSync,writeFileSync}=await import('node:fs');
 const record=process.env.CAPTURE_DIR+'/opencode-first-execution';
 if(!existsSync(record)) writeFileSync(record,process.env.QUEEN_EXECUTION_ID);
 console.log(JSON.stringify({type:'step_start',sessionID:'native-opencode-'+process.env.QUEEN_JOB_ID,part:{type:'step-start'}}));
}
console.log(JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { path: 'README.md' }, output: 'ok', time: { start: 1, end: 2 } } } }));
console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: process.env.OPENCODE_BAD_JSON ? 'not json' : JSON.stringify(result), time: { end: Date.now() } } }));
`;

  const claude = `#!/usr/bin/env node
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
for await (const _chunk of process.stdin) {}
const result = JSON.stringify({ status: 'completed', result: 'Claude task verified.', handoff: 'CLAUDE-HANDOFF-PAYLOAD' });
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, session_id: 'claude-session', permission_denials: [] }));
`;

  await Promise.all([
    writeFile(path.join(root, 'fake-agy.mjs'), agy, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-codex.mjs'), codex, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-opencode.mjs'), opencode, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-claude.mjs'), claude, { mode: 0o755 }),
  ]);

  const workerEnv = {
    QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'),
  };
  if (options.coderFails) workerEnv.CODER_FAIL = '1';
  if (options.coderSecretStderr) workerEnv.CODER_SECRET_STDERR = '1';
  if (options.blocked) workerEnv.CODER_BLOCKED = '1';
  if (options.agyBlocked) workerEnv.AGY_BLOCKED = '1';
  if (options.agyFails) workerEnv.AGY_FAIL = '1';
  if (options.agyBadHandoff) workerEnv.AGY_BAD_HANDOFF = '1';
  if (options.codexBadHandoff) workerEnv.CODER_BAD_HANDOFF = '1';
  if (options.agyCliHandoff) workerEnv.AGY_CLI_HANDOFF = options.agyCliHandoff;
  if (options.agyOmitStructuredHandoff) workerEnv.AGY_OMIT_STRUCTURED_HANDOFF = '1';
  if (options.agyMalformed) workerEnv.AGY_MALFORMED = '1';
  if (options.agyHang) workerEnv.AGY_HANG = '1';
  if (options.opencodePreexportDelay) workerEnv.OPENCODE_PREEXPORT_DELAY='1';
  if (options.loopMode) workerEnv.AGY_LOOP_MODE = JSON.stringify(options.loopMode);
  if (options.agyProse) workerEnv.AGY_PROSE = '1';
  if (options.agyDelayMs) workerEnv.AGY_DELAY_MS = String(options.agyDelayMs);
  if (options.agySpawnChild) workerEnv.AGY_SPAWN_CHILD = '1';
  if (options.agySpawnIgnorer) workerEnv.AGY_SPAWN_IGNORER = '1';
  if (options.maxActiveJobs !== undefined) workerEnv.QUEEN_MAX_ACTIVE_JOBS = String(options.maxActiveJobs);
  if (options.shutdownGraceMs !== undefined) workerEnv.QUEEN_SHUTDOWN_GRACE_MS = String(options.shutdownGraceMs);
  if (options.cancelKillGraceMs !== undefined) workerEnv.QUEEN_CANCEL_KILL_GRACE_MS = String(options.cancelKillGraceMs);
  if (options.agySpam) workerEnv.AGY_SPAM = '1';
  if (options.agySecretStderr) workerEnv.AGY_SECRET_STDERR = '1';
  if (options.agyUsage) workerEnv.AGY_USAGE = '1';
  if (options.agyBadUsage) workerEnv.AGY_BAD_USAGE = '1';
  if (options.sseHeartbeatMs) workerEnv.QUEEN_SSE_HEARTBEAT_MS = options.sseHeartbeatMs;
  if (options.opencodeFails) workerEnv.OPENCODE_FAIL = '1';
  if (options.opencodeBlocked) workerEnv.OPENCODE_BLOCKED = '1';
  if (options.opencodeBadHandoff) workerEnv.OPENCODE_BAD_HANDOFF = '1';
  if (options.opencodeOmitHandoff) workerEnv.OPENCODE_OMIT_HANDOFF = '1';
  if (options.opencodeErrorEvent) workerEnv.OPENCODE_ERROR_EVENT = '1';
  if (options.opencodeBadJson) workerEnv.OPENCODE_BAD_JSON = '1';
  if (options.opencodeBadCatalog) workerEnv.OPENCODE_BAD_CATALOG = '1';
  if (options.opencodePath) workerEnv.QUEEN_OPENCODE_PATH = options.opencodePath;

  return { root, ...(await startService(t, root, workerEnv)) };
}

const TERMINAL_STATUSES = ['succeeded', 'failed', 'canceled', 'interrupted'];

async function waitJob(request, id) {
  for (let i = 0; i < 300; i += 1) {
    const { body } = await request(`/v1/jobs/${id}`);
    if (TERMINAL_STATUSES.includes(body.status)) return body;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Job did not complete.');
}

test('a job row from before workflows stays readable', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-migrate-jobs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    mkdir(path.join(root, 'ordinary-folder')),
    mkdir(path.join(root, 'capture')),
    mkdir(path.join(root, 'state')),
  ]);
  await Promise.all([
    writeFile(path.join(root, 'fake-agy.mjs'), ''),
    writeFile(path.join(root, 'fake-codex.mjs'), ''),
  ]);

  const db = new DatabaseSync(path.join(root, 'state', 'queen.sqlite'));
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE jobs (job_id TEXT PRIMARY KEY, submission_id TEXT NOT NULL UNIQUE, work_order TEXT NOT NULL, profile_instructions TEXT NOT NULL, status TEXT NOT NULL, activity TEXT NOT NULL, result_json TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);');
  const result = JSON.stringify({ summary: 'legacy result', answer: 'legacy answer', findings: [], warnings: [] });
  db.prepare('INSERT INTO jobs VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'legacy-job', 'legacy-sub', 'read order', 'legacy instructions', 'succeeded', 'Discovery completed', result, null, new Date().toISOString(), new Date().toISOString()
  );
  db.prepare('INSERT INTO jobs VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'legacy-queued', 'legacy-queued-sub', 'read order', 'legacy instructions', 'queued', 'Queued', null, null, new Date().toISOString(), new Date().toISOString()
  );
  db.close();

  const fx = await startService(t, root);
  const { body: job } = await fx.request('/v1/jobs/legacy-job');
  assert.equal(job.status, 'succeeded');
  assert.deepEqual(job.node_runs, [], 'a pre-workflow job has no worker runs to show');
  assert.equal(job.result.summary, 'legacy result');
  assert.equal(job.run_coder, undefined);
  // A job from before rooms (or a Flow job) still waiting in the queue cannot run: it fails visibly.
  let queued;
  for (let i = 0; i < 100; i++) { queued = (await fx.request('/v1/jobs/legacy-queued')).body; if (queued.status !== 'queued') break; await new Promise((r) => setTimeout(r, 30)); }
  assert.equal(queued.status, 'failed');
  assert.match(queued.error, /Flow mode\), which was removed/);
  // Schema migrations are counted in user_version, so each runs once.
  const check = new DatabaseSync(path.join(root, 'state', 'queen.sqlite'), { readOnly: true });
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, 5);
  assert.ok(check.prepare('PRAGMA table_info(jobs)').all().some((column) => column.name === 'pruned_at'), 'old databases catch up');
  assert.ok(check.prepare('PRAGMA table_info(jobs)').all().some((column) => column.name === 'mode'), 'jobs carry the workflow mode');
  assert.ok(check.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_messages'").get(), 'team-room message log exists');
  check.close();
});

test('queenctl submit returns a receipt at once; the Queen spawns, waits and closes through queenctl', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'second-target');
  await mkdir(targetDir);
  const workOrderText = '## Objective\n\nRun through queenctl CLI.\n';
  const orderFile = path.join(fx.root, 'work-order.md');
  await writeFile(orderFile, workOrderText);
  const cli = (args) => runCli(fx, args, targetDir);

  const submit = await cli(['submit', orderFile, '--submission-id', 'sub-queenctl-e2e']);
  assert.equal(submit.code, 0, submit.stderr);
  const receipt = JSON.parse(submit.stdout.trim());
  assert.deepEqual([receipt.submission_id, receipt.status, receipt.project_root], ['sub-queenctl-e2e', 'queued', targetDir]);
  assert.equal('work_order' in receipt, false);
  assert.match((await cli(['submit', orderFile, '--workflow', 'x'])).stderr, /removed with workflows/);
  assert.equal(await roomOpen(fx.request, receipt.job_id), true);

  // Two workers on different CLIs, both on the job's target and both given the work order.
  const scout = await cli(['spawn', receipt.job_id, 'scout', '--model', 'agy:gemini-3.8-flash-low', 'Scout it.']);
  assert.equal(scout.code, 0, scout.stderr);
  assert.ok(JSON.parse((await cli(['wait', receipt.job_id, '--quiet'])).stdout).reports.some((r) => r.worker === 'scout'));
  const coder = await cli(['spawn', receipt.job_id, 'coder', '--model', 'codex:gpt-6-luna@high', 'Code it.']);
  assert.equal(coder.code, 0, coder.stderr);
  assert.ok(JSON.parse((await cli(['wait', receipt.job_id, '--quiet'])).stdout).reports.some((r) => r.worker === 'coder'));
  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(executions.map((e) => e.cli), ['agy', 'codex']);
  assert.ok(executions.every((execution) => execution.cwd === targetDir));
  assert.ok(executions.every((execution) => execution.prompt.includes(workOrderText)));
  assert.ok(executions[1].args.includes('model_reasoning_effort=high'));

  assert.equal((await cli(['close', receipt.job_id, '--result', 'Scouted and coded.'])).code, 0);
  const wait = await cli(['wait', receipt.job_id]);
  assert.equal(wait.code, 0, wait.stderr);
  const final = JSON.parse(wait.stdout.trim());
  assert.deepEqual([final.job_id, final.submission_id, final.status, final.result, final.work_order], [receipt.job_id, 'sub-queenctl-e2e', 'succeeded', 'Scouted and coded.', workOrderText]);
  assert.deepEqual(final.node_runs.map((n) => [n.id, n.status]), [['scout', 'succeeded'], ['coder', 'succeeded']]);
});

test('submission targets are validated, and retries bind both exact work order and target', async (t) => {
  const fx = await fixture(t);
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: {
      id: 'workflow-target-binding',
      name: 'Target Binding',
      nodes: [{ id: 'worker', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Inspect.' }],
      edges: [],
    } }),
  });
  const firstTarget = path.join(fx.root, 'ordinary-folder');
  const secondTarget = path.join(fx.root, 'capture');
  const post = (projectRoot, submissionId = 'sub-target-binding') => fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Exact work order\n', project_root: projectRoot, submission_id: submissionId }),
  });

  const { response: invalidResponse, body: invalidBody } = await post(path.join(fx.root, 'missing-target'));
  assert.equal(invalidResponse.status, 400);
  assert.match(invalidBody.error, /invalid target directory/i);

  const { response, body: accepted } = await post(firstTarget);
  assert.equal(response.status, 202);
  assert.equal(accepted.project_root, firstTarget);
  const { response: replayResponse, body: replay } = await post(firstTarget);
  assert.equal(replayResponse.status, 200);
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.project_root, firstTarget);
  const { response: mismatchResponse, body: mismatch } = await post(secondTarget);
  assert.equal(mismatchResponse.status, 409);
  assert.match(mismatch.error, /different target directory/i);

  const { response: unsafeResponse, body: unsafe } = await post(path.join(fx.root, 'state'), 'sub-state-target');
  assert.equal(unsafeResponse.status, 400);
  assert.match(unsafe.error, /data directory must be outside/i);
});

test('dev service serves the UI at root in a non-Git directory', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-dev-ui-'));
  await Promise.all([
    mkdir(path.join(root, 'ordinary-folder')),
    mkdir(path.join(root, 'capture')),
    writeFile(path.join(root, 'fake-agy.mjs'), ''),
    writeFile(path.join(root, 'fake-codex.mjs'), ''),
  ]);
  const fx = await startService(t, root);
  const response = await fetch(fx.url);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Queen Orchestrator/);
  t.after(() => rm(root, { recursive: true, force: true }));
});

test('service starts above its data directory and accepts a CLI target beside it', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-service-parent-cwd-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    mkdir(path.join(root, 'ordinary-folder')),
    mkdir(path.join(root, 'capture')),
    mkdir(path.join(root, 'state')),
    writeFile(path.join(root, 'fake-agy.mjs'), '', { mode: 0o755 }),
    writeFile(path.join(root, 'fake-codex.mjs'), '', { mode: 0o755 }),
  ]);
  const fx = await startService(t, root, { QUEEN_PROJECT_ROOT: '' }, root);
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: {
      id: 'workflow-parent-cwd',
      name: 'Parent cwd target check',
      nodes: [{ id: 'worker', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Inspect.' }],
      edges: [],
    } }),
  });

  const workOrder = path.join(root, 'work-order.md');
  await writeFile(workOrder, '## Objective\n\nSubmit from a child directory.\n');
  const defaultUiSubmission = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Unsafe default target.' }),
  });
  assert.equal(defaultUiSubmission.response.status, 400);
  assert.match(defaultUiSubmission.body.error, /invalid target directory/i);

  const cli = spawn(process.execPath, [path.join(repoRoot, 'src/cli.js'), 'submit', workOrder], {
    cwd: path.join(root, 'ordinary-folder'),
    env: { ...process.env, QUEEN_URL: fx.url, QUEEN_DATA_DIR: path.join(root, 'state') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  cli.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  cli.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const [code] = await once(cli, 'exit');
  assert.equal(code, 0, stderr);
  assert.equal(JSON.parse(stdout.trim()).project_root, path.join(root, 'ordinary-folder'));
});

test('skill import validates SKILL.md, copies complete folder without altering source, and lists warehouse skills', async (t) => {
  const fx = await fixture(t);
  const skillsSource = path.join(fx.root, 'source-skills');
  const skillDir = path.join(skillsSource, 'sample-skill');
  const scriptsDir = path.join(skillDir, 'scripts');
  await mkdir(scriptsDir, { recursive: true });

  const skillMdContent = `---
name: sample-skill
description: A verified test skill for file operations
---
# Sample Skill

Instructions go here.
`;
  const helperScript = '#!/bin/bash\necho "helper active"';
  await writeFile(path.join(skillDir, 'SKILL.md'), skillMdContent);
  await writeFile(path.join(scriptsDir, 'run.sh'), helperScript);

  // Import valid skill
  const { response: importResp, body: imported } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: skillDir }),
  });
  assert.equal(importResp.status, 200);
  assert.equal(imported.ok, true);
  assert.equal(imported.skill.name, 'sample-skill');
  assert.equal(imported.skill.description, 'A verified test skill for file operations');

  // Verify complete folder copy including scripts
  const warehouseSkillDir = path.join(fx.root, 'state', 'warehouse', 'skills', imported.skill.id);
  const copiedMd = await readFile(path.join(warehouseSkillDir, 'SKILL.md'), 'utf8');
  assert.equal(copiedMd, skillMdContent);
  const copiedScript = await readFile(path.join(warehouseSkillDir, 'scripts', 'run.sh'), 'utf8');
  assert.equal(copiedScript, helperScript);

  // Verify source folder is untouched
  const originalMd = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8');
  assert.equal(originalMd, skillMdContent);

  // List skills
  const { response: listResp, body: listData } = await fx.request('/v1/warehouse/skills');
  assert.equal(listResp.status, 200);
  assert.equal(listData.skills.length, 1);
  assert.equal(listData.skills[0].id, imported.skill.id);

  // Validation failure cases:
  // Non-existent path
  const { response: err1 } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: path.join(fx.root, 'non-existent') }),
  });
  assert.equal(err1.status, 400);

  // Folder without SKILL.md
  const emptyFolder = path.join(skillsSource, 'empty-folder');
  await mkdir(emptyFolder, { recursive: true });
  const { response: err2 } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: emptyFolder }),
  });
  assert.equal(err2.status, 400);

  // Folder with SKILL.md missing name or description
  const badSkillDir = path.join(skillsSource, 'bad-skill');
  await mkdir(badSkillDir, { recursive: true });
  await writeFile(path.join(badSkillDir, 'SKILL.md'), '# No frontmatter\nJust body');
  const { response: err3 } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: badSkillDir }),
  });
  assert.equal(err3.status, 400);
});

test('skill import rejects self-import and name collisions without deleting warehouse files', async (t) => {
  const fx = await fixture(t);
  const skillsSource = path.join(fx.root, 'source-skills');
  const skillDir = path.join(skillsSource, 'safe-skill');
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), `---
name: safe-skill
description: A safe skill for collision testing
---
# Safe Skill Body
`);

  // First import succeeds
  const { response: r1, body: b1 } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: skillDir }),
  });
  assert.equal(r1.status, 200);
  assert.equal(b1.ok, true);

  const warehouseSkillDir = path.join(fx.root, 'state', 'warehouse', 'skills', b1.skill.id);
  const warehouseContent = await readFile(path.join(warehouseSkillDir, 'SKILL.md'), 'utf8');

  // Attempt self-import from within the warehouse
  const { response: rSelf, body: bSelf } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: warehouseSkillDir }),
  });
  assert.equal(rSelf.status, 400);
  assert.match(bSelf.error, /self-import/i);

  // Assert warehouse file was NOT deleted by self-import attempt
  const warehouseContentAfter = await readFile(path.join(warehouseSkillDir, 'SKILL.md'), 'utf8');
  assert.equal(warehouseContentAfter, warehouseContent);

  // Attempt duplicate/colliding import from a different directory with same name
  const otherDir = path.join(skillsSource, 'other-location');
  await mkdir(otherDir, { recursive: true });
  await writeFile(path.join(otherDir, 'SKILL.md'), `---
name: safe-skill
description: Different description
---
# Different Body
`);
  const { response: rCollision, body: bCollision } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: otherDir }),
  });
  assert.equal(rCollision.status, 400);
  assert.match(bCollision.error, /already exists/i);

  // Assert original warehouse content was NOT overwritten
  const finalWarehouseContent = await readFile(path.join(warehouseSkillDir, 'SKILL.md'), 'utf8');
  assert.equal(finalWarehouseContent, warehouseContent);
});

test('skill import and spawning reject symlinks to keep job copies self-contained', async (t) => {
  const fx = await fixture(t);
  const skillsSource = path.join(fx.root, 'symlink-skills');
  const outsideFile = path.join(fx.root, 'outside-target.txt');
  await writeFile(outsideFile, 'External secret content');

  const symlinkSkillDir = path.join(skillsSource, 'symlink-skill');
  const refsDir = path.join(symlinkSkillDir, 'references');
  await mkdir(refsDir, { recursive: true });
  await writeFile(path.join(symlinkSkillDir, 'SKILL.md'), `---
name: symlink-skill
description: Skill containing a symbolic link
---
# Symlink Skill Body
`);
  await symlink(outsideFile, path.join(refsDir, 'external.txt'));

  // Import must reject symlink
  const { response: rImport, body: bImport } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: symlinkSkillDir }),
  });
  assert.equal(rImport.status, 400);
  assert.match(bImport.error, /symbolic link/i);

  // Test snapshotting rejection if a warehouse skill contains a symlink
  const cleanSkillDir = path.join(skillsSource, 'clean-skill');
  await mkdir(cleanSkillDir, { recursive: true });
  await writeFile(path.join(cleanSkillDir, 'SKILL.md'), `---
name: clean-skill
description: Clean skill
---
# Clean Skill Body
`);
  const { body: bClean } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: cleanSkillDir }),
  });

  // Inject a symlink into warehouse directory directly
  const warehouseSkillDir = path.join(fx.root, 'state', 'warehouse', 'skills', bClean.skill.id);
  await symlink(outsideFile, path.join(warehouseSkillDir, 'injected-symlink.txt'));

  // Spawning a worker with that skill is refused: the job copy would not be self-contained.
  const jobId = await openJob(fx.request, { submissionId: 'sub-snap-symlink' });
  assert.equal(await roomOpen(fx.request, jobId), true);
  const { response: rSpawn, body: bSpawn } = await fx.request(`/v1/jobs/${jobId}/room/spawn`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...SOLO_WORKER, skills: [bClean.skill.id] }),
  });
  assert.equal(rSpawn.status, 400);
  assert.match(bSpawn.error, /symbolic link/i);
});

test('skill import is atomic: aborted or failed staging leaves no partial folder blocking retry', async (t) => {
  const fx = await fixture(t);
  const skillsSource = path.join(fx.root, 'atomic-skills');
  const skillDir = path.join(skillsSource, 'atomic-skill');
  const refsDir = path.join(skillDir, 'references');
  await mkdir(refsDir, { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), `---
name: atomic-skill
description: Tests atomic staging and clean rollback on failure
---
# Atomic Skill
`);

  // Inject an illegal symlink to cause failure during import validation
  const outsideFile = path.join(fx.root, 'outside-temp.txt');
  await writeFile(outsideFile, 'Temporary external file');
  const badLink = path.join(refsDir, 'bad-link.txt');
  await symlink(outsideFile, badLink);

  // Import attempt fails
  const { response: rFail, body: bFail } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: skillDir }),
  });
  assert.equal(rFail.status, 400);
  assert.match(bFail.error, /symbolic link/i);

  // Assert target warehouse directory does not exist and no staging folders linger
  const targetDir = path.join(fx.root, 'state', 'warehouse', 'skills', 'atomic-skill');
  await assert.rejects(readFile(path.join(targetDir, 'SKILL.md')));

  // Remove the problematic symlink
  await rm(badLink);

  // Immediate retry must succeed and NOT be blocked by any bogus "already exists" collision
  const { response: rRetry, body: bRetry } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: skillDir }),
  });
  assert.equal(rRetry.status, 200);
  assert.equal(bRetry.ok, true);
  assert.equal(bRetry.skill.id, 'atomic-skill');

  const publishedMd = await readFile(path.join(targetDir, 'SKILL.md'), 'utf8');
  assert.ok(publishedMd.includes('Tests atomic staging'));
});

test('workers get a job-scoped token that cannot change workers, skills, personalities or jobs', async (t) => {
  const fx = await fixture(t);
  const jobId = await submitSoloAgyJob(fx.request, 'sub-worker-scope');
  assert.equal((await waitJob(fx.request, jobId)).status, 'succeeded');
  const workerToken = (await readFile(path.join(fx.root, 'capture', 'worker-tokens.txt'), 'utf8')).trim().split('\n')[0];
  const serviceToken = (await readFile(path.join(fx.root, 'state', 'service.token'), 'utf8')).trim();
  assert.ok(workerToken.startsWith('queen-worker.'));
  assert.notEqual(workerToken, serviceToken);
  assert.ok(!workerToken.includes(serviceToken));

  const asWorker = (route, options = {}) => fx.request(route, { ...options, headers: { 'content-type': 'application/json', ...options.headers, authorization: `Bearer ${workerToken}` } });
  assert.equal((await asWorker(`/v1/jobs/${jobId}`)).response.status, 200);
  assert.equal((await asWorker('/v1/workers')).response.status, 200);

  const denied = [
    ['/v1/workers/save', 'POST', { id: 'worker-made', description: 'x', source: SOLO_WORKER }],
    ['/v1/workers/w1/archive', 'POST', {}],
    ['/v1/settings/shipped-templates', 'PUT', { enabled: true }],
    [`/v1/jobs/${jobId}/room/spawn`, 'POST', SOLO_WORKER],
    ['/v1/gui/jobs', 'POST', { work_order: 'Nested job.', submission_id: 'nested' }],
    [`/v1/jobs/${jobId}/cancel`, 'POST', {}],
    ['/v1/warehouse/skills/import', 'POST', { path: fx.root }],
    ['/v1/personality', 'PUT', { id: 'autopilot' }],
    ['/v1/service/shutdown', 'POST', {}],
    [`/v1/jobs/another-job/nodes/w1/handoff`, 'POST', { handoff: 'x' }],
  ];
  for (const [route, method, body] of denied) {
    const { response, body: reply } = await asWorker(route, { method, body: body && JSON.stringify(body) });
    assert.equal(response.status, 403, `${method} ${route}`);
    assert.match(reply.error, /managed by the Queen only/);
  }
  const forged = await fx.request(`/v1/jobs/${jobId}/cancel`, { method: 'POST', headers: { authorization: `Bearer queen-worker.${jobId}.forged` } });
  assert.equal(forged.response.status, 401);
  assert.equal((await fx.request('/v1/workers/worker-made')).response.status, 404);
});

test('job events stream live over SSE from submission to completion', async (t) => {
  const fx = await fixture(t);
  const token = (await readFile(path.join(fx.root, 'state', 'service.token'), 'utf8')).trim();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`${fx.url}/v1/jobs/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') || '', /text\/event-stream/);

  const frames = [];
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const terminal = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE stream closed before the job finished.');
      buffer += decoder.decode(value, { stream: true });
      let separator;
      while ((separator = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        if (!frame || frame.startsWith(':')) continue;
        const lines = frame.split('\n');
        const event = lines.find((line) => line.startsWith('event: '))?.slice(7);
        const data = lines.find((line) => line.startsWith('data: '))?.slice(6);
        if (!data) continue;
        const job = JSON.parse(data);
        frames.push({ event, job });
        if (TERMINAL_STATUSES.includes(job.status)) return job;
      }
    }
  })();
  terminal.catch(() => {});

  const accepted = { job_id: await soloJob(fx.request, { workOrder: 'SSE live update work order.' }) };

  const finished = await Promise.race([
    terminal,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for SSE job events.')), 8_000)),
  ]);

  assert.equal(finished.job_id, accepted.job_id);
  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.node_runs[0].status, 'succeeded');

  const created = frames.find((entry) => entry.event === 'job-created' && entry.job.job_id === accepted.job_id);
  assert.ok(created, 'expected a job-created event for the submitted job');
  assert.equal(created.job.status, 'queued');

  const running = frames.find((entry) => entry.event === 'job-updated'
    && entry.job.job_id === accepted.job_id
    && entry.job.node_runs[0]?.id === 'w1'
    && entry.job.node_runs[0]?.status === 'running');
  assert.ok(running, 'expected a job-updated event with the worker running');
  controller.abort();
});


test('model catalog lists live AGY and Codex models with hidden entries filtered', async (t) => {
  const fx = await fixture(t);
  const { response, body } = await fx.request('/v1/models');
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(body.agy));
  assert.ok(Array.isArray(body.codex));
  assert.ok(Array.isArray(body.opencode));
  assert.deepEqual(body.agy.map((m) => m.id), ['gemini-3.8-flash-low', 'gemini-3.8-flash-high']);
  assert.equal(body.agy[0].label, 'Gemini 3.8 Flash (Low)');
  // Hidden Codex entries (codex-auto-review) are filtered out.
  assert.deepEqual(body.codex.map((m) => m.id), ['gpt-6-luna', 'gpt-6-astra']);
  // Claude Code has no listing command: its aliases come once the CLI answers.
  assert.deepEqual(body.claude.slice(0, 4).map((m) => m.id), ['fable', 'opus', 'sonnet', 'haiku']);
  assert.deepEqual(body.errors, {});
  const luna = body.codex.find((m) => m.id === 'gpt-6-luna');
  assert.equal(luna.default_effort, 'medium');
  assert.deepEqual(luna.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  const astra = body.codex.find((m) => m.id === 'gpt-6-astra');
  assert.equal(astra.default_effort, 'low');
  assert.deepEqual(astra.efforts, ['low', 'medium', 'ultra']);
  assert.deepEqual(body.opencode.map((m) => [m.id, m.provider]), [
    ['openai/gpt-6-luna', 'openai'],
    ['openai/gpt-6-luna/reasoning', 'openai'],
    ['anthropic/claude-4-sonnet', 'anthropic'],
  ]);
  assert.deepEqual(body.opencode.map((m) => m.variants), [
    ['none', 'low', 'medium'],
    [],
    ['high', 'custom/fast'],
  ]);

  const { response: agyResp, body: agyBody } = await fx.request('/v1/models?type=agy');
  assert.equal(agyResp.status, 200);
  assert.ok(Array.isArray(agyBody.models));
  assert.equal(agyBody.models.length, 2);

  const { response: codexResp, body: codexBody } = await fx.request('/v1/models?type=codex');
  assert.equal(codexResp.status, 200);
  assert.ok(Array.isArray(codexBody.models));
  assert.equal(codexBody.models.length, 2);

  const { response: refreshResp } = await fx.request('/v1/models?type=opencode&refresh=1');
  assert.equal(refreshResp.status, 200);
  const modelCalls = (await readFile(path.join(fx.root, 'capture', 'model-calls.txt'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const directoryParam = `location[directory]=${path.join(fx.root, 'ordinary-folder')}`;
  assert.deepEqual(modelCalls.map((call) => call.args), [['api', 'model.list', '--param', directoryParam], ['api', 'model.list', '--param', directoryParam]]);
  assert.ok(modelCalls.every((call) => call.cwd === path.join(fx.root, 'ordinary-folder') && call.PWD === call.cwd));
});

test('OpenCode model discovery failure is isolated from AGY and Codex', async (t) => {
  const fx = await fixture(t, { opencodePath: path.join(os.tmpdir(), 'missing-queen-opencode') });
  const { body } = await fx.request('/v1/models');
  assert.equal(body.agy.length, 2);
  assert.equal(body.codex.length, 2);
  assert.deepEqual(body.opencode, []);
  assert.match(body.errors.opencode, /Could not find|ENOENT|spawn/i);
  assert.equal(body.errors.agy, undefined);
  assert.equal(body.errors.codex, undefined);
});

test('OpenCode keeps discovered IDs when variant metadata is malformed', async (t) => {
  const fx = await fixture(t, { opencodeBadCatalog: true });
  const { body } = await fx.request('/v1/models?type=opencode');
  assert.deepEqual(body.models, [{ id: 'broken/provider', provider: 'broken', label: 'broken/provider', variants: [] }]);
  assert.equal(body.error, null);
});

async function submitSoloAgyJob(request, submissionId) {
  return soloJob(request, { workOrder: 'Observe this run.', submissionId });
}

test('run observability: blocked worker and provider failure are visibly different', async (t) => {
  const blockedFx = await fixture(t, { agyBlocked: true });
  const blockedId = await submitSoloAgyJob(blockedFx.request, 'sub-observability-blocked');
  const blockedJob = await waitJob(blockedFx.request, blockedId);
  assert.equal(blockedJob.status, 'failed');
  assert.equal(blockedJob.node_runs[0].error_category, 'worker_blocked');
  assert.match(blockedJob.node_runs[0].error, /could not complete the work/i);
  const { body: blockedEvents } = await blockedFx.request(`/v1/jobs/${blockedId}/events?limit=500`);
  assert.ok(blockedEvents.events.some((e) => e.type === 'node.blocked'), 'expected a node.blocked event');
  assert.equal(blockedEvents.events.some((e) => e.type === 'node.failed' && e.node_id === 'w1'), false);
  const { body: blockedSummary } = await blockedFx.request(`/v1/jobs/${blockedId}/summary`);
  assert.equal(blockedSummary.error_category, 'worker_blocked');

  const failedFx = await fixture(t, { agyFails: true });
  const failedId = await submitSoloAgyJob(failedFx.request, 'sub-observability-failed');
  const failedJob = await waitJob(failedFx.request, failedId);
  assert.equal(failedJob.status, 'failed');
  assert.equal(failedJob.node_runs[0].error_category, 'provider_failure');
  assert.equal(failedJob.node_runs[0].exit?.code, 19);
  const { body: failedSummary } = await failedFx.request(`/v1/jobs/${failedId}/summary`);
  assert.equal(failedSummary.error_category, 'provider_failure');
});

test('run observability: timeout and malformed output are classified', async (t) => {
  await t.test('hang classifies as timeout', async (st) => {
    const fx = await fixture(st, { agyHang: true });
    const jobId = await submitSoloAgyJob(fx.request, 'sub-observability-timeout');
    const job = await waitJob(fx.request, jobId);
    assert.equal(job.status, 'failed');
    assert.equal(job.node_runs[0].error_category, 'timeout');
    assert.equal(job.node_runs[0].exit?.timedOut, true);
    assert.match(job.error, /time limit/i);
  });
  await t.test('malformed output classifies as contract violation', async (st) => {
    const fx = await fixture(st, { agyMalformed: true });
    const jobId = await submitSoloAgyJob(fx.request, 'sub-observability-malformed');
    const job = await waitJob(fx.request, jobId);
    assert.equal(job.status, 'failed');
    assert.equal(job.node_runs[0].error_category, 'contract_violation');
    assert.match(job.error, /malformed/i);
  });
});

test('run observability: reconnect restores the full timeline from persisted events', async (t) => {
  const fx = await fixture(t);
  const jobId = await submitSoloAgyJob(fx.request, 'sub-observability-reconnect');
  const job = await waitJob(fx.request, jobId);
  assert.equal(job.status, 'succeeded');

  // Simulate a client that missed every SSE frame: only job detail, paged
  // events, and summary may be used to rebuild the timeline.
  const seen = [];
  let after = 0;
  for (let page = 0; page < 10; page += 1) {
    const { body } = await fx.request(`/v1/jobs/${jobId}/events?after_seq=${after}&limit=3`);
    seen.push(...body.events);
    if (body.events.length === 0 || body.next_after_seq === after) break;
    after = body.next_after_seq;
  }
  const types = seen.map((e) => e.type);
  assert.ok(types.includes('job.accepted'));
  assert.ok(types.includes('job.finished'));
  assert.equal(new Set(seen.map((e) => e.seq)).size, seen.length, 'expected no duplicated events across pages');
  const { body: summary } = await fx.request(`/v1/jobs/${jobId}/summary`);
  assert.equal(summary.status, job.status);
  assert.equal(summary.nodes.length, job.node_runs.length);
  assert.equal(summary.nodes[0].started_at, job.node_runs[0].started_at);
  assert.equal(summary.nodes[0].finished_at, job.node_runs[0].finished_at);
  assert.equal(summary.nodes[0].duration_ms, job.node_runs[0].duration_ms);
  assert.ok(job.node_runs[0].started_at && job.node_runs[0].finished_at, 'expected a restorable per-worker timeline');
});

test('run observability: diagnostics are bounded and secrets are redacted', async (t) => {
  const spamFx = await fixture(t, { agySpam: true });
  const spamId = await submitSoloAgyJob(spamFx.request, 'sub-observability-spam');
  const spamJob = await waitJob(spamFx.request, spamId);
  assert.equal(spamJob.status, 'succeeded');
  const { body: spamEvents } = await spamFx.request(`/v1/jobs/${spamId}/events?limit=500`);
  const diagnostics = spamEvents.events.filter((e) => e.type === 'node.diagnostic');
  assert.ok(diagnostics.length > 0, 'expected tool/step diagnostics to be retained');
  assert.ok(diagnostics.length <= 50, `expected bounded diagnostics, got ${diagnostics.length}`);
  assert.ok(spamEvents.events.length <= 210, `expected bounded history, got ${spamEvents.events.length}`);
  for (const event of diagnostics) {
    // Default-deny payloads: kind/tool metadata only, never process content.
    assert.ok(['step', 'tool', 'process'].includes(event.payload.kind));
    assert.equal(typeof event.payload.display, 'string');
    assert.equal('message' in event.payload, false, 'expected no raw process text in diagnostics');
    assert.equal('text' in event.payload, false, 'expected no raw process text in diagnostics');
  }

  const secretFx = await fixture(t, { agySecretStderr: true });
  const secretId = await submitSoloAgyJob(secretFx.request, 'sub-observability-secret');
  const secretJob = await waitJob(secretFx.request, secretId);
  assert.equal(secretJob.status, 'failed');
  assert.match(secretJob.error, /exited with code 19/, 'expected a safe exit template without stderr content');
  assert.ok(typeof secretJob.node_runs[0].exit?.stderr_bytes === 'number', 'expected stderr volume metadata without content');
  const { body: secretEvents } = await secretFx.request(`/v1/jobs/${secretId}/events?limit=500`);
  const dumped = JSON.stringify({ job: secretJob, events: secretEvents.events });
  assert.equal(dumped.includes('sk-live-SECRET1234567890'), false, 'expected bearer secret to be withheld');
  assert.equal(dumped.includes('abcdef1234567890'), false, 'expected api key to be withheld');
});

test('run observability: legacy jobs report unknown history instead of zeroes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-observability-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    mkdir(path.join(root, 'ordinary-folder')),
    mkdir(path.join(root, 'capture')),
    mkdir(path.join(root, 'state')),
    writeFile(path.join(root, 'fake-agy.mjs'), ''),
    writeFile(path.join(root, 'fake-codex.mjs'), ''),
  ]);
  const db = new DatabaseSync(path.join(root, 'state', 'queen.sqlite'));
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE jobs (job_id TEXT PRIMARY KEY, submission_id TEXT NOT NULL UNIQUE, work_order TEXT NOT NULL, profile_instructions TEXT NOT NULL, status TEXT NOT NULL, activity TEXT NOT NULL, result_json TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);');
  db.prepare('INSERT INTO jobs VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'legacy-observability', 'legacy-observability-sub', 'read order', 'legacy instructions', 'succeeded',
    'Discovery completed', JSON.stringify({ summary: 'legacy' }), null, new Date().toISOString(), new Date().toISOString()
  );
  db.close();

  const fx = await startService(t, root);
  const { body: job } = await fx.request('/v1/jobs/legacy-observability');
  assert.equal(job.status, 'succeeded');
  const { body: summary } = await fx.request('/v1/jobs/legacy-observability/summary');
  assert.equal(summary.queue_ms, null);
  assert.deepEqual(summary.nodes, []);
  const { body: events } = await fx.request('/v1/jobs/legacy-observability/events');
  assert.deepEqual(events.events, []);
});

test('run observability: health separates service readiness from adapter discovery', async (t) => {
  const fx = await fixture(t);
  const health = await (await fetch(`${fx.url}/v1/health`)).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.service.ready, true);
  assert.equal(health.agy_available, true);
  assert.equal(health.adapters.agy.executable, true);
  assert.equal(health.adapters.codex.executable, true);
  assert.equal(health.adapters.opencode.executable, true);
  assert.equal(health.adapters.agy.discovery.checked, false);
  assert.match(health.note, /does not imply provider account/i);
  await fx.request('/v1/models');
  const refreshed = await (await fetch(`${fx.url}/v1/health`)).json();
  assert.equal(refreshed.adapters.agy.discovery.checked, true);
  assert.equal(refreshed.adapters.agy.discovery.ok, true);
});

test('queenctl events and summary inspect the same run as the API', async (t) => {
  const fx = await fixture(t);
  const jobId = await submitSoloAgyJob(fx.request, 'sub-observability-cli');
  const job = await waitJob(fx.request, jobId);
  assert.equal(job.status, 'succeeded');

  async function runCli(cliArgs) {
    const cliProc = spawn(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...cliArgs], {
      cwd: path.join(fx.root, 'ordinary-folder'),
      env: { ...process.env, QUEEN_URL: fx.url, QUEEN_DATA_DIR: path.join(fx.root, 'state') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    cliProc.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    cliProc.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    const [code] = await once(cliProc, 'exit');
    return { code, stdout, stderr };
  }

  const events = await runCli(['events', jobId]);
  assert.equal(events.code, 0, events.stderr);
  const eventsBody = JSON.parse(events.stdout.trim());
  assert.equal(eventsBody.job_id, jobId);
  assert.ok(eventsBody.events.length > 0);
  assert.ok(eventsBody.events.some((e) => e.type === 'job.finished'));

  const summary = await runCli(['summary', jobId]);
  assert.equal(summary.code, 0, summary.stderr);
  const summaryBody = JSON.parse(summary.stdout.trim());
  assert.equal(summaryBody.job_id, jobId);
  assert.equal(summaryBody.status, 'succeeded');
  assert.equal(summaryBody.nodes.length, job.node_runs.length);
  assert.equal(summaryBody.nodes[0].duration_ms, job.node_runs[0].duration_ms);
});

async function openSse(t, fx) {
  const token = (await readFile(path.join(fx.root, 'state', 'service.token'), 'utf8')).trim();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`${fx.url}/v1/jobs/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  return { reader: stream.body.getReader(), decoder: new TextDecoder(), buffer: '', controller };
}

async function readFramesUntilTerminal(open, jobId, timeoutMs = 15_000) {
  const frames = [];
  let terminal = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { value, done } = await open.reader.read();
    if (done) break;
    open.buffer += open.decoder.decode(value, { stream: true });
    let separator;
    while ((separator = open.buffer.indexOf('\n\n')) !== -1) {
      const frame = open.buffer.slice(0, separator);
      open.buffer = open.buffer.slice(separator + 2);
      if (!frame || frame.startsWith(':')) continue;
      const lines = frame.split('\n');
      const event = lines.find((line) => line.startsWith('event: '))?.slice(7);
      const data = lines.find((line) => line.startsWith('data: '))?.slice(6);
      if (!data) continue;
      const job = JSON.parse(data);
      if (job.job_id !== jobId) continue;
      frames.push({ event, job });
      if (TERMINAL_STATUSES.includes(job.status)) terminal = { event, job };
    }
    if (terminal) break;
  }
  open.controller.abort();
  return { frames, terminal };
}

test('run observability: terminal SSE broadcast carries the final event cursor', async (t) => {
  const fx = await fixture(t);
  const sse = await openSse(t, fx);
  const jobId = await submitSoloAgyJob(fx.request, 'sub-observability-terminal-cursor');
  const { terminal } = await readFramesUntilTerminal(sse, jobId);
  assert.ok(terminal, 'expected a terminal live frame for the job');
  const { body: eventsBody } = await fx.request(`/v1/jobs/${jobId}/events?limit=500`);
  assert.ok(eventsBody.events.some((e) => e.type === 'job.finished'), 'expected a durable finish event');
  assert.equal(
    terminal.job.last_event_seq, eventsBody.last_event_seq,
    'live terminal cursor must include the final durable event'
  );
  const finished = eventsBody.events.find((e) => e.type === 'job.finished');
  assert.ok(finished.seq <= terminal.job.last_event_seq, 'final event must be covered by the live cursor');
});

test('run observability: arbitrary opaque secrets in process output are not persisted', async (t) => {
  const fx = await fixture(t, { coderSecretStderr: true });
  const sse = await openSse(t, fx);
  const accepted = { job_id: await soloJob(fx.request, { workOrder: 'Handle secrets safely.', submissionId: 'sub-observability-opaque',
    worker: { id: 'w1', name: 'Worker', type: 'codex', model: 'gpt-6-luna', instructions: 'Do the work.' } }) };
  const { frames } = await readFramesUntilTerminal(sse, accepted.job_id);
  assert.ok(frames.length > 0, 'expected live frames for the secret-bearing run');
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  const { body: eventsBody } = await fx.request(`/v1/jobs/${accepted.job_id}/events?limit=500`);
  const dumped = JSON.stringify({ activity: job.activity, job, events: eventsBody.events, frames });
  for (const secret of ['password hunter2', 'opaque-arbitrary-secret-xyz-987', 'tok_abc123XYZ789']) {
    assert.equal(dumped.includes(secret), false, `expected untrusted secret '${secret}' to be withheld everywhere`);
  }
  // Useful metadata survives: kind labels, tool activity, byte counts, exit info.
  const activityDisplays = eventsBody.events
    .filter((e) => e.type === 'node.activity' || e.type === 'node.diagnostic')
    .map((e) => e.payload.display);
  assert.ok(activityDisplays.length > 0, 'expected retained process signals');
  for (const display of activityDisplays) {
    assert.match(display, /^(process output|tool activity|step update)( [\w-]+)? #\d+$/);
  }
});

test('run observability: activity bursts do not flood SSE', async (t) => {
  const fx = await fixture(t, { agySpam: true });
  const sse = await openSse(t, fx);
  const jobId = await submitSoloAgyJob(fx.request, 'sub-observability-burst');
  const { frames, terminal } = await readFramesUntilTerminal(sse, jobId);
  const job = await waitJob(fx.request, jobId);
  assert.equal(job.status, 'succeeded');
  assert.ok(terminal, 'expected the throttled stream to still deliver terminal state');
  assert.equal(terminal.job.status, 'succeeded');
  assert.ok(
    frames.length <= 15,
    `expected a bounded live frame count during a 150-activity burst, got ${frames.length}`
  );
});

test('run observability: terminal jobs settle with no further writes', async (t) => {
  const fx = await fixture(t, { agySpam: true });
  const jobId = await submitSoloAgyJob(fx.request, 'sub-observability-settle');
  const job = await waitJob(fx.request, jobId);
  assert.equal(job.status, 'succeeded');
  const first = await fx.request(`/v1/jobs/${jobId}/events?limit=500`);
  // Past the activity throttle, broadcast, and sampling windows: leftover
  // per-job runtime state must not produce further events or updates.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const second = await fx.request(`/v1/jobs/${jobId}/events?limit=500`);
  assert.equal(second.body.events.length, first.body.events.length, 'expected no post-terminal events');
  assert.equal(second.body.last_event_seq, first.body.last_event_seq, 'expected a stable terminal cursor');
  const { body: again } = await fx.request(`/v1/jobs/${jobId}`);
  assert.equal(again.updated_at, job.updated_at, 'expected no post-terminal job updates');
});

test('sse heartbeat uses the bounded sink and dead clients are released', async (t) => {
  const fx = await fixture(t, { sseHeartbeatMs: '50' });
  const sse = await openSse(t, fx);
  // Heartbeats arrive on the live connection through the sink path.
  const rawFrames = [];
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && !rawFrames.some((frame) => frame.startsWith(':'))) {
    const { value, done } = await sse.reader.read();
    if (done) break;
    sse.buffer += sse.decoder.decode(value, { stream: true });
    let separator;
    while ((separator = sse.buffer.indexOf('\n\n')) !== -1) {
      rawFrames.push(sse.buffer.slice(0, separator));
      sse.buffer = sse.buffer.slice(separator + 2);
    }
  }
  assert.ok(rawFrames.some((frame) => frame.startsWith(':')), 'expected a heartbeat comment on the live stream');
  // Abruptly dropping the client must not wedge the service: the heartbeat
  // cleanup releases the connection and later streams still get job frames.
  sse.controller.abort();
  const jobId = await submitSoloAgyJob(fx.request, 'sub-sse-heartbeat-cleanup');
  const job = await waitJob(fx.request, jobId);
  assert.equal(job.status, 'succeeded');
  const sse2 = await openSse(t, fx);
  const jobId2 = await submitSoloAgyJob(fx.request, 'sub-sse-heartbeat-aftermath');
  const { terminal } = await readFramesUntilTerminal(sse2, jobId2);
  assert.ok(terminal, 'expected live frames on a fresh stream after a dead client');
  assert.equal(terminal.job.status, 'succeeded');
});

async function submitJobWithTarget(request, { workOrder, submissionId, projectRoot, nodes }) {
  return soloJob(request, { workOrder, submissionId, projectRoot, worker: nodes?.[0] || SOLO_WORKER });
}

function soloNode(id = 'w1') {
  return [{ id, name: 'Solo', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do the work.' }];
}

test('durable control: same target never runs concurrently, second waits with position', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 1200 });
  const target = path.join(fx.root, 'ordinary-folder');
  const nodes = soloNode();
  const firstId = await submitJobWithTarget(fx.request, { workOrder: 'First same-target.', submissionId: 'sub-task2-same-1', projectRoot: target, nodes });
  const secondId = await submitJobWithTarget(fx.request, { workOrder: 'Second same-target.', submissionId: 'sub-task2-same-2', projectRoot: target });
  // Let the dispatcher claim the first job.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const { body: secondQueued } = await fx.request(`/v1/jobs/${secondId}`);
  assert.equal(secondQueued.status, 'queued');
  assert.equal(secondQueued.queue_position, 1);
  assert.match(secondQueued.wait_reason || '', /waiting for target/i);
  const { body: secondSummary } = await fx.request(`/v1/jobs/${secondId}/summary`);
  assert.equal(secondSummary.queue_position, 1);
  assert.match(secondSummary.wait_reason || '', /waiting for target/i);
  const first = await waitJob(fx.request, firstId);
  const second = await waitJob(fx.request, secondId);
  assert.equal(first.status, 'succeeded');
  assert.equal(second.status, 'succeeded');
  assert.ok(Date.parse(first.node_runs[0].finished_at) <= Date.parse(second.node_runs[0].started_at), 'expected serialized workers on one target');
});

test('durable control: different targets may run up to the global limit', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 1200 });
  const targetA = path.join(fx.root, 'ordinary-folder');
  const targetB = path.join(fx.root, 'capture');
  const targetC = path.join(fx.root, 'state', 'probe-target');
  await mkdir(targetC, { recursive: true });
  const nodes = soloNode();
  const idA = await submitJobWithTarget(fx.request, { workOrder: 'Cross A.', submissionId: 'sub-task2-cross-a', projectRoot: targetA, nodes });
  const idB = await submitJobWithTarget(fx.request, { workOrder: 'Cross B.', submissionId: 'sub-task2-cross-b', projectRoot: targetB });
  const idC = await submitJobWithTarget(fx.request, { workOrder: 'Cross C.', submissionId: 'sub-task2-cross-c', projectRoot: targetC });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const [{ body: jobA }, { body: jobB }, { body: jobC }] = await Promise.all([
    fx.request(`/v1/jobs/${idA}`),
    fx.request(`/v1/jobs/${idB}`),
    fx.request(`/v1/jobs/${idC}`),
  ]);
  const runningCount = [jobA, jobB, jobC].filter((j) => j.status === 'running').length;
  assert.ok(runningCount >= 2, `expected at least 2 concurrent runs, got ${runningCount}`);
  assert.equal(jobC.status, 'queued');
  assert.match(jobC.wait_reason || '', /waiting for capacity/i);
  const { body: health } = await fx.request('/v1/health');
  assert.equal(health.dispatcher.max_active_jobs, 2);
  assert.equal(health.dispatcher.active_jobs, 2);
  const [a, b, c] = await Promise.all([waitJob(fx.request, idA), waitJob(fx.request, idB), waitJob(fx.request, idC)]);
  assert.equal(a.status, 'succeeded');
  assert.equal(b.status, 'succeeded');
  assert.equal(c.status, 'succeeded');
});

test('durable control: canceling a queued job never starts it', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 1500 });
  const target = path.join(fx.root, 'ordinary-folder');
  const nodes = soloNode();
  const firstId = await submitJobWithTarget(fx.request, { workOrder: 'Hold the target.', submissionId: 'sub-task2-cancelq-1', projectRoot: target, nodes });
  const secondId = await submitJobWithTarget(fx.request, { workOrder: 'Queued cancel me.', submissionId: 'sub-task2-cancelq-2', projectRoot: target });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const { body: before } = await fx.request(`/v1/jobs/${secondId}`);
  assert.equal(before.status, 'queued');
  const { response: cancelResp, body: cancelBody } = await fx.request(`/v1/jobs/${secondId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'No longer needed.' }),
  });
  assert.equal(cancelResp.status, 200);
  assert.equal(cancelBody.job.status, 'canceled');
  const canceled = await waitJob(fx.request, secondId);
  assert.equal(canceled.status, 'canceled');
  assert.match(canceled.error || '', /partial file changes may remain/i);
  const { body: events } = await fx.request(`/v1/jobs/${secondId}/events?limit=500`);
  assert.ok(events.events.some((e) => e.type === 'job.canceled'));
  assert.ok(events.events.some((e) => e.type === 'job.finished'));
  assert.equal(events.events.some((e) => e.type === 'node.started'), false);
  const first = await waitJob(fx.request, firstId);
  assert.equal(first.status, 'succeeded');
  // Idempotent repeat cancel returns the same terminal state.
  const { body: repeat } = await fx.request(`/v1/jobs/${secondId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(repeat.job.status, 'canceled');
});

test('durable control: canceling a running job stops its worker tree', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 8000, agySpawnChild: true, cancelKillGraceMs: 500 });
  const target = path.join(fx.root, 'ordinary-folder');
  const jobId = await submitJobWithTarget(fx.request, { workOrder: 'Cancel running tree.', submissionId: 'sub-task2-cancelrun', projectRoot: target });
  // Wait until the worker is actually running.
  let running = null;
  for (let i = 0; i < 100; i += 1) {
    const { body } = await fx.request(`/v1/jobs/${jobId}`);
    if (body.node_runs?.[0]?.status === 'running') { running = body; break; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(running, 'expected the job to reach running before cancel');
  const { body: cancelBody } = await fx.request(`/v1/jobs/${jobId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'Stopping test.' }),
  });
  assert.equal(cancelBody.job.status, 'canceled');
  const final = await waitJob(fx.request, jobId);
  assert.equal(final.status, 'canceled');
  assert.match(final.error || '', /partial file changes may remain/i);
  assert.equal(final.node_runs[0].status, 'failed');
  assert.equal(final.node_runs[0].error_category, 'canceled');
  // The spawned grandchild must never get to write its sentinel file.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  let sentinel = null;
  try {
    sentinel = await readFile(path.join(fx.root, 'capture', 'child-sentinel.txt'), 'utf8');
  } catch { sentinel = null; }
  assert.equal(sentinel, null, 'expected the canceled process tree to be stopped');
  const { body: events } = await fx.request(`/v1/jobs/${jobId}/events?limit=500`);
  const finished = events.events.filter((e) => e.type === 'job.finished');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].payload.status, 'canceled');
  // Nothing starts after the terminal state settles: spawning into it is refused.
  assert.equal((await spawnWorker(fx.request, jobId, { ...SOLO_WORKER, id: 'w2' })).error, 'The job is not running.');
  const { body: again } = await fx.request(`/v1/jobs/${jobId}`);
  assert.equal(again.status, 'canceled');
});

test('durable control: queued work survives restart and starts once', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-task2-restart-queued-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([mkdir(path.join(root, 'ordinary-folder')), mkdir(path.join(root, 'capture')), mkdir(path.join(root, 'state'))]);
  const agy = `#!/usr/bin/env node
if (process.argv.slice(2).includes('models')) { console.log('gemini-3.8-flash-low\\tLow'); process.exit(0); }
import { appendFileSync } from 'node:fs';
let input = ''; for await (const chunk of process.stdin) input += chunk;
appendFileSync(process.env.CAPTURE_DIR + '/executions.jsonl', 'ran\\n');
const result = { status: 'completed', result: 'ok', handoff: 'h' };
console.log(JSON.stringify({ event: 'result', result: { result: { status: 'SUCCESS', denied_actions: [], response: 'ok' } } }));
`;
  const codex = `#!/usr/bin/env node
if (process.argv.includes('debug')) { console.log(JSON.stringify({ models: [] })); process.exit(0); }
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: JSON.stringify({ status: 'completed', result: 'ok', handoff: 'h' }) } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`;
  const opencode = `#!/usr/bin/env node
if (process.argv[2] === 'api') { console.log(JSON.stringify({ location: { directory: process.cwd() }, data: [{ id: 'gpt-6-luna', providerID: 'openai', name: 'GPT-6 Luna', enabled: true, variants: [] }] })); process.exit(0); }
console.log(JSON.stringify({ type: 'text', part: { type: 'text', text: JSON.stringify({ status: 'completed', result: 'ok', handoff: 'h' }), time: { end: Date.now() } } }));
`;
  await Promise.all([
    writeFile(path.join(root, 'fake-agy.mjs'), agy, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-codex.mjs'), codex, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-opencode.mjs'), opencode, { mode: 0o755 }),
  ]);
  const baseEnv = {
    QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'),
    QUEEN_MAX_ACTIVE_JOBS: '0',
  };
  const parked = await startService(t, root, baseEnv);
  const accepted = { job_id: await openJob(parked.request, { workOrder: 'Parked work.', submissionId: 'sub-task2-parked' }) };
  const { body: queued } = await parked.request(`/v1/jobs/${accepted.job_id}`);
  assert.equal(queued.status, 'queued');
  await parked.stop();
  const resumed = await startService(t, root, { QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js') });
  const { body: after } = await resumed.request(`/v1/jobs/${accepted.job_id}`);
  assert.equal(after.status === 'queued' || after.status === 'running', true);
  assert.equal(await roomOpen(resumed.request, accepted.job_id), true);
  await spawnWorker(resumed.request, accepted.job_id);
  await closeWhenDone(resumed.request, accepted.job_id);
  const final = await waitJob(resumed.request, accepted.job_id);
  assert.equal(final.status, 'succeeded');
  assert.equal(final.work_order, 'Parked work.');
  const executions = (await readFile(path.join(root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(executions.length, 1, 'expected the resumed queued job to start exactly once');
});

test('durable control: running work is interrupted on restart, never replayed', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 8000 });
  const jobId = await submitSoloAgyJob(fx.request, 'sub-task2-interrupt');
  let running = false;
  for (let i = 0; i < 100; i += 1) {
    const { body } = await fx.request(`/v1/jobs/${jobId}`);
    if (body.status === 'running') {
      try {
        await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8');
        running = true;
        break;
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(running, 'expected running worker before restart');
  await fx.stop();
  const restarted = await startService(t, fx.root);
  const { body: after } = await restarted.request(`/v1/jobs/${jobId}`);
  assert.equal(after.status, 'interrupted');
  assert.match(after.error || '', /partial file changes may remain/i);
  assert.equal(after.node_runs[0].error_category, 'interrupted');
  const { body: events } = await restarted.request(`/v1/jobs/${jobId}/events?limit=500`);
  assert.ok(events.events.some((e) => e.type === 'job.interrupted'));
  const executionsBefore = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').length;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const { body: settled } = await restarted.request(`/v1/jobs/${jobId}`);
  assert.equal(settled.status, 'interrupted');
  const executionsAfter = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').length;
  assert.equal(executionsAfter, executionsBefore, 'expected no silent replay after restart');
});

test('durable control: cancel vs completion race settles to one terminal state', async (t) => {
  const fx = await fixture(t);
  const jobId = await submitSoloAgyJob(fx.request, 'sub-task2-race');
  const [cancelOutcome] = await Promise.allSettled([
    fx.request(`/v1/jobs/${jobId}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Race.' }),
    }),
  ]);
  assert.ok(cancelOutcome.status === 'fulfilled');
  const final = await waitJob(fx.request, jobId);
  assert.ok(TERMINAL_STATUSES.includes(final.status));
  const { body: events } = await fx.request(`/v1/jobs/${jobId}/events?limit=500`);
  const finished = events.events.filter((e) => e.type === 'job.finished');
  assert.equal(finished.length, 1, 'expected exactly one terminal job.finished event');
});

test('durable control: queenctl cancel reaches the same terminal state', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 5000 });
  const jobId = await submitSoloAgyJob(fx.request, 'sub-task2-clicancel');
  for (let i = 0; i < 100; i += 1) {
    const { body } = await fx.request(`/v1/jobs/${jobId}`);
    if (body.status === 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const cliProc = spawn(process.execPath, [path.join(repoRoot, 'src/cli.js'), 'cancel', jobId, '--reason', 'CLI stop.'], {
    cwd: path.join(fx.root, 'ordinary-folder'),
    env: { ...process.env, QUEEN_URL: fx.url, QUEEN_DATA_DIR: path.join(fx.root, 'state') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  cliProc.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  cliProc.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const [code] = await once(cliProc, 'exit');
  assert.equal(code, 1, stderr);
  const canceled = JSON.parse(stdout.trim());
  assert.equal(canceled.status, 'canceled');
  const final = await waitJob(fx.request, jobId);
  assert.equal(final.status, 'canceled');
});

test('durable control: cancel SIGKILLs a SIGTERM-ignoring descendant', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 8000, agySpawnIgnorer: true, cancelKillGraceMs: 500 });
  const jobId = await submitSoloAgyJob(fx.request, 'sub-task2-cancel-ignorer');
  // Handshake: the descendant writes ignorer-spawned.txt at startup, so
  // reaching this point proves it was alive before cancel, without relying
  // on sleeps.
  let spawned = false;
  for (let i = 0; i < 200; i += 1) {
    try {
      await readFile(path.join(fx.root, 'capture', 'ignorer-spawned.txt'), 'utf8');
      spawned = true;
      break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(spawned, 'expected the SIGTERM-ignoring descendant to be spawned before cancel');
  const { body: cancelBody } = await fx.request(`/v1/jobs/${jobId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'Stopping ignorer.' }),
  });
  assert.equal(cancelBody.job.status, 'canceled');
  const final = await waitJob(fx.request, jobId);
  assert.equal(final.status, 'canceled');
  // The descendant ignores SIGTERM and would write its sentinel 2.5s after
  // spawn; SIGKILL escalation at 500ms must prevent that write.
  await new Promise((resolve) => setTimeout(resolve, 4000));
  let sentinel = null;
  try {
    sentinel = await readFile(path.join(fx.root, 'capture', 'ignorer-sentinel.txt'), 'utf8');
  } catch { sentinel = null; }
  assert.equal(sentinel, null, 'expected the SIGTERM-ignoring descendant to be SIGKILLed');
});

test('durable control: shutdown SIGKILLs a SIGTERM-ignoring descendant', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 8000, agySpawnIgnorer: true });
  const jobId = await submitSoloAgyJob(fx.request, 'sub-task2-shutdown-ignorer');
  // Same handshake as the cancel test: prove the ignorer is alive before
  // shutting the service down.
  let spawned = false;
  for (let i = 0; i < 200; i += 1) {
    try {
      await readFile(path.join(fx.root, 'capture', 'ignorer-spawned.txt'), 'utf8');
      spawned = true;
      break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(spawned, 'expected the SIGTERM-ignoring descendant to be spawned before shutdown');
  await fx.stop();
  const restarted = await startService(t, fx.root);
  const { body: after } = await restarted.request(`/v1/jobs/${jobId}`);
  assert.equal(after.status, 'interrupted');
  // The service must not have exited while the ignorer was still alive: the
  // sentinel (due 2.5s after spawn) must never appear.
  await new Promise((resolve) => setTimeout(resolve, 4000));
  let sentinel = null;
  try {
    sentinel = await readFile(path.join(fx.root, 'capture', 'ignorer-sentinel.txt'), 'utf8');
  } catch { sentinel = null; }
  assert.equal(sentinel, null, 'expected shutdown to SIGKILL the SIGTERM-ignoring descendant before exit');
});

async function runCli(fx, cliArgs, cwd) {
  const cliProc = spawn(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...cliArgs], {
    cwd: cwd || path.join(fx.root, 'ordinary-folder'),
    env: { ...process.env, QUEEN_URL: fx.url, QUEEN_DATA_DIR: path.join(fx.root, 'state') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  cliProc.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  cliProc.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const [code] = await once(cliProc, 'exit');
  return { code, stdout, stderr };
}
