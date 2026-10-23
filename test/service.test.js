import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startService(t, root, extraEnv = {}, cwd = repoRoot) {
  const port = await availablePort();
  const url = `http://127.0.0.1:${port}`;
  const service = spawn(process.execPath, [path.join(repoRoot, 'src/service.js'), '--dev'], {
    cwd,
    env: {
      ...process.env,
      QUEEN_PORT: String(port),
      QUEEN_DATA_DIR: path.join(root, 'state'),
      QUEEN_PROJECT_ROOT: path.join(root, 'ordinary-folder'),
      QUEEN_AGY_PATH: path.join(root, 'fake-agy.mjs'),
      QUEEN_CODEX_PATH: path.join(root, 'fake-codex.mjs'),
      QUEEN_OPENCODE_PATH: path.join(root, 'fake-opencode.mjs'),
      QUEEN_CLAUDE_PATH: path.join(root, 'fake-claude.mjs'),
      QUEEN_PRINT_TIMEOUT: '10s',
      CAPTURE_DIR: path.join(root, 'capture'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  service.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  service.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  const stop = async () => {
    if (service.exitCode !== null) return;
    service.kill('SIGTERM');
    await Promise.race([once(service, 'exit'), new Promise((resolve) => setTimeout(resolve, 3_000))]);
  };
  t.after(stop);
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${url}/v1/health`)).ok) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.match(output, /Queen service listening/, output);
  const token = (await readFile(path.join(root, 'state', 'service.token'), 'utf8')).trim();
  const request = async (route, options = {}) => {
    const response = await fetch(`${url}${route}`, {
      ...options,
      headers: { authorization: `Bearer ${token}`, ...options.headers },
    });
    return { response, body: await response.json() };
  };
  return { service, stop, url, request };
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-slice3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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
console.log(JSON.stringify({ event: 'result', ...(process.env.AGY_USAGE ? { usage: { input_tokens: 123, output_tokens: 45, thinking_tokens: 5, cache_read_tokens: 25, total_tokens: 168 } } : {}), ...(process.env.AGY_BAD_USAGE ? { usage: { input_tokens: 'many' } } : {}), result: { result: { status: 'SUCCESS', denied_actions: [], ...(process.env.AGY_PROSE ? { response: 'Finished. Detailed report submitted through Queen CLI.' } : { structured_output: result }) } } }));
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
if(process.env.OPENCODE_PREEXPORT_DELAY && process.argv[2] === '--version') {console.log('opencode v2.0.19');process.exit(0);}
if(process.env.OPENCODE_PREEXPORT_DELAY && process.argv[2] === 'session' && process.argv[3] === 'export') {
 const {readFileSync,existsSync}=await import('node:fs');
 const record=process.env.CAPTURE_DIR+'/opencode-first-execution';
 if(existsSync(record) && readFileSync(record,'utf8') !== process.env.QUEEN_EXECUTION_ID) {
  appendFileSync(process.env.CAPTURE_DIR+'/preexport-started','started');
  await new Promise(resolve=>setTimeout(resolve,700));
 }
 console.log(JSON.stringify({info:{id:process.argv.at(-1)},messages:[]}));process.exit(0);
}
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

test('mixed-CLI 3-worker chain runs in order, forwards exact work order, hands off only to immediate predecessor, and uses editing-capable CLI settings', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-v1',
    name: '3-Worker Pipeline',
    version: 1,
    active: true,
    nodes: [
      { id: 'w1', name: 'Scout', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Scout codebase.', position: { x: 100, y: 100 } },
      { id: 'w2', name: 'Editor', type: 'codex', model: 'gpt-6-luna', instructions: 'Implement changes.', position: { x: 380, y: 100 } },
      { id: 'w3', name: 'Auditor', type: 'agy', model: 'gemini-3.8-flash-high', instructions: 'Audit changes.', position: { x: 660, y: 100 } },
    ],
    edges: [
      { id: 'e1', source: 'w1', target: 'w2' },
      { id: 'e2', source: 'w2', target: 'w3' },
    ],
  };

  const { response: saveResp } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });
  assert.equal(saveResp.status, 200);

  const workOrder = '## Objective\n\nFix the calculation bug.\nMARKER-EXACT-WORK-ORDER-99\n';
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: workOrder, submission_id: 'sub-3worker-e2e' }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.work_order, workOrder);
  assert.equal(job.node_runs.length, 3);
  assert.equal(job.node_runs[0].status, 'succeeded');
  assert.equal(job.node_runs[1].status, 'succeeded');
  assert.equal(job.node_runs[2].status, 'succeeded');

  // Verify execution order
  const order = await readFile(path.join(fx.root, 'capture', 'order.txt'), 'utf8');
  assert.equal(order, 'agy\ncodex\nagy\n');

  // Inspect executions.jsonl
  const executionsLines = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(executionsLines.length, 3);
  const [e1, e2, e3] = executionsLines.map((l) => JSON.parse(l));

  // AGY runs without sandbox; Codex uses danger-full-access sandbox
  assert.equal(e1.args.includes('--sandbox'), false);
  assert.equal(e2.args.includes('--sandbox'), true);
  assert.equal(e2.args[e2.args.indexOf('--sandbox') + 1], 'danger-full-access');
  assert.equal(e3.args.includes('--sandbox'), false);

  // Editing-capable native settings and model IDs
  assert.equal(e1.args.includes('--mode'), true);
  assert.equal(e1.args[e1.args.indexOf('--mode') + 1], 'accept-edits');
  assert.equal(e1.args[e1.args.indexOf('--model') + 1], 'gemini-3.8-flash-low');

  assert.equal(e2.args.includes('--model'), true);
  assert.equal(e2.args[e2.args.indexOf('--model') + 1], 'gpt-6-luna');

  assert.equal(e3.args.includes('--mode'), true);
  assert.equal(e3.args[e3.args.indexOf('--mode') + 1], 'accept-edits');
  assert.equal(e3.args[e3.args.indexOf('--model') + 1], 'gemini-3.8-flash-high');

  // Exact work order received by all 3 workers
  assert.ok(e1.prompt.includes(workOrder));
  assert.ok(e2.prompt.includes(workOrder));
  assert.ok(e3.prompt.includes(workOrder));

  // Immediate predecessor handoffs only:
  // W1 receives no predecessor handoff
  assert.equal(e1.prompt.includes('## Predecessor handoff'), false);

  // W2 receives ONLY W1 handoff
  assert.ok(e2.prompt.includes('AGY-HANDOFF-PAYLOAD'));
  assert.equal(e2.prompt.includes('CODEX-HANDOFF-PAYLOAD'), false);

  // W3 receives ONLY W2 handoff, NOT W1 handoff
  assert.ok(e3.prompt.includes('CODEX-HANDOFF-PAYLOAD'));
  assert.equal(e3.prompt.includes('AGY-HANDOFF-PAYLOAD'), false);
});

test('canvas persistence: save and reload preserves user-created nodes, positions, and connections', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-custom-reload',
    name: 'Custom Chain',
    version: 2,
    active: true,
    nodes: [
      { id: 'w1', name: 'Alpha', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Alpha task.', position: { x: 120, y: 130 } },
      { id: 'w2', name: 'Beta', type: 'codex', model: 'gpt-6-luna', instructions: 'Beta task.', position: { x: 420, y: 170 } },
    ],
    edges: [{ id: 'w1-w2', source: 'w1', target: 'w2' }],
  };

  const { body: saveRes } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });
  assert.equal(saveRes.workflow.name, 'Custom Chain');

  await fx.stop();
  const restarted = await startService(t, fx.root);
  const { body: context } = await restarted.request('/v1/gui/context');

  assert.equal(context.workflow.name, 'Custom Chain');
  assert.equal(context.workflow.nodes.length, 2);
  assert.equal(context.workflow.nodes[0].name, 'Alpha');
  assert.equal(context.workflow.nodes[0].position.x, 120);
  assert.equal(context.workflow.nodes[1].name, 'Beta');
  assert.equal(context.workflow.nodes[1].position.x, 420);
  assert.deepEqual(context.workflow.edges, [{ id: 'w1-w2', source: 'w1', target: 'w2' }]);
});

test('graph validation rejects disconnected nodes, branches, joins, and cycles with clear errors', async (t) => {
  const fx = await fixture(t);

  // Disconnected workers (2 nodes, 0 edges)
  const disconnected = {
    name: 'Disconnected',
    nodes: [
      { id: 'a', name: 'A', type: 'agy', model: 'm', instructions: 'inst' },
      { id: 'b', name: 'B', type: 'codex', model: 'm', instructions: 'inst' },
    ],
    edges: [],
  };
  const { response: r1, body: b1 } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: disconnected }),
  });
  assert.equal(r1.status, 400);
  assert.match(b1.error, /disconnected/i);

  // Branching (A connects to B and C)
  const branching = {
    name: 'Branching',
    nodes: [
      { id: 'a', name: 'A', type: 'agy', model: 'm', instructions: 'inst' },
      { id: 'b', name: 'B', type: 'codex', model: 'm', instructions: 'inst' },
      { id: 'c', name: 'C', type: 'agy', model: 'm', instructions: 'inst' },
    ],
    edges: [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'a', target: 'c' },
    ],
  };
  const { response: r2, body: b2 } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: branching }),
  });
  assert.equal(r2.status, 400);
  assert.match(b2.error, /branch/i);

  // Joining (A and B connect to C)
  const joining = {
    name: 'Joining',
    nodes: [
      { id: 'a', name: 'A', type: 'agy', model: 'm', instructions: 'inst' },
      { id: 'b', name: 'B', type: 'codex', model: 'm', instructions: 'inst' },
      { id: 'c', name: 'C', type: 'agy', model: 'm', instructions: 'inst' },
    ],
    edges: [
      { id: 'e1', source: 'a', target: 'c' },
      { id: 'e2', source: 'b', target: 'c' },
    ],
  };
  const { response: r3, body: b3 } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: joining }),
  });
  assert.equal(r3.status, 400);
  assert.match(b3.error, /join/i);

  // Cycle (A -> B -> A)
  const cycle = {
    name: 'Cycle',
    nodes: [
      { id: 'a', name: 'A', type: 'agy', model: 'm', instructions: 'inst' },
      { id: 'b', name: 'B', type: 'codex', model: 'm', instructions: 'inst' },
    ],
    edges: [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'b', target: 'a' },
    ],
  };
  const { response: r4, body: b4 } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: cycle }),
  });
  assert.equal(r4.status, 400);
  assert.match(b4.error, /cycle/i);
});

test('workflow snapshotting: modifying workflow after job submission does not affect running job', async (t) => {
  const fx = await fixture(t);
  const initialWorkflow = {
    id: 'workflow-snapshot',
    name: 'Initial',
    nodes: [
      { id: 'w1', name: 'First Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Original instructions.' },
    ],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: initialWorkflow }),
  });

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Work order snapshot test', submission_id: 'sub-snapshot' }),
  });

  // Mutate workflow in settings immediately
  const mutatedWorkflow = {
    id: 'workflow-snapshot',
    name: 'Mutated',
    nodes: [
      { id: 'w1', name: 'Changed Worker', type: 'agy', model: 'different-model', instructions: 'Changed instructions.' },
      { id: 'w2', name: 'Second Added', type: 'codex', model: 'gpt-6-luna', instructions: 'Second.' },
    ],
    edges: [{ id: 'e1', source: 'w1', target: 'w2' }],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: mutatedWorkflow }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.node_runs.length, 1);
  assert.equal(job.node_runs[0].name, 'First Worker');
  assert.equal(job.node_runs[0].model, 'gemini-3.8-flash-low');
});

test('non-final node without valid handoff stops run before subsequent workers', async (t) => {
  const fx = await fixture(t, { agyBadHandoff: true });
  const workflow = {
    name: 'Handoff Failure',
    nodes: [
      { id: 'w1', name: 'Worker 1', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Task 1' },
      { id: 'w2', name: 'Worker 2', type: 'codex', model: 'gpt-6-luna', instructions: 'Task 2' },
    ],
    edges: [{ id: 'e1', source: 'w1', target: 'w2' }],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Task', submission_id: 'sub-bad-handoff' }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.node_runs[0].status, 'failed');
  assert.match(job.node_runs[0].error, /handoff/i);
  assert.equal(job.node_runs[1].status, 'pending');

  // Codex was never invoked
  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(executions.length, 1);
});

test('blocked worker stops run and fails node even if CLI exits 0', async (t) => {
  const fx = await fixture(t, { agyBlocked: true });
  const workflow = {
    name: 'Blocked Worker',
    nodes: [
      { id: 'w1', name: 'Worker 1', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Task 1' },
      { id: 'w2', name: 'Worker 2', type: 'codex', model: 'gpt-6-luna', instructions: 'Task 2' },
    ],
    edges: [{ id: 'e1', source: 'w1', target: 'w2' }],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Task', submission_id: 'sub-blocked' }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.node_runs[0].status, 'failed');
  assert.match(job.node_runs[0].error, /could not complete the work/i);
  assert.equal(job.node_runs[1].status, 'pending');
});

test('existing Slice 1 and Slice 2 saved settings convert to editable nodes on startup', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-migrate-settings-'));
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
  const legacyWorkflow = {
    id: 'workflow-discovery-v1',
    name: 'Discovery',
    version: 1,
    active: true,
    nodes: [
      { id: 'discovery', name: 'Scout', type: 'agy', profile: 'discovery', position: { x: 180, y: 140 } },
      { id: 'coder', name: 'Builder', type: 'codex', profile: 'coder', position: { x: 560, y: 140 } },
    ],
    edges: [{ id: 'e1', source: 'discovery', target: 'coder' }],
  };
  const legacyProfile = { id: 'discovery', name: 'Scout', instructions: 'Custom discovery instructions', model: 'gemini-3.8-flash-low' };
  const legacyCoderProfile = { id: 'coder', name: 'Builder', instructions: 'Custom coder instructions', model: 'gpt-6-luna' };
  db.prepare('INSERT INTO settings VALUES(?, ?)').run('workflow', JSON.stringify(legacyWorkflow));
  db.prepare('INSERT INTO settings VALUES(?, ?)').run('profile', JSON.stringify(legacyProfile));
  db.prepare('INSERT INTO settings VALUES(?, ?)').run('coder_profile', JSON.stringify(legacyCoderProfile));
  db.close();

  const fx = await startService(t, root);
  const { body: context } = await fx.request('/v1/gui/context');

  assert.equal(context.workflow.nodes.length, 2);
  const [n1, n2] = context.workflow.nodes;
  assert.equal(n1.name, 'Scout');
  assert.equal(n1.instructions, 'Custom discovery instructions');
  assert.equal(n1.model, 'gemini-3.8-flash-low');
  assert.equal(n2.name, 'Builder');
  assert.equal(n2.instructions, 'Custom coder instructions');
  assert.equal(n2.model, 'gpt-6-luna');
});

test('existing Slice 1 and Slice 2 jobs remain readable after migration', async (t) => {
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
  db.close();

  const fx = await startService(t, root);
  const { body: job } = await fx.request('/v1/jobs/legacy-job');
  assert.equal(job.status, 'succeeded');
  assert.equal(job.nodes.discovery.status, 'succeeded');
  assert.equal(job.nodes.discovery.result.summary, 'legacy result');
  assert.equal(job.run_coder, false);
});

test('queenctl submit returns an acceptance receipt without waiting while wait returns the terminal result', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'second-target');
  await mkdir(targetDir);
  const workflow = {
    id: 'workflow-queenctl-3node',
    name: '3-Worker Queenctl',
    nodes: [
      { id: 'w1', name: 'Scout', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Scout.' },
      { id: 'w2', name: 'Coder', type: 'codex', model: 'gpt-6-luna', instructions: 'Code.' },
      { id: 'w3', name: 'Tester', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Test.' },
    ],
    edges: [
      { id: 'e1', source: 'w1', target: 'w2' },
      { id: 'e2', source: 'w2', target: 'w3' },
    ],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const workOrderText = '## Objective\n\nRun through queenctl CLI.\n';
  const orderFile = path.join(fx.root, 'work-order.md');
  await writeFile(orderFile, workOrderText);

  async function runCli(cliArgs, cwd = targetDir) {
    const cliProc = spawn(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...cliArgs], {
      cwd,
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

  const submit = await runCli(['submit', orderFile, '--submission-id', 'sub-queenctl-e2e']);
  assert.equal(submit.code, 0, submit.stderr);
  const receipt = JSON.parse(submit.stdout.trim());
  assert.equal(receipt.submission_id, 'sub-queenctl-e2e');
  assert.ok(receipt.job_id);
  assert.equal(receipt.status, 'queued');
  assert.equal(receipt.project_root, targetDir);
  assert.equal('work_order' in receipt, false);
  assert.equal('result' in receipt, false);

  // The submitting CLI has already exited; the app continues the run on its own.
  const job = await waitJob(fx.request, receipt.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.work_order, workOrderText);
  assert.equal(job.project_root, targetDir);
  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(executions.length >= 3);
  assert.ok(executions.every((execution) => execution.cwd === targetDir));
  assert.ok(executions.every((execution) => execution.prompt.includes(workOrderText)));

  const wait = await runCli(['wait', receipt.job_id]);
  assert.equal(wait.code, 0, wait.stderr);
  const final = JSON.parse(wait.stdout.trim());
  assert.equal(final.job_id, receipt.job_id);
  assert.equal(final.submission_id, 'sub-queenctl-e2e');
  assert.equal(final.status, 'succeeded');
  assert.equal(final.work_order, workOrderText);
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

test('worker manifests under workers/<workflow-id>/<worker-id>/ are authoritative source and reload preserves disk changes', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-manifest-test',
    name: 'Manifest Test',
    version: 1,
    active: true,
    nodes: [
      { id: 'w1', name: 'Scout', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Initial scout instructions.', skills: ['sample-skill'] },
    ],
    edges: [],
  };

  const { response: saveResp, body: savedWf } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });
  assert.equal(saveResp.status, 200);

  // Check manifest file on disk (scoped by workflow ID)
  const manifestPath = path.join(fx.root, 'state', 'workers', savedWf.workflow.id, 'w1', 'manifest.json');
  const manifestContent = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifestContent.id, 'w1');
  assert.equal(manifestContent.name, 'Scout');
  assert.deepEqual(manifestContent.skills, ['sample-skill']);

  // Directly mutate the manifest on disk (authoritative source)
  manifestContent.name = 'Scout-Authoritative';
  manifestContent.instructions = 'Updated instructions on disk.';
  manifestContent.skills = ['sample-skill', 'extra-skill'];
  await writeFile(manifestPath, JSON.stringify(manifestContent, null, 2), 'utf8');

  // Request context from service
  const { body: context } = await fx.request('/v1/gui/context');
  assert.equal(context.workflow.nodes[0].name, 'Scout-Authoritative');
  assert.equal(context.workflow.nodes[0].instructions, 'Updated instructions on disk.');
  assert.deepEqual(context.workflow.nodes[0].skills, ['sample-skill', 'extra-skill']);
});

test('job snapshots assigned skills as submission-time copies unaffected by later UI or warehouse changes', async (t) => {
  const fx = await fixture(t);

  // Create and import two skills
  const skillsDir = path.join(fx.root, 'skills-src');
  const skill1Dir = path.join(skillsDir, 'skill-1');
  const skill2Dir = path.join(skillsDir, 'skill-2');
  await mkdir(skill1Dir, { recursive: true });
  await mkdir(skill2Dir, { recursive: true });
  await writeFile(path.join(skill1Dir, 'SKILL.md'), '---\nname: skill-one\ndescription: Skill One Description\n---\nBODY-ONE');
  await writeFile(path.join(skill2Dir, 'SKILL.md'), '---\nname: skill-two\ndescription: Skill Two Description\n---\nBODY-TWO');

  const { body: s1 } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: skill1Dir }),
  });
  const { body: s2 } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: skill2Dir }),
  });

  // Worker 1 has skill-one, Worker 2 has skill-two
  const workflow = {
    id: 'workflow-skills-isolation',
    name: 'Skills Isolation Workflow',
    version: 1,
    active: true,
    nodes: [
      { id: 'w1', name: 'Scout', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Scout with skill 1.', skills: [s1.skill.id] },
      { id: 'w2', name: 'Editor', type: 'codex', model: 'gpt-6-luna', instructions: 'Edit with skill 2.', skills: [s2.skill.id] },
    ],
    edges: [{ id: 'e1', source: 'w1', target: 'w2' }],
  };

  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: '## Objective\nVerify skills isolation.', submission_id: 'sub-skills-test' }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');

  // Verify job snapshot on disk
  const jobSnapshotSkills = path.join(fx.root, 'state', 'jobs', accepted.job_id, 'snapshot', 'skills');
  const snap1 = await readFile(path.join(jobSnapshotSkills, s1.skill.id, 'SKILL.md'), 'utf8');
  assert.ok(snap1.includes('BODY-ONE'));

  // Inspect executions captured
  const executionsLines = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(executionsLines.length, 2);
  const [e1, e2] = executionsLines.map((l) => JSON.parse(l));

  // W1 prompt contains ONLY skill-one (name, description, path) and NOT skill-two
  assert.ok(e1.prompt.includes('skill-one'));
  assert.ok(e1.prompt.includes('Skill One Description'));
  assert.ok(e1.prompt.includes(path.join(jobSnapshotSkills, s1.skill.id, 'SKILL.md')));
  assert.equal(e1.prompt.includes('skill-two'), false);
  // Skill body itself is not inlined
  assert.equal(e1.prompt.includes('BODY-ONE'), false);

  // W2 prompt contains ONLY skill-two and NOT skill-one
  assert.ok(e2.prompt.includes('skill-two'));
  assert.ok(e2.prompt.includes('Skill Two Description'));
  assert.ok(e2.prompt.includes(path.join(jobSnapshotSkills, s2.skill.id, 'SKILL.md')));
  assert.equal(e2.prompt.includes('skill-one'), false);
  assert.equal(e2.prompt.includes('BODY-TWO'), false);

  // Immutable snapshot verification: modify warehouse skill now
  await writeFile(path.join(fx.root, 'state', 'warehouse', 'skills', s1.skill.id, 'SKILL.md'), 'MUTATED WAREHOUSE SKILL');
  // Job snapshot remains untouched
  const snap1After = await readFile(path.join(jobSnapshotSkills, s1.skill.id, 'SKILL.md'), 'utf8');
  assert.ok(snap1After.includes('BODY-ONE'));
  assert.equal(snap1After.includes('MUTATED'), false);
});

test('worker prompts tell workers to read every assigned SKILL.md and apply only relevant skills', async (t) => {
  const fx = await fixture(t);

  // Create and import two skills with bodies that must not be inlined
  const skillsDir = path.join(fx.root, 'reading-skills');
  const skillADir = path.join(skillsDir, 'reader-a');
  const skillBDir = path.join(skillsDir, 'reader-b');
  await mkdir(skillADir, { recursive: true });
  await mkdir(skillBDir, { recursive: true });
  await writeFile(path.join(skillADir, 'SKILL.md'), '---\nname: reader-a\ndescription: Reader A Description\n---\nBODY-READER-A');
  await writeFile(path.join(skillBDir, 'SKILL.md'), '---\nname: reader-b\ndescription: Reader B Description\n---\nBODY-READER-B');

  const { body: a } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: skillADir }),
  });
  const { body: b } = await fx.request('/v1/warehouse/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: skillBDir }),
  });

  const workflow = {
    id: 'workflow-reading-instruction',
    name: 'Reading Instruction',
    version: 1,
    active: true,
    nodes: [
      { id: 'w1', name: 'Reader', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Follow assigned skills.', skills: [a.skill.id, b.skill.id] },
    ],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Use assigned skill guidance.', submission_id: 'sub-reading-instruction' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');

  const snapshotSkills = path.join(fx.root, 'state', 'jobs', accepted.job_id, 'snapshot', 'skills');
  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(executions.length, 1);
  const prompt = executions[0].prompt;

  // The explicit read-all-then-apply-relevant instruction is present
  assert.ok(prompt.includes('read the SKILL.md file of every skill assigned to you'));
  assert.ok(prompt.includes('apply only the skills that are relevant to the work order'));
  // The reading instruction precedes the skill listing
  assert.ok(prompt.indexOf('read the SKILL.md file of every skill assigned to you') < prompt.indexOf('Reader A Description'));

  // Both assigned skills are listed with name, description, and snapshot path
  assert.ok(prompt.includes('reader-a'));
  assert.ok(prompt.includes('Reader A Description'));
  assert.ok(prompt.includes(path.join(snapshotSkills, a.skill.id, 'SKILL.md')));
  assert.ok(prompt.includes('reader-b'));
  assert.ok(prompt.includes('Reader B Description'));
  assert.ok(prompt.includes(path.join(snapshotSkills, b.skill.id, 'SKILL.md')));

  // Bodies stay out of the initial prompt
  assert.equal(prompt.includes('BODY-READER-A'), false);
  assert.equal(prompt.includes('BODY-READER-B'), false);

  // A worker without assigned skills gets no assigned-skills section
  const noSkillWorkflow = {
    id: 'workflow-no-skill-section',
    name: 'No Skill Section',
    version: 2,
    active: true,
    nodes: [
      { id: 'w1', name: 'Lone', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Follow the work order.' },
    ],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: noSkillWorkflow }),
  });
  const { body: secondAccepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'No skills here.', submission_id: 'sub-no-skill-section' }),
  });
  const secondJob = await waitJob(fx.request, secondAccepted.job_id);
  assert.equal(secondJob.status, 'succeeded');
  const secondPrompt = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))[1].prompt;
  assert.equal(secondPrompt.includes('## Assigned skills'), false);
});

test('worker with unreadable assigned skill fails run visibly', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-missing-skill',
    name: 'Missing Skill Workflow',
    version: 1,
    active: true,
    nodes: [
      { id: 'w1', name: 'BrokenWorker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Run.', skills: ['non-existent-skill-id'] },
    ],
    edges: [],
  };

  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { response: jobResp, body } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Work order', submission_id: 'sub-missing-skill' }),
  });

  // Rejects visibly with 400
  assert.equal(jobResp.status, 400);
  assert.match(body.error, /non-existent-skill-id/);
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

test('worker-folder ID collisions are prevented by folder-safe validation', async (t) => {
  const fx = await fixture(t);

  // Worker ID with dot (a.b) must be rejected
  const invalidWf = {
    id: 'workflow-dots',
    name: 'Invalid IDs',
    version: 1,
    active: true,
    nodes: [
      { id: 'a.b', name: 'Dot Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Run.', skills: [] },
    ],
    edges: [],
  };
  const { response: rDot, body: bDot } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: invalidWf }),
  });
  assert.equal(rDot.status, 400);
  assert.match(bDot.error, /Worker ID 'a\.b' is invalid/);

  // Folder-safe ID (a_b) succeeds
  const validWf = {
    id: 'workflow-safe',
    name: 'Safe IDs',
    version: 1,
    active: true,
    nodes: [
      { id: 'a_b', name: 'Safe Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Run.', skills: [] },
    ],
    edges: [],
  };
  const { response: rSafe, body: bSafe } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: validWf }),
  });
  assert.equal(rSafe.status, 200);

  // Manifest exists at workers/<workflow-id>/a_b/manifest.json
  const manifestContent = await readFile(path.join(fx.root, 'state', 'workers', bSafe.workflow.id, 'a_b', 'manifest.json'), 'utf8');
  assert.ok(manifestContent.includes('Safe Worker'));
});

test('skill import and job snapshotting reject symlinks to keep submission-time copies self-contained', async (t) => {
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

  // Configure worker with this skill
  const wf = {
    id: 'workflow-snap-symlink',
    name: 'Symlink Snapshot Workflow',
    version: 1,
    active: true,
    nodes: [
      { id: 'w1', name: 'SymWorker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Run.', skills: [bClean.skill.id] },
    ],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: wf }),
  });

  // Job creation must fail with 400 due to symlink in assigned skill
  const { response: rJob, body: bJob } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Work order', submission_id: 'sub-snap-symlink' }),
  });
  assert.equal(rJob.status, 400);
  assert.match(bJob.error, /symbolic link/i);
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

test('ending_prompt is injected into prompt and worker using queenctl handoff delivers handoff to next worker', async (t) => {
  const fx = await fixture(t, {
    agyCliHandoff: 'CLI-SCOUT-HANDOFF-123',
    agyOmitStructuredHandoff: true,
  });

  const workflow = {
    id: 'workflow-ending-handoff',
    name: 'Ending Prompt and CLI Handoff',
    nodes: [
      {
        id: 'scout',
        name: 'Scout',
        type: 'agy',
        model: 'gemini-3.8-flash-low',
        instructions: 'Scout repository architecture.',
        ending_prompt: 'Run `queenctl handoff "<findings>"` when complete.',
      },
      {
        id: 'coder',
        name: 'Coder',
        type: 'codex',
        model: 'gpt-6-luna',
        instructions: 'Implement changes based on predecessor handoff.',
      },
    ],
    edges: [
      { id: 'e1', source: 'scout', target: 'coder' },
    ],
  };

  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const workOrderText = '## Objective\n\nTest ending prompt and CLI handoff delivery.\n';
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: workOrderText, submission_id: 'sub-ending-handoff' }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.node_runs.length, 2);
  assert.equal(job.node_runs[0].handoff, 'CLI-SCOUT-HANDOFF-123');

  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(JSON.parse);

  // Assert Scout received the ending_prompt under ## Ending instructions
  const scoutExec = executions.find((e) => e.cli === 'agy');
  assert.ok(scoutExec);
  assert.ok(scoutExec.prompt.includes('## Ending instructions\n\nRun `queenctl handoff "<findings>"` when complete.'));

  // Assert Coder received the CLI handoff under ## Predecessor handoff
  const coderExec = executions.find((e) => e.cli === 'codex');
  assert.ok(coderExec);
  assert.ok(coderExec.prompt.includes('## Predecessor handoff\n\nCLI-SCOUT-HANDOFF-123'));
});

test('workers get a job-scoped token that cannot change workflows, skills, personalities or jobs', async (t) => {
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
  assert.equal((await asWorker('/v1/workflows')).response.status, 200);

  const denied = [
    ['/v1/workflows', 'POST', { workflow: { name: 'Worker made', nodes: [], edges: [] } }],
    ['/v1/workflows/workflow-observability', 'DELETE'],
    ['/v1/gui/workflow', 'PUT', { workflow: { id: 'w', name: 'w', nodes: [], edges: [] } }],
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
  const { body: workflows } = await fx.request('/v1/workflows');
  assert.ok(!workflows.workflows.some((w) => w.name === 'Worker made'));
});

test('queenctl handoff file option, status command, and live wait output', async (t) => {
  const fx = await fixture(t,{agyDelayMs:600});
  const workflow = {
    id: 'workflow-cli-cmds',
    name: 'CLI Commands Test',
    nodes: [
      { id: 'worker1', name: 'Worker 1', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' },
    ],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const targetDir = path.join(fx.root, 'target-project');
  await mkdir(targetDir);

  async function runCli(cliArgs) {
    const cliProc = spawn(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...cliArgs], {
      cwd: targetDir,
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

  // Create order and submit
  const orderFile = path.join(targetDir, 'order.md');
  await writeFile(orderFile, 'Test order');
  const submit = await runCli(['submit', orderFile, '--submission-id', 'sub-cli-cmds']);
  assert.equal(submit.code, 0, submit.stderr);
  const receipt = JSON.parse(submit.stdout.trim());

  // A job that has not finished is not a failure.
  const earlyStatus = await runCli(['status', receipt.job_id]);
  assert.equal(earlyStatus.code, 0, earlyStatus.stderr);
  assert.notEqual(JSON.parse(earlyStatus.stdout.trim()).status, 'failed');

  // Test queenctl handoff with -f and explicit --job and --node
  const handoffFile = path.join(fx.root, 'handoff.txt');
  await writeFile(handoffFile, 'File-based handoff content');
  const handoffRes = await runCli(['handoff', '-f', handoffFile, '--job', receipt.job_id, '--node', 'worker1']);
  assert.equal(handoffRes.code, 0, handoffRes.stderr);
  assert.ok(handoffRes.stdout.includes('"ok":true'));

  // Wait for completion
  const wait = await runCli(['wait', receipt.job_id]);
  assert.equal(wait.code, 0);
  assert.ok(wait.stderr.includes(`Job ${receipt.job_id}`));
  const waitFinal = JSON.parse(wait.stdout.trim());
  assert.equal(waitFinal.status, 'succeeded');
  assert.ok(Array.isArray(waitFinal.node_runs));
  assert.equal(waitFinal.node_runs[0].handoff, 'File-based handoff content');

  // Test queenctl status <job_id>
  const statusRes = await runCli(['status', receipt.job_id]);
  assert.equal(statusRes.code, 0);
  const statusFinal = JSON.parse(statusRes.stdout.trim());
  assert.equal(statusFinal.job_id, receipt.job_id);
  assert.equal(statusFinal.status, 'succeeded');
  assert.equal(statusFinal.node_runs[0].handoff, 'File-based handoff content');
});

test('handoff_prompt renders as Handoff instructions with CLI routing, empty falls back to default template', async (t) => {
  const fx = await fixture(t);
  const customPrompt = 'Hand off the single chain line for the next worker: chain: <words>';
  const workflow = {
    id: 'workflow-handoff-prompt',
    name: 'Handoff Prompt',
    nodes: [
      {
        id: 'w1', name: 'First', type: 'agy', model: 'gemini-3.8-flash-low',
        instructions: 'Start the chain.', handoff_prompt: customPrompt,
      },
      {
        id: 'w2', name: 'Last', type: 'codex', model: 'gpt-6-luna',
        instructions: 'Echo the chain.',
      },
    ],
    edges: [{ id: 'e1', source: 'w1', target: 'w2' }],
  };

  const { response: saveResp, body: saveRes } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });
  assert.equal(saveResp.status, 200);
  assert.equal(saveRes.workflow.nodes[0].handoff_prompt, customPrompt);
  assert.equal(saveRes.workflow.nodes[0].handoff_enabled, true);
  assert.equal(saveRes.workflow.nodes[1].handoff_prompt, '');
  assert.equal(saveRes.workflow.nodes[1].handoff_enabled, true);

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: '## Objective\n\nRelay the chain.\n', submission_id: 'sub-handoff-prompt' }),
  });

  // Submission-time snapshot carries the new fields
  const snapshotManifest = JSON.parse(await readFile(
    path.join(fx.root, 'state', 'jobs', accepted.job_id, 'snapshot', 'workers', 'w1', 'manifest.json'), 'utf8'));
  assert.equal(snapshotManifest.handoff_prompt, customPrompt);
  assert.equal(snapshotManifest.handoff_enabled, true);

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');

  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(JSON.parse);
  const [firstExec, lastExec] = executions;

  // Custom prompt plus app-generated CLI routing directive
  assert.ok(firstExec.prompt.includes(`## Handoff instructions\n\n${customPrompt}`));
  assert.ok(firstExec.prompt.includes('queenctl handoff "<summary>"'));
  assert.ok(firstExec.prompt.includes('No separate JSON result is required'));

  // Empty prompt falls back to the default template, including on the final node
  assert.ok(lastExec.prompt.includes('## Handoff instructions'));
  assert.ok(lastExec.prompt.includes('Provide a handoff summary of the work done'));
  assert.ok(lastExec.prompt.includes('queenctl complete "<summary>"'));

  // Final-node handoff is recorded for later review
  assert.equal(job.node_runs[1].handoff, 'CODEX-HANDOFF-PAYLOAD');
});

test('handoff_enabled false omits handoff asks, records but never forwards, and breaks the chain without failing', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-handoff-off',
    name: 'Handoff Off',
    nodes: [
      {
        id: 'w1', name: 'First', type: 'agy', model: 'gemini-3.8-flash-low',
        instructions: 'Do work with no handoff.', handoff_enabled: false,
      },
      {
        id: 'w2', name: 'Second', type: 'agy', model: 'gemini-3.8-flash-low',
        instructions: 'Continue from the work order alone.',
      },
    ],
    edges: [{ id: 'e1', source: 'w1', target: 'w2' }],
  };

  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: '## Objective\n\nWork without handoffs.\n', submission_id: 'sub-handoff-off' }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.node_runs[0].status, 'succeeded');
  assert.equal(job.node_runs[1].status, 'succeeded');

  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(JSON.parse);
  const [firstExec, secondExec] = executions;

  // Disabled worker is never asked for a handoff
  assert.equal(firstExec.prompt.includes('## Handoff instructions'), false);
  assert.equal(firstExec.prompt.includes('- handoff:'), false);

  // Its volunteered handoff is recorded but not forwarded: no predecessor section downstream
  assert.equal(job.node_runs[0].handoff, 'AGY-HANDOFF-PAYLOAD');
  assert.equal(secondExec.prompt.includes('## Predecessor handoff'), false);
});

test('workflow validation rejects invalid handoff_prompt and handoff_enabled values', async (t) => {
  const fx = await fixture(t);
  const base = (overrides) => ({
    name: 'Bad Handoff Fields',
    nodes: [{ id: 'w1', name: 'Solo', type: 'agy', model: 'm', instructions: 'inst', ...overrides }],
    edges: [],
  });
  const put = (workflow) => fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { response: r1, body: b1 } = await put(base({ handoff_prompt: 42 }));
  assert.equal(r1.status, 400);
  assert.match(b1.error, /handoff prompt/i);

  const { response: r2, body: b2 } = await put(base({ handoff_prompt: 'x'.repeat(20_001) }));
  assert.equal(r2.status, 400);
  assert.match(b2.error, /20,000/);

  const { response: r3, body: b3 } = await put(base({ handoff_enabled: 'yes' }));
  assert.equal(r3.status, 400);
  assert.match(b3.error, /handoff toggle/i);
});

test('job events stream live over SSE from submission to completion', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-v1',
    name: 'SSE Solo',
    version: 1,
    active: true,
    nodes: [
      { id: 'w1', name: 'Solo', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do the work.', position: { x: 100, y: 100 } },
    ],
    edges: [],
  };
  const { response: saveResp } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });
  assert.equal(saveResp.status, 200);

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

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'SSE live update work order.' }),
  });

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

test('OpenCode node persists its provider/model ID and runs in a mixed chain using JSON text events', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-opencode', name: 'OpenCode pipeline', version: 1, active: true,
    nodes: [
      { id: 'first', name: 'First', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Prepare.' },
      { id: 'second', name: 'OpenCode worker', type: 'opencode', model: 'openai/gpt-6-luna', variant: 'medium', instructions: 'Do the work.' },
    ],
    edges: [{ id: 'edge', source: 'first', target: 'second' }],
  };
  const { response: saveResponse, body: saved } = await fx.request('/v1/gui/workflow', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow }),
  });
  assert.equal(saveResponse.status, 200);
  assert.equal(saved.workflow.nodes[1].type, 'opencode');
  assert.equal(saved.workflow.nodes[1].model, 'openai/gpt-6-luna');
  assert.equal(saved.workflow.nodes[1].variant, 'medium');
  const manifest = JSON.parse(await readFile(path.join(fx.root, 'state', 'workers', saved.workflow.id, 'second', 'manifest.json'), 'utf8'));
  assert.equal(manifest.type, 'opencode');
  assert.equal(manifest.model, 'openai/gpt-6-luna');
  assert.equal(manifest.variant, 'medium');

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'Follow the order.' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.node_runs[1].type, 'opencode');
  assert.equal(job.node_runs[1].model, 'openai/gpt-6-luna');
  assert.equal(job.node_runs[1].variant, 'medium');
  const snapshot = JSON.parse(await readFile(path.join(fx.root, 'state', 'jobs', accepted.job_id, 'snapshot', 'workers', 'second', 'manifest.json'), 'utf8'));
  assert.equal(snapshot.type, 'opencode');
  assert.equal(snapshot.model, 'openai/gpt-6-luna');
  assert.equal(snapshot.variant, 'medium');
  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const execution = executions.find((entry) => entry.cli === 'opencode');
  assert.equal(execution.cwd, path.join(fx.root, 'ordinary-folder'));
  assert.equal(execution.PWD, execution.cwd);
  assert.deepEqual(execution.args, ['run', '--standalone', '--model', 'openai/gpt-6-luna#medium', '--format', 'json', '--thinking', '--auto']);
  assert.match(execution.prompt, /Follow the order\./);
  assert.match(execution.prompt, /AGY-HANDOFF-PAYLOAD/);
});

test('a worker without a model can be saved as a draft but the workflow cannot be submitted', async (t) => {
  const fx = await fixture(t);
  const saved = await fx.request('/v1/gui/workflow', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: {
      id: 'workflow-opencode-no-model', name: 'Missing model', version: 1, active: true,
      nodes: [{ id: 'worker', name: 'OpenCode worker', type: 'opencode', model: '', instructions: 'Work.' }], edges: [],
    } }),
  });
  assert.equal(saved.response.status, 200);
  assert.deepEqual(saved.body.workflow.missing_models, ['worker']);
  const { response, body } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'Do it.' }),
  });
  assert.equal(response.status, 400);
  assert.match(body.error, /cannot run yet: choose a model for 'OpenCode worker' \(worker\)/);
  assert.deepEqual(body.missing_models, ['worker']);
});

test('OpenCode Auto thinking level omits the variant flag', async (t) => {
  const fx = await fixture(t);
  const saved = await fx.request('/v1/gui/workflow', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: {
      id: 'workflow-opencode-auto', name: 'Auto variant', version: 1, active: true,
      nodes: [{ id: 'worker', name: 'OpenCode worker', type: 'opencode', model: 'openai/gpt-6-luna', variant: '', instructions: 'Work.' }], edges: [],
    } }),
  });
  assert.equal(saved.response.status, 200);
  const accepted = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'Use the model default.' }),
  });
  const job = await waitJob(fx.request, accepted.body.job_id);
  assert.equal(job.status, 'succeeded');
  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(executions.find((entry) => entry.cli === 'opencode').args, ['run', '--standalone', '--model', 'openai/gpt-6-luna', '--format', 'json', '--thinking', '--auto']);
});

test('OpenCode manual model IDs must include a provider and model separated by a slash', async (t) => {
  const fx = await fixture(t);
  const { response, body } = await fx.request('/v1/gui/workflow', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: {
      id: 'workflow-opencode-invalid-model', name: 'Invalid model', version: 1, active: true,
      nodes: [{ id: 'worker', name: 'OpenCode worker', type: 'opencode', model: 'gpt-6-luna', instructions: 'Work.' }], edges: [],
    } }),
  });
  assert.equal(response.status, 400);
  assert.match(body.error, /provider\/model/i);
});

test('OpenCode blocked status, malformed final text, stream errors, and missing required handoff fail the job', async (t) => {
  for (const scenario of [
    { option: 'opencodeBlocked', expected: /reported that it could not complete/i },
    { option: 'opencodeBadJson', expected: /not valid JSON/i },
    { option: 'opencodeErrorEvent', expected: /Provider rejected request/ },
    { option: 'opencodeOmitHandoff', expected: /did not produce a valid handoff/i },
  ]) {
    await t.test(scenario.option, async (st) => {
      const fx = await fixture(st, { [scenario.option]: true });
      const workflow = {
        id: 'workflow-opencode-failure', name: 'Failure pipeline', version: 1, active: true,
        nodes: [
          { id: 'first', name: 'OpenCode worker', type: 'opencode', model: 'openai/gpt-6-luna', instructions: 'Handle this.' },
          { id: 'second', name: 'Next worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Continue.' },
        ],
        edges: [{ id: 'edge', source: 'first', target: 'second' }],
      };
      const saved = await fx.request('/v1/gui/workflow', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow }),
      });
      assert.equal(saved.response.status, 200);
      const accepted = await fx.request('/v1/gui/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'Run failure case.' }),
      });
      const job = await waitJob(fx.request, accepted.body.job_id);
      assert.equal(job.status, 'failed');
      assert.match(job.error, scenario.expected);
      assert.equal(job.node_runs[1].status, 'pending');
    });
  }
});

test('codex thinking level is stored per worker, passed to the CLI, and defaults to medium', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-effort',
    name: 'Effort Workflow',
    version: 1,
    active: true,
    nodes: [
      { id: 'w1', name: 'Thinker', type: 'codex', model: 'gpt-6-luna', effort: 'xhigh', instructions: 'Think hard.' },
      { id: 'w2', name: 'Default', type: 'codex', model: 'gpt-6-astra', instructions: 'Default effort.' },
    ],
    edges: [{ id: 'e1', source: 'w1', target: 'w2' }],
  };
  const { response: saveResp, body: saved } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });
  assert.equal(saveResp.status, 200);
  assert.equal(saved.workflow.nodes[0].effort, 'xhigh');
  assert.equal(saved.workflow.nodes[1].effort, '');

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Effort work order.', submission_id: 'sub-effort' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.node_runs[0].effort, 'xhigh');
  assert.equal(job.node_runs[1].effort, 'medium');

  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(executions.length, 2);
  const effortArg = (execution) => execution.args[execution.args.indexOf('--config') + 1];
  assert.equal(effortArg(executions[0]), 'model_reasoning_effort=xhigh');
  assert.equal(effortArg(executions[1]), 'model_reasoning_effort=medium');

  const invalid = {
    name: 'Bad Effort',
    nodes: [{ id: 'w1', name: 'Bad', type: 'codex', model: 'gpt-6-luna', effort: 'turbo', instructions: 'Bad.' }],
    edges: [],
  };
  const { response: badResp, body: badBody } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: invalid }),
  });
  assert.equal(badResp.status, 400);
  assert.match(badBody.error, /thinking level/i);
});

async function submitSoloAgyJob(request, submissionId) {
  await request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: {
      id: 'workflow-observability',
      name: 'Observability Solo',
      nodes: [{ id: 'w1', name: 'Solo', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do the work.' }],
      edges: [],
    } }),
  });
  const { body: accepted } = await request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Observe this run.', submission_id: submissionId }),
  });
  return accepted.job_id;
}

test('run observability: completed job exposes ordered events, timing, usage, and summary', async (t) => {
  const fx = await fixture(t, { agyUsage: true });
  const jobId = await submitSoloAgyJob(fx.request, 'sub-observability-ok');

  const job = await waitJob(fx.request, jobId);
  assert.equal(job.status, 'succeeded');
  const node = job.node_runs[0];
  assert.ok(node.started_at, 'expected a worker start timestamp');
  assert.ok(node.finished_at, 'expected a worker finish timestamp');
  assert.ok(typeof node.duration_ms === 'number' && node.duration_ms >= 0, 'expected a derived duration');
  assert.ok(Date.parse(node.finished_at) >= Date.parse(node.started_at), 'expected ordered timestamps');
  assert.equal(node.error_category, null);
  const expectedUsage = { input_tokens: 148, output_tokens: 45, cached_input_tokens: 25, cache_read_tokens: 25, reasoning_tokens: 5, provider: 'google', model: 'gemini-3.8-flash-low', scope: 'cumulative', accounting_scope: 'execution', source: 'agy-step-usage+result-total-verified', trusted: true, complete: false, identity_consistent: true };
  assert.deepEqual(node.usage, expectedUsage);
  assert.ok(typeof job.last_event_seq === 'number' && job.last_event_seq > 0);

  const { response: eventsResp, body: eventsBody } = await fx.request(`/v1/jobs/${jobId}/events?limit=500`);
  assert.equal(eventsResp.status, 200);
  const types = eventsBody.events.map((e) => e.type);
  const order = ['job.accepted', 'job.started', 'node.started', 'node.handoff_recorded', 'node.completed', 'job.finished'];
  let cursor = -1;
  for (const type of order) {
    const next = types.indexOf(type, cursor + 1);
    assert.ok(next > cursor, `expected ordered event ${type} in [${types.join(', ')}]`);
    cursor = next;
  }
  const seqs = eventsBody.events.map((e) => e.seq);
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs);
  for (const event of eventsBody.events) {
    assert.ok(!Number.isNaN(Date.parse(event.at)), 'expected parseable event timestamps');
    assert.ok(!JSON.stringify(event.payload).includes('Observe this run') || event.type.startsWith('job.'), 'no work-order text in node payloads');
  }
  const completed = eventsBody.events.find((e) => e.type === 'node.completed');
  assert.deepEqual(completed.payload.usage, expectedUsage);

  const { response: pageResp, body: pageBody } = await fx.request(`/v1/jobs/${jobId}/events?after_seq=2&limit=2`);
  assert.equal(pageResp.status, 200);
  assert.equal(pageBody.events.length, 2);
  assert.ok(pageBody.events.every((e) => e.seq > 2));

  const { response: summaryResp, body: summary } = await fx.request(`/v1/jobs/${jobId}/summary`);
  assert.equal(summaryResp.status, 200);
  assert.equal(summary.status, 'succeeded');
  assert.ok(typeof summary.queue_ms === 'number' && summary.queue_ms >= 0, 'expected queue time separate from execution');
  assert.equal(summary.nodes.length, 1);
  assert.equal(summary.nodes[0].duration_ms, node.duration_ms);
  assert.deepEqual(summary.nodes[0].usage, expectedUsage);
  assert.equal(summary.error, null);
});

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
    assert.equal(job.node_runs[0].exit?.timeout, true);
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
  await t.test('unreliable usage stays unknown, never zero', async (st) => {
    const fx = await fixture(st, { agyBadUsage: true });
    const jobId = await submitSoloAgyJob(fx.request, 'sub-observability-bad-usage');
    const job = await waitJob(fx.request, jobId);
    assert.equal(job.status, 'succeeded');
    assert.equal(job.node_runs[0].usage, null);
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
  assert.equal(job.node_runs[0].started_at, null);
  assert.equal(job.node_runs[0].finished_at, null);
  assert.equal(job.node_runs[0].duration_ms, null);
  assert.equal(job.node_runs[0].usage, null);
  const { body: summary } = await fx.request('/v1/jobs/legacy-observability/summary');
  assert.equal(summary.queue_ms, null);
  assert.equal(summary.nodes[0].duration_ms, null);
  assert.equal(summary.nodes[0].usage, null);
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

test('run observability: long chains page fully on reconnect', async (t) => {
  const fx = await fixture(t);
  const count = 170;
  const nodes = [];
  const edges = [];
  for (let i = 0; i < count; i += 1) {
    nodes.push({ id: `w${i}`, name: `Worker ${i}`, type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do the work.' });
    if (i > 0) edges.push({ id: `e${i}`, source: `w${i - 1}`, target: `w${i}` });
  }
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: { id: 'workflow-long-chain', name: 'Long Chain', nodes, edges } }),
  });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Walk the long chain.', submission_id: 'sub-observability-long' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.node_runs.length, count);

  // The first page alone is incomplete: the client must follow the cursor.
  const { body: first } = await fx.request(`/v1/jobs/${accepted.job_id}/events?limit=500`);
  assert.equal(first.events.length, 500);
  assert.ok(first.next_after_seq < first.last_event_seq, 'expected more retained events than one page holds');

  // Same walk the reconnecting UI performs: follow next_after_seq to the end.
  const seen = [];
  let after = 0;
  for (let page = 0; page < 10; page += 1) {
    const { body } = await fx.request(`/v1/jobs/${accepted.job_id}/events?after_seq=${after}&limit=500`);
    seen.push(...body.events);
    if (body.events.length === 0 || body.next_after_seq === after) break;
    after = body.next_after_seq;
  }
  assert.equal(seen.length, first.last_event_seq, 'expected every retained event retrieved across pages');
  assert.equal(new Set(seen.map((e) => e.seq)).size, seen.length, 'expected no duplicated events across pages');
  assert.equal(seen.filter((e) => e.type === 'node.completed').length, count);
});

test('run observability: arbitrary opaque secrets in process output are not persisted', async (t) => {
  const fx = await fixture(t, { coderSecretStderr: true });
  const sse = await openSse(t, fx);
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: {
      id: 'workflow-opaque-secret',
      name: 'Opaque Secret',
      nodes: [{ id: 'w1', name: 'Worker', type: 'codex', model: 'gpt-6-luna', instructions: 'Do the work.' }],
      edges: [],
    } }),
  });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Handle secrets safely.', submission_id: 'sub-observability-opaque' }),
  });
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

async function submitJobWithTarget(request, { workOrder, submissionId, projectRoot, nodes, edges }) {
  if (nodes) {
    await request('/v1/gui/workflow', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workflow: { id: 'workflow-task2', name: 'Task2', nodes, edges: edges || [] } }),
    });
  }
  const { body } = await request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: workOrder, submission_id: submissionId, ...(projectRoot ? { project_root: projectRoot } : {}) }),
  });
  return body.job_id;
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
  const { body: context } = await fx.request('/v1/gui/context');
  assert.equal(context.dispatcher.max_active_jobs, 2);
  assert.equal(context.dispatcher.active_jobs.length, 2);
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

test('durable control: canceling a running job stops the tree and later nodes', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 8000, agySpawnChild: true, cancelKillGraceMs: 500 });
  const target = path.join(fx.root, 'ordinary-folder');
  const nodes = [
    { id: 'w1', name: 'First', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'First work.' },
    { id: 'w2', name: 'Second', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Second work.' },
  ];
  const jobId = await submitJobWithTarget(fx.request, {
    workOrder: 'Cancel running tree.',
    submissionId: 'sub-task2-cancelrun',
    projectRoot: target,
    nodes,
    edges: [{ id: 'e1', source: 'w1', target: 'w2' }],
  });
  // Wait until the first worker is actually running.
  let running = null;
  for (let i = 0; i < 100; i += 1) {
    const { body } = await fx.request(`/v1/jobs/${jobId}`);
    if (body.status === 'running') { running = body; break; }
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
  assert.equal(final.node_runs[1].status, 'pending');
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
  // No later node may start after the terminal state settles.
  await new Promise((resolve) => setTimeout(resolve, 800));
  const { body: again } = await fx.request(`/v1/jobs/${jobId}`);
  assert.equal(again.status, 'canceled');
  assert.equal(again.node_runs[1].status, 'pending');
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
console.log(JSON.stringify({ event: 'result', result: { result: { status: 'SUCCESS', denied_actions: [], structured_output: result } } }));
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
  await parked.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: { id: 'w', name: 'W', nodes: [{ id: 'w1', name: 'Solo', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do.' }], edges: [] } }),
  });
  const { body: accepted } = await parked.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Parked work.', submission_id: 'sub-task2-parked' }),
  });
  const { body: queued } = await parked.request(`/v1/jobs/${accepted.job_id}`);
  assert.equal(queued.status, 'queued');
  await parked.stop();
  const resumed = await startService(t, root, { QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js') });
  const { body: after } = await resumed.request(`/v1/jobs/${accepted.job_id}`);
  assert.equal(after.status === 'queued' || after.status === 'running' || after.status === 'succeeded', true);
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

test('acceptance: required_text check passes when text found in worker output', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-acceptance-text',
    name: 'Acceptance Text',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'token-check', type: 'required_text', config: { text: 'AGY task verified' } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-text-pass',
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.acceptance_status, 'passed');
  assert.ok(Array.isArray(job.acceptance_results));
  assert.equal(job.acceptance_results.length, 1);
  assert.equal(job.acceptance_results[0].check_id, 'token-check');
  assert.equal(job.acceptance_results[0].status, 'passed');
  assert.ok(job.acceptance_results[0].evidence.includes('found'));
});

test('acceptance: required_text check fails when worker claims PASS but text missing', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-acceptance-fail',
    name: 'Acceptance Fail',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'missing-token', type: 'required_text', config: { text: 'REQUIRED_TOKEN_12345' } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-text-fail',
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'failed');
  assert.ok(Array.isArray(job.acceptance_results));
  assert.equal(job.acceptance_results[0].status, 'failed');
  assert.ok(job.acceptance_results[0].evidence.includes('not found'));
});

test('acceptance: git_diff_clean catches modified target file', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 2000 });
  const targetDir = path.join(fx.root, 'git-target');
  await mkdir(targetDir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'file.txt'), 'original');
  execFileSync('git', ['add', '.'], { cwd: targetDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });

  const workflow = {
    id: 'workflow-acceptance-git',
    name: 'Acceptance Git',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-git-clean',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 500));
  await writeFile(path.join(targetDir, 'file.txt'), 'modified');

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'failed');
  assert.ok(job.acceptance_results[0].evidence.includes('differs from submission baseline'));
});

test('acceptance: git_diff_clean returns unknown when git not available', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'no-git-target');
  await mkdir(targetDir, { recursive: true });

  const workflow = {
    id: 'workflow-acceptance-nogit',
    name: 'Acceptance NoGit',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-nogit',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'unknown');
  assert.ok(job.acceptance_results[0].evidence.includes('No submission-time baseline'));
});

test('acceptance: verification_command runs and fails with non-zero exit', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'cmd-target');
  await mkdir(targetDir, { recursive: true });
  await writeFile(path.join(targetDir, 'verify.sh'), '#!/bin/bash\necho "verification failed" >&2\nexit 1\n', { mode: 0o755 });

  const workflow = {
    id: 'workflow-acceptance-cmd',
    name: 'Acceptance Cmd',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'verify', type: 'verification_command', config: { argv: ['./verify.sh'], timeout_ms: 5000 } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-cmd-fail',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'failed');
  assert.ok(job.acceptance_results[0].evidence.includes('Command exited with code 1'));
});

test('acceptance: verification_command passes with zero exit', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'cmd-target-pass');
  await mkdir(targetDir, { recursive: true });
  await writeFile(path.join(targetDir, 'verify.sh'), '#!/bin/bash\necho "all good"\nexit 0\n', { mode: 0o755 });

  const workflow = {
    id: 'workflow-acceptance-cmd-pass',
    name: 'Acceptance Cmd Pass',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'verify', type: 'verification_command', config: { argv: ['./verify.sh'], timeout_ms: 5000 } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-cmd-pass',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.acceptance_status, 'passed');
  assert.ok(job.acceptance_results[0].evidence.includes('Command exited with code 0'));
});

test('acceptance: idempotency rejects different checks with same submission ID', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-acceptance-idem',
    name: 'Acceptance Idem',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks1 = [{ id: 'check1', type: 'required_text', config: { text: 'foo' } }];
  const checks2 = [{ id: 'check2', type: 'required_text', config: { text: 'bar' } }];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-idem',
      acceptance_checks: checks1,
    }),
  });

  const { response: replayResp, body: replay } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-idem',
      acceptance_checks: checks2,
    }),
  });

  assert.equal(replayResp.status, 409);
  assert.match(replay.error, /different acceptance checks/);
});

test('acceptance: expected_files and forbidden_files checks work', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'files-target');
  await mkdir(targetDir, { recursive: true });
  await writeFile(path.join(targetDir, 'expected.txt'), 'expected content');

  const workflow = {
    id: 'workflow-acceptance-files',
    name: 'Acceptance Files',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'has-expected', type: 'expected_files', config: { paths: ['expected.txt'] } },
    { id: 'no-forbidden', type: 'forbidden_files', config: { paths: ['forbidden.txt'] } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-files',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.acceptance_status, 'passed');
  assert.equal(job.acceptance_results.length, 2);
  assert.equal(job.acceptance_results[0].status, 'passed');
  assert.equal(job.acceptance_results[1].status, 'passed');
});

test('acceptance: job without checks shows not_configured', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-no-checks',
    name: 'No Checks',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-no-checks',
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.acceptance_status, 'not_configured');
  assert.equal(job.acceptance_results, null);
});

test('acceptance: canceled job with checks shows unknown', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 5000 });
  const workflow = {
    id: 'workflow-acceptance-cancel',
    name: 'Acceptance Cancel',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'token-check', type: 'required_text', config: { text: 'AGY task verified' } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-cancel',
      acceptance_checks: checks,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 500));

  const { body: cancelResult } = await fx.request(`/v1/jobs/${accepted.job_id}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'Test cancellation' }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'canceled');
  assert.equal(job.acceptance_status, 'unknown');
  assert.ok(job.acceptance_results[0].evidence.includes('canceled'));
});

test('acceptance: failed job with checks shows unknown', async (t) => {
  const fx = await fixture(t, { agyFails: true });
  const workflow = {
    id: 'workflow-acceptance-fail-job',
    name: 'Acceptance Fail Job',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'token-check', type: 'required_text', config: { text: 'AGY task verified' } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-acceptance-fail-job',
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'unknown');
  assert.ok(job.acceptance_results[0].evidence.includes('failed'));
});

test('acceptance: CLI submit with --checks file works', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'cli-checks-target');
  await mkdir(targetDir, { recursive: true });

  const workflow = {
    id: 'workflow-cli-checks',
    name: 'CLI Checks',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checksFile = path.join(fx.root, 'checks.json');
  await writeFile(checksFile, JSON.stringify([
    { id: 'token-check', type: 'required_text', config: { text: 'AGY task verified' } },
  ]));

  const workOrderFile = path.join(fx.root, 'work-order.md');
  await writeFile(workOrderFile, 'Do the work.');

  const cliProc = spawn(process.execPath, [path.join(repoRoot, 'src/cli.js'), 'submit', workOrderFile, '--checks', checksFile, '--submission-id', 'sub-cli-checks'], {
    cwd: targetDir,
    env: { ...process.env, QUEEN_URL: fx.url, QUEEN_DATA_DIR: path.join(fx.root, 'state') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  cliProc.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  cliProc.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const [code] = await once(cliProc, 'exit');
  assert.equal(code, 0, stderr);
  const receipt = JSON.parse(stdout.trim());
  assert.equal(receipt.submission_id, 'sub-cli-checks');

  const job = await waitJob(fx.request, receipt.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.acceptance_status, 'passed');
});

test('acceptance: CLI acceptance command shows results', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-cli-acceptance',
    name: 'CLI Acceptance',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'token-check', type: 'required_text', config: { text: 'AGY task verified' } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-cli-acceptance',
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);

  const cliProc = spawn(process.execPath, [path.join(repoRoot, 'src/cli.js'), 'acceptance', job.job_id], {
    cwd: path.join(fx.root, 'ordinary-folder'),
    env: { ...process.env, QUEEN_URL: fx.url, QUEEN_DATA_DIR: path.join(fx.root, 'state') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  cliProc.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  cliProc.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const [code] = await once(cliProc, 'exit');
  assert.equal(code, 0, stderr);
  const result = JSON.parse(stdout.trim());
  assert.equal(result.job_id, job.job_id);
  assert.equal(result.acceptance_status, 'passed');
  assert.ok(Array.isArray(result.acceptance_results));
  assert.equal(result.acceptance_results.length, 1);
});

test('acceptance: malformed acceptance_checks (non-array) returns 400', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-malformed-checks',
    name: 'Malformed Checks',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { response, body } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-malformed-checks',
      acceptance_checks: 'not-an-array',
    }),
  });

  assert.equal(response.status, 400);
  assert.match(body.error, /must be an array/);
});

test('acceptance: worker-written file fails read-only git_diff_clean check', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 2000 });
  const targetDir = path.join(fx.root, 'readonly-target');
  await mkdir(targetDir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'file.txt'), 'original');
  execFileSync('git', ['add', '.'], { cwd: targetDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });

  const workflow = {
    id: 'workflow-readonly-check',
    name: 'Readonly Check',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-readonly-check',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 500));
  await writeFile(path.join(targetDir, 'worker-output.txt'), 'worker wrote this');

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'failed');
  assert.ok(job.acceptance_results[0].evidence.includes('differs from submission baseline'));
});

test('acceptance: missing pre-run baseline stays unknown', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'no-baseline-target');
  await mkdir(targetDir, { recursive: true });

  const workflow = {
    id: 'workflow-no-baseline',
    name: 'No Baseline',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-no-baseline',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'unknown');
  assert.ok(job.acceptance_results[0].evidence.includes('No submission-time baseline'));
});

test('acceptance: wait returns only after acceptance settles', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'wait-target');
  await mkdir(targetDir, { recursive: true });
  await writeFile(path.join(targetDir, 'verify.sh'), '#!/bin/bash\nsleep 1\necho "done"\nexit 0\n', { mode: 0o755 });

  const workflow = {
    id: 'workflow-wait-acceptance',
    name: 'Wait Acceptance',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'verify', type: 'verification_command', config: { argv: ['./verify.sh'], timeout_ms: 10000 } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-wait-acceptance',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.acceptance_status, 'passed');
  assert.ok(job.acceptance_results[0].evidence.includes('Command exited with code 0'));
});

test('acceptance: verification_command with secret-safe evidence', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'secret-target');
  await mkdir(targetDir, { recursive: true });
  await writeFile(path.join(targetDir, 'verify.sh'), '#!/bin/bash\necho "secret-password-123"\nexit 0\n', { mode: 0o755 });

  const workflow = {
    id: 'workflow-secret-safe',
    name: 'Secret Safe',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'verify', type: 'verification_command', config: { argv: ['./verify.sh'], timeout_ms: 5000 } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-secret-safe',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.acceptance_status, 'passed');
  assert.ok(job.acceptance_results[0].evidence.includes('Command exited with code 0'));
  assert.ok(!job.acceptance_results[0].evidence.includes('secret-password-123'));
});

test('acceptance: allowed_changed_paths with baseline detects disallowed changes', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 2000 });
  const targetDir = path.join(fx.root, 'allowed-paths-target');
  await mkdir(targetDir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'allowed.txt'), 'allowed');
  await writeFile(path.join(targetDir, 'disallowed.txt'), 'disallowed');
  execFileSync('git', ['add', '.'], { cwd: targetDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });

  const workflow = {
    id: 'workflow-allowed-paths',
    name: 'Allowed Paths',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'only-allowed', type: 'allowed_changed_paths', config: { paths: ['allowed.txt'] } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-allowed-paths',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 500));
  await writeFile(path.join(targetDir, 'disallowed.txt'), 'modified');

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'failed');
  assert.ok(job.acceptance_results[0].evidence.includes('Disallowed new changes'));
});

test('acceptance: allowed_changed_paths entries cover whole folders, in either slash style', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 2000 });
  const { execFileSync } = await import('node:child_process');
  const workflow = { id: 'workflow-allowed-folders', name: 'Allowed Folders', nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }], edges: [] };
  await fx.request('/v1/gui/workflow', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow }) });
  const run = async (name, paths, touch) => {
    const targetDir = path.join(fx.root, name);
    await mkdir(path.join(targetDir, 'src', 'lib'), { recursive: true });
    await mkdir(path.join(targetDir, 'srcx'), { recursive: true });
    execFileSync('git', ['init'], { cwd: targetDir });
    execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
    await writeFile(path.join(targetDir, 'src', 'lib', 'a.js'), 'a');
    await writeFile(path.join(targetDir, 'srcx', 'b.js'), 'b');
    execFileSync('git', ['add', '.'], { cwd: targetDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });
    const { body: accepted } = await fx.request('/v1/gui/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      work_order: 'Do the work.', submission_id: `sub-${name}`, project_root: targetDir,
      acceptance_checks: [{ id: 'scope', type: 'allowed_changed_paths', config: { paths } }],
    }) });
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (const file of touch) await writeFile(path.join(targetDir, file), 'changed');
    return waitJob(fx.request, accepted.job_id);
  };
  assert.equal((await run('inside', ['src'], ['src/lib/a.js', 'src/new.js'])).acceptance_status, 'passed');
  assert.equal((await run('windows-style', ['src\\lib\\'], ['src/lib/a.js'])).acceptance_status, 'passed');
  const outside = await run('outside', ['src'], ['srcx/b.js']);
  assert.equal(outside.acceptance_status, 'failed');
  assert.match(outside.acceptance_results[0].evidence, /Disallowed new changes: srcx\/b\.js/);
});

test('acceptance: cancel during verification_command leaves acceptance unknown', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 1000 });
  const targetDir = path.join(fx.root, 'cancel-cmd-target');
  await mkdir(targetDir, { recursive: true });
  await writeFile(path.join(targetDir, 'verify.sh'), '#!/bin/bash\nsleep 30\nexit 0\n', { mode: 0o755 });

  const workflow = {
    id: 'workflow-cancel-cmd',
    name: 'Cancel Cmd',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'slow-verify', type: 'verification_command', config: { argv: ['./verify.sh'], timeout_ms: 60000 } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-cancel-cmd',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 2000));

  const { body: cancelResult } = await fx.request(`/v1/jobs/${accepted.job_id}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'Cancel during verification' }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'canceled');
  assert.equal(job.acceptance_status, 'unknown');
});

test('acceptance: git_diff_clean detects content change in pre-existing dirty file', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 2000 });
  const targetDir = path.join(fx.root, 'content-change-target');
  await mkdir(targetDir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'dirty.txt'), 'original content');
  execFileSync('git', ['add', '.'], { cwd: targetDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'dirty.txt'), 'modified content');

  const workflow = {
    id: 'workflow-content-change',
    name: 'Content Change',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-content-change',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 500));
  await writeFile(path.join(targetDir, 'dirty.txt'), 'further modified content');

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'failed');
  assert.ok(job.acceptance_results[0].actual.content_changed === true);
});

test('acceptance: job without checks shows not_configured in API', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-not-configured',
    name: 'Not Configured',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-not-configured',
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.acceptance_status, 'not_configured');
  assert.equal(job.acceptance_results, null);
});

test('acceptance: >50 untracked files returns unknown', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'many-untracked-target');
  await mkdir(targetDir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'committed.txt'), 'committed');
  execFileSync('git', ['add', '.'], { cwd: targetDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });

  for (let i = 0; i < 60; i++) {
    await writeFile(path.join(targetDir, `untracked-${i}.txt`), `content ${i}`);
  }

  const workflow = {
    id: 'workflow-many-untracked',
    name: 'Many Untracked',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-many-untracked',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'unknown');
  assert.ok(job.acceptance_results[0].evidence.includes('Too many untracked files'));
});

test('acceptance: oversized file returns unknown', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'oversized-target');
  await mkdir(targetDir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'committed.txt'), 'committed');
  execFileSync('git', ['add', '.'], { cwd: targetDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });

  const oversizedContent = 'x'.repeat(200_000);
  await writeFile(path.join(targetDir, 'oversized.txt'), oversizedContent);

  const workflow = {
    id: 'workflow-oversized',
    name: 'Oversized',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-oversized',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'unknown');
  assert.ok(job.acceptance_results[0].evidence.includes('oversized'));
});

test('acceptance: file grown beyond cap after submission returns unknown', async (t) => {
  const fx = await fixture(t, { agyDelayMs: 2000 });
  const targetDir = path.join(fx.root, 'grown-file-target');
  await mkdir(targetDir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'committed.txt'), 'committed');
  execFileSync('git', ['add', '.'], { cwd: targetDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'small.txt'), 'small content');

  const workflow = {
    id: 'workflow-grown-file',
    name: 'Grown File',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-grown-file',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 500));
  await writeFile(path.join(targetDir, 'small.txt'), 'x'.repeat(200_000));

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'unknown');
  assert.ok(job.acceptance_results[0].evidence.includes('oversized'));
});

test('acceptance: unreadable file at baseline returns unknown', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'unreadable-target');
  await mkdir(targetDir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'committed.txt'), 'committed');
  execFileSync('git', ['add', '.'], { cwd: targetDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'unreadable.txt'), 'secret content');
  await chmod(path.join(targetDir, 'unreadable.txt'), 0o000);

  const workflow = {
    id: 'workflow-unreadable',
    name: 'Unreadable',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-unreadable',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'unknown');
  assert.ok(job.acceptance_results[0].evidence.includes('unhashable'));

  await chmod(path.join(targetDir, 'unreadable.txt'), 0o644);
});

test('acceptance: symlink in target returns unknown', async (t) => {
  const fx = await fixture(t);
  const targetDir = path.join(fx.root, 'symlink-target');
  await mkdir(targetDir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: targetDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: targetDir });
  await writeFile(path.join(targetDir, 'committed.txt'), 'committed');
  execFileSync('git', ['add', '.'], { cwd: targetDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetDir });

  const outsideDir = path.join(fx.root, 'outside-target');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(path.join(outsideDir, 'outside.txt'), 'outside content');
  await symlink(path.join(outsideDir, 'outside.txt'), path.join(targetDir, 'link.txt'));

  const workflow = {
    id: 'workflow-symlink',
    name: 'Symlink',
    nodes: [{ id: 'w1', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do work.' }],
    edges: [],
  };
  await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });

  const checks = [
    { id: 'no-changes', type: 'git_diff_clean', config: { allow_untracked: false } },
  ];

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      work_order: 'Do the work.',
      submission_id: 'sub-symlink',
      project_root: targetDir,
      acceptance_checks: checks,
    }),
  });

  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.acceptance_status, 'unknown');
  assert.ok(job.acceptance_results[0].evidence.includes('unhashable'));
});

// --- Slice 06: multiple saved workflows ------------------------------------

async function createWorkflow(request, { id, name, workerName = 'Solo', instructions = 'Do the work.', workerId = 'w1' }) {
  const body = { name, nodes: [{ id: workerId, name: workerName, type: 'agy', model: 'gemini-3.8-flash-low', instructions }], edges: [] };
  if (id) body.id = id;
  const { response, body: data } = await request('/v1/workflows', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 201, JSON.stringify(data));
  return data.workflow;
}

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

test('slice 06: migration preserves the saved workflow as default with scoped manifests', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-slice6-migrate-'));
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
  const legacyWorkflow = {
    id: 'workflow-legacy-keep',
    name: 'Legacy Canvas',
    version: 3,
    active: true,
    nodes: [{ id: 'w1', name: 'Keeper', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Keep this work.', position: { x: 111, y: 222 } }],
    edges: [],
  };
  db.prepare('INSERT INTO settings VALUES(?, ?)').run('workflow', JSON.stringify(legacyWorkflow));
  const now = new Date().toISOString();
  db.prepare('INSERT INTO jobs VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'legacy-job-6', 'legacy-sub-6', 'old order', 'Keep this work.', 'succeeded', 'done', null, null, now, now
  );
  db.close();
  await mkdir(path.join(root, 'state', 'workers', 'w1'), { recursive: true });
  await writeFile(
    path.join(root, 'state', 'workers', 'w1', 'manifest.json'),
    JSON.stringify({ id: 'w1', name: 'Keeper', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Keep this work.', skills: [] })
  );

  const fx = await startService(t, root);
  const { body: listed } = await fx.request('/v1/workflows');
  assert.equal(listed.workflows.length, 1);
  assert.equal(listed.default_id, 'workflow-legacy-keep');
  assert.equal(listed.workflows[0].name, 'Legacy Canvas');
  assert.equal(listed.workflows[0].nodes[0].instructions, 'Keep this work.');
  assert.equal(listed.workflows[0].nodes[0].position.x, 111);

  const { body: context } = await fx.request('/v1/gui/context');
  assert.equal(context.workflow.id, 'workflow-legacy-keep');
  assert.equal(context.workflow.name, 'Legacy Canvas');
  assert.equal(context.default_id, 'workflow-legacy-keep');

  // Flat manifest moved under the workflow scope; legacy settings key removed.
  const scoped = JSON.parse(await readFile(path.join(root, 'state', 'workers', 'workflow-legacy-keep', 'w1', 'manifest.json'), 'utf8'));
  assert.equal(scoped.instructions, 'Keep this work.');
  const checkDb = new DatabaseSync(path.join(root, 'state', 'queen.sqlite'));
  assert.equal(checkDb.prepare("SELECT value FROM settings WHERE key = 'workflow'").get(), undefined);
  checkDb.close();

  // Historical job backfilled with the default workflow identity.
  const { body: job } = await fx.request('/v1/jobs/legacy-job-6');
  assert.equal(job.workflow_id, 'workflow-legacy-keep');
  assert.equal(job.workflow_name, 'Legacy Canvas');
});

test('slice 06: workers with the same ID in different workflows stay independent', async (t) => {
  const fx = await fixture(t);
  const a = await createWorkflow(fx.request, { name: 'Alpha', workerName: 'Worker-A', instructions: 'ALPHA-INST' });
  const b = await createWorkflow(fx.request, { name: 'Beta', workerName: 'Worker-B', instructions: 'BETA-INST' });

  const { body: gotA } = await fx.request(`/v1/workflows/${a.id}`);
  const { body: gotB } = await fx.request(`/v1/workflows/${b.id}`);
  assert.equal(gotA.workflow.nodes[0].instructions, 'ALPHA-INST');
  assert.equal(gotB.workflow.nodes[0].instructions, 'BETA-INST');

  // Editing A must not change B.
  const { response: putResp } = await fx.request(`/v1/workflows/${a.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: { id: a.id, name: 'Alpha', nodes: [{ id: 'w1', name: 'Worker-A2', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'ALPHA-V2' }], edges: [] } }),
  });
  assert.equal(putResp.status, 200);
  const { body: afterB } = await fx.request(`/v1/workflows/${b.id}`);
  assert.equal(afterB.workflow.nodes[0].instructions, 'BETA-INST');
  assert.equal(afterB.workflow.nodes[0].name, 'Worker-B');

  const manifestA = JSON.parse(await readFile(path.join(fx.root, 'state', 'workers', a.id, 'w1', 'manifest.json'), 'utf8'));
  const manifestB = JSON.parse(await readFile(path.join(fx.root, 'state', 'workers', b.id, 'w1', 'manifest.json'), 'utf8'));
  assert.equal(manifestA.instructions, 'ALPHA-V2');
  assert.equal(manifestB.instructions, 'BETA-INST');
});

test('slice 06: workflow CRUD enforces names, IDs, chains, and default/deletion guards', async (t) => {
  const fx = await fixture(t);
  const { body: initial } = await fx.request('/v1/workflows');
  const initialDefault = initial.default_id;
  assert.ok(initialDefault);

  const a = await createWorkflow(fx.request, { name: 'Alpha' });
  // Case-insensitive name collision.
  const { response: dupName, body: dupNameBody } = await fx.request('/v1/workflows', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'ALPHA' }),
  });
  assert.equal(dupName.status, 400);
  assert.match(dupNameBody.error, /already in use/i);
  // Duplicate ID.
  const { response: dupId, body: dupIdBody } = await fx.request('/v1/workflows', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: a.id, name: 'Other' }),
  });
  assert.equal(dupId.status, 400);
  assert.match(dupIdBody.error, /already in use/i);
  // Invalid linear chain (disconnected).
  const { response: badChain, body: badChainBody } = await fx.request('/v1/workflows', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Broken', nodes: [
      { id: 'a', name: 'A', type: 'agy', model: 'm', instructions: 'x' },
      { id: 'b', name: 'B', type: 'agy', model: 'm', instructions: 'y' },
    ], edges: [] }),
  });
  assert.equal(badChain.status, 400);
  assert.match(badChainBody.error, /disconnected|linear/i);
  // Rename to a taken name fails.
  const b = await createWorkflow(fx.request, { name: 'Beta' });
  const { response: renameTaken } = await fx.request(`/v1/workflows/${b.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: { id: b.id, name: 'alpha', nodes: b.nodes, edges: b.edges } }),
  });
  assert.equal(renameTaken.status, 400);
  // Unknown workflow.
  const { response: missing } = await fx.request('/v1/workflows/no-such-wf');
  assert.equal(missing.status, 404);

  // Designate a new default.
  const { response: setResp, body: setBody } = await fx.request(`/v1/workflows/${b.id}/default`, { method: 'POST' });
  assert.equal(setResp.status, 200);
  assert.equal(setBody.default_id, b.id);
  // Deleting the default is blocked until another default is chosen.
  const { response: delDefault, body: delDefaultBody } = await fx.request(`/v1/workflows/${b.id}`, { method: 'DELETE' });
  assert.equal(delDefault.status, 400);
  assert.match(delDefaultBody.error, /default/i);
  // Deleting a non-default works.
  const { response: delA } = await fx.request(`/v1/workflows/${a.id}`, { method: 'DELETE' });
  assert.equal(delA.status, 200);
  // Deleting down to the last workflow is blocked.
  await fx.request(`/v1/workflows/${initialDefault}/default`, { method: 'POST' });
  const { response: delB } = await fx.request(`/v1/workflows/${b.id}`, { method: 'DELETE' });
  assert.equal(delB.status, 200);
  const { response: delLast, body: delLastBody } = await fx.request(`/v1/workflows/${initialDefault}`, { method: 'DELETE' });
  assert.equal(delLast.status, 400);
  assert.match(delLastBody.error, /last workflow/i);
});

test('slice 06: default vs explicit selection; default change affects only new submissions', async (t) => {
  const fx = await fixture(t);
  const a = await createWorkflow(fx.request, { name: 'Alpha', workerName: 'Worker-A' });
  const b = await createWorkflow(fx.request, { name: 'Beta', workerName: 'Worker-B' });
  await fx.request(`/v1/workflows/${a.id}/default`, { method: 'POST' });

  const submit = async (workOrder, submissionId, extra = {}) => {
    const { response, body } = await fx.request('/v1/gui/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ work_order: workOrder, submission_id: submissionId, ...extra }),
    });
    assert.ok([200, 202].includes(response.status), JSON.stringify(body));
    return body;
  };

  const onDefault = await submit('Work default.', 'sub-06-default-1');
  assert.equal(onDefault.workflow_id, a.id);
  const onName = await submit('Work beta by name.', 'sub-06-beta-1', { workflow: 'beta' });
  assert.equal(onName.workflow_id, b.id);
  const onLowerName = await submit('Work beta lowercase.', 'sub-06-beta-2', { workflow: 'BETA' });
  assert.equal(onLowerName.workflow_id, b.id);
  const onId = await submit('Work beta by id.', 'sub-06-beta-3', { workflow_id: b.id });
  assert.equal(onId.workflow_id, b.id);
  const { response: unknownResp, body: unknownBody } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Work unknown.', submission_id: 'sub-06-unknown', workflow: 'no-such' }),
  });
  assert.equal(unknownResp.status, 400);
  assert.match(unknownBody.error, /unknown workflow/i);

  const [jobDefault, jobBeta] = await Promise.all([waitJob(fx.request, onDefault.job_id), waitJob(fx.request, onName.job_id)]);
  assert.equal(jobDefault.status, 'succeeded');
  assert.equal(jobBeta.status, 'succeeded');
  assert.equal(jobDefault.workflow_id, a.id);
  assert.equal(jobBeta.workflow_id, b.id);
  assert.equal(jobDefault.node_runs[0].name, 'Worker-A');
  assert.equal(jobBeta.node_runs[0].name, 'Worker-B');

  // Changing the default affects only new submissions.
  await fx.request(`/v1/workflows/${b.id}/default`, { method: 'POST' });
  const afterChange = await submit('Work after change.', 'sub-06-after');
  assert.equal(afterChange.workflow_id, b.id);
  const { body: stillA } = await fx.request(`/v1/jobs/${onDefault.job_id}`);
  assert.equal(stillA.workflow_id, a.id);
  assert.equal(stillA.workflow_name, 'Alpha');
});

test('slice 06: rename, edit, and deletion never change accepted jobs', async (t) => {
  const fx = await fixture(t);
  const a = await createWorkflow(fx.request, { name: 'Alpha', workerName: 'Worker-A', instructions: 'INST-A' });
  const b = await createWorkflow(fx.request, { name: 'Beta', workerName: 'Worker-B', instructions: 'INST-B' });
  await fx.request(`/v1/workflows/${a.id}/default`, { method: 'POST' });

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Frozen work.', submission_id: 'sub-06-frozen', workflow: b.id }),
  });
  const before = await waitJob(fx.request, accepted.job_id);
  assert.equal(before.status, 'succeeded');
  assert.equal(before.workflow_id, b.id);
  assert.equal(before.workflow_name, 'Beta');

  // Rename and edit the workflow after acceptance.
  const { response: renameResp } = await fx.request(`/v1/workflows/${b.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: { id: b.id, name: 'Beta-Renamed', nodes: [{ id: 'w1', name: 'Worker-B2', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'INST-B2' }], edges: [] } }),
  });
  assert.equal(renameResp.status, 200);
  const { body: stillFrozen } = await fx.request(`/v1/jobs/${accepted.job_id}`);
  assert.equal(stillFrozen.workflow_id, b.id);
  assert.equal(stillFrozen.workflow_name, 'Beta');
  assert.equal(stillFrozen.node_runs[0].name, 'Worker-B');

  // Delete the workflow (non-default); the job keeps its identity and snapshot.
  const { response: delResp } = await fx.request(`/v1/workflows/${b.id}`, { method: 'DELETE' });
  assert.equal(delResp.status, 200);
  const { body: afterDelete } = await fx.request(`/v1/jobs/${accepted.job_id}`);
  assert.equal(afterDelete.status, 'succeeded');
  assert.equal(afterDelete.workflow_id, b.id);
  assert.equal(afterDelete.workflow_name, 'Beta');
  const { body: summary } = await fx.request(`/v1/jobs/${accepted.job_id}/summary`);
  assert.equal(summary.workflow_id, b.id);
  assert.equal(summary.workflow_name, 'Beta');
});

test('slice 06: submission-ID replay binds the original workflow', async (t) => {
  const fx = await fixture(t);
  const a = await createWorkflow(fx.request, { name: 'Alpha', workerName: 'Worker-A' });
  const b = await createWorkflow(fx.request, { name: 'Beta', workerName: 'Worker-B' });
  await fx.request(`/v1/workflows/${a.id}/default`, { method: 'POST' });

  const post = (submissionId, workOrder, extra = {}) => fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: workOrder, submission_id: submissionId, ...extra }),
  });

  const { response: firstResp, body: first } = await post('sub-06-replay', 'Replay work.', { workflow: a.id });
  assert.equal(firstResp.status, 202);
  // Omitted selector replays the original snapshot even after the default changes.
  await fx.request(`/v1/workflows/${b.id}/default`, { method: 'POST' });
  const { response: replayResp, body: replay } = await post('sub-06-replay', 'Replay work.');
  assert.equal(replayResp.status, 200);
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.job_id, first.job_id);
  assert.equal(replay.workflow_id, a.id);
  // Same explicit workflow replays fine.
  const { response: replaySameResp, body: replaySame } = await post('sub-06-replay', 'Replay work.', { workflow: 'ALPHA' });
  assert.equal(replaySameResp.status, 200);
  assert.equal(replaySame.idempotent_replay, true);
  // Explicitly selecting a different workflow fails.
  const { response: replayDiffResp, body: replayDiff } = await post('sub-06-replay', 'Replay work.', { workflow: b.id });
  assert.equal(replayDiffResp.status, 409);
  assert.match(replayDiff.error, /different workflow/i);
  await waitJob(fx.request, first.job_id);
});

test('slice 06: queenctl workflows lists and submit --workflow selects', async (t) => {
  const fx = await fixture(t);
  const a = await createWorkflow(fx.request, { name: 'Alpha', workerName: 'Worker-A' });
  const b = await createWorkflow(fx.request, { name: 'Beta', workerName: 'Worker-B' });
  await fx.request(`/v1/workflows/${a.id}/default`, { method: 'POST' });

  const list = await runCli(fx, ['workflows']);
  assert.equal(list.code, 0, list.stderr);
  const listed = JSON.parse(list.stdout.trim());
  assert.equal(listed.default_id, a.id);
  assert.ok(listed.workflows.some((w) => w.id === a.id && w.name === 'Alpha'));
  assert.ok(listed.workflows.some((w) => w.id === b.id && w.name === 'Beta'));

  const orderFile = path.join(fx.root, 'work-order-06.md');
  await writeFile(orderFile, 'CLI workflow work.');
  const submit = await runCli(fx, ['submit', orderFile, '--submission-id', 'sub-06-cli', '--workflow', 'beta']);
  assert.equal(submit.code, 0, submit.stderr);
  const receipt = JSON.parse(submit.stdout.trim());
  assert.equal(receipt.workflow_id, b.id);
  const job = await waitJob(fx.request, receipt.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.workflow_id, b.id);
  assert.equal(job.node_runs[0].name, 'Worker-B');

  const bad = await runCli(fx, ['submit', orderFile, '--submission-id', 'sub-06-cli-bad', '--workflow', 'no-such']);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /unknown workflow/i);
});

test('slice 06: identical retry without selector replays after the original workflow is deleted', async (t) => {
  // Dispatcher parked so the job stays queued: deletion must not touch it.
  const fx = await fixture(t, { maxActiveJobs: 0 });
  const a = await createWorkflow(fx.request, { name: 'Alpha', workerName: 'Worker-A' });
  const { response: bResp, body: bBody } = await fx.request('/v1/workflows', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Blank' }),
  });
  assert.equal(bResp.status, 201);
  const b = bBody.workflow;
  await fx.request(`/v1/workflows/${a.id}/default`, { method: 'POST' });

  const { response: firstResp, body: first } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Queued replay work.', submission_id: 'sub-06-replay-del' }),
  });
  assert.equal(firstResp.status, 202);
  assert.equal(first.workflow_id, a.id);
  // Submission-time snapshot is on disk before any workflow change.
  await readFile(path.join(fx.root, 'state', 'jobs', first.job_id, 'snapshot', 'workers', 'w1', 'manifest.json'), 'utf8');

  // Delete the original workflow behind the queued job; blank default left.
  await fx.request(`/v1/workflows/${b.id}/default`, { method: 'POST' });
  const { response: delResp } = await fx.request(`/v1/workflows/${a.id}`, { method: 'DELETE' });
  assert.equal(delResp.status, 200);

  // A new submission with no selector now fails (blank default), but the
  // byte-identical retry without a selector still replays the frozen job.
  const { response: newResp } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Fresh work.', submission_id: 'sub-06-replay-del-new' }),
  });
  assert.equal(newResp.status, 400);
  const { response: replayResp, body: replay } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Queued replay work.', submission_id: 'sub-06-replay-del' }),
  });
  assert.equal(replayResp.status, 200);
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.job_id, first.job_id);
  assert.equal(replay.workflow_id, a.id);
  // Naming the deleted original still matches the frozen identity.
  const { response: replayOrigResp, body: replayOrig } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Queued replay work.', submission_id: 'sub-06-replay-del', workflow: a.id }),
  });
  assert.equal(replayOrigResp.status, 200);
  assert.equal(replayOrig.job_id, first.job_id);
  // Selecting the other live workflow fails as a different workflow.
  const { response: replayDiffResp, body: replayDiff } = await fx.request('/v1/gui/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Queued replay work.', submission_id: 'sub-06-replay-del', workflow: b.id }),
  });
  assert.equal(replayDiffResp.status, 409);
  assert.match(replayDiff.error, /different workflow/i);

  const { body: queued } = await fx.request(`/v1/jobs/${first.job_id}`);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.workflow_id, a.id);
  assert.equal(queued.workflow_name, 'Alpha');
});

test('slice 06: renaming a workflow preserves directly edited manifests', async (t) => {
  const fx = await fixture(t);
  const a = await createWorkflow(fx.request, { name: 'Alpha', workerName: 'Worker-A', instructions: 'ORIG-INST' });
  const manifestPath = path.join(fx.root, 'state', 'workers', a.id, 'w1', 'manifest.json');
  const edited = { ...JSON.parse(await readFile(manifestPath, 'utf8')), name: 'Direct-Name', instructions: 'DIRECT-EDIT' };
  await writeFile(manifestPath, JSON.stringify(edited, null, 2), 'utf8');

  // Name-only update carries no node payload and must not touch manifests.
  const { response: renameResp, body: renamed } = await fx.request(`/v1/workflows/${a.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: { id: a.id, name: 'Alpha-Renamed' } }),
  });
  assert.equal(renameResp.status, 200);
  assert.equal(renamed.workflow.name, 'Alpha-Renamed');
  assert.equal(renamed.workflow.nodes[0].name, 'Direct-Name');
  assert.equal(renamed.workflow.nodes[0].instructions, 'DIRECT-EDIT');
  const onDisk = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(onDisk.name, 'Direct-Name');
  assert.equal(onDisk.instructions, 'DIRECT-EDIT');

  // A full canvas save still writes through to manifests.
  const { response: saveResp } = await fx.request(`/v1/workflows/${a.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: { id: a.id, name: 'Alpha-Renamed', nodes: [{ id: 'w1', name: 'Canvas-Name', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'CANVAS-INST' }], edges: [] } }),
  });
  assert.equal(saveResp.status, 200);
  const afterSave = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(afterSave.instructions, 'CANVAS-INST');
});

test('slice 06: failed manifest move aborts migration without persisting', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-slice6-movefail-'));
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
  db.prepare('INSERT INTO settings VALUES(?, ?)').run('workflow', JSON.stringify({
    id: 'workflow-blocked', name: 'Blocked', version: 1, active: true,
    nodes: [{ id: 'w1', name: 'W', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do.' }],
    edges: [],
  }));
  db.close();
  await mkdir(path.join(root, 'state', 'workers', 'w1'), { recursive: true });
  await writeFile(path.join(root, 'state', 'workers', 'w1', 'manifest.json'), JSON.stringify({ id: 'w1', name: 'W', instructions: 'Do.' }));
  // A regular file where the scoped directory must be created forces the move to fail.
  await writeFile(path.join(root, 'state', 'workers', 'workflow-blocked'), 'blocker');

  const port = await availablePort();
  const proc = spawn(process.execPath, [path.join(repoRoot, 'src/service.js'), '--dev'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      QUEEN_PORT: String(port),
      QUEEN_DATA_DIR: path.join(root, 'state'),
      QUEEN_PROJECT_ROOT: path.join(root, 'ordinary-folder'),
      QUEEN_AGY_PATH: path.join(root, 'fake-agy.mjs'),
      QUEEN_CODEX_PATH: path.join(root, 'fake-codex.mjs'),
      QUEEN_OPENCODE_PATH: path.join(root, 'fake-opencode.mjs'),
      QUEEN_CLAUDE_PATH: path.join(root, 'fake-claude.mjs'),
      CAPTURE_DIR: path.join(root, 'capture'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); });
  let output = '';
  proc.stdout.setEncoding('utf8').on('data', (d) => { output += d; });
  proc.stderr.setEncoding('utf8').on('data', (d) => { output += d; });
  const [code] = await Promise.race([once(proc, 'exit'), new Promise((resolve) => setTimeout(() => resolve(['timeout']), 15_000))]);
  assert.notEqual(code, 'timeout', 'service should exit instead of starting with lost manifests');
  assert.notEqual(code, 0, `service should fail startup, got: ${output.slice(-500)}`);
  assert.doesNotMatch(output, /Queen service listening/);

  // Nothing was persisted: legacy key intact, collection absent, flat file intact.
  const checkDb = new DatabaseSync(path.join(root, 'state', 'queen.sqlite'));
  assert.ok(checkDb.prepare("SELECT value FROM settings WHERE key = 'workflow'").get(), 'legacy workflow key must survive a failed move');
  assert.equal(checkDb.prepare("SELECT value FROM settings WHERE key = 'workflows'").get(), undefined, 'collection must not persist before moves succeed');
  checkDb.close();
  const flat = JSON.parse(await readFile(path.join(root, 'state', 'workers', 'w1', 'manifest.json'), 'utf8'));
  assert.equal(flat.instructions, 'Do.');
});

test('slice 06: startup repairs leftover flat manifests from an interrupted migration', async (t) => {
  const fx = await fixture(t);
  const a = await createWorkflow(fx.request, { name: 'Alpha', workerName: 'Worker-A', instructions: 'ORIG-INST' });
  await fx.request(`/v1/workflows/${a.id}/default`, { method: 'POST' });
  await fx.stop();
  // Simulate the interruption: scoped copy lost, flat original left behind.
  await rm(path.join(fx.root, 'state', 'workers', a.id, 'w1'), { recursive: true, force: true });
  await mkdir(path.join(fx.root, 'state', 'workers', 'w1'), { recursive: true });
  await writeFile(
    path.join(fx.root, 'state', 'workers', 'w1', 'manifest.json'),
    JSON.stringify({ id: 'w1', name: 'Worker-A', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'LEFTOVER-AUTHORITATIVE', skills: [] })
  );

  const restarted = await startService(t, fx.root);
  const { body: got } = await restarted.request(`/v1/workflows/${a.id}`);
  assert.equal(got.workflow.nodes[0].instructions, 'LEFTOVER-AUTHORITATIVE');
  const moved = JSON.parse(await readFile(path.join(fx.root, 'state', 'workers', a.id, 'w1', 'manifest.json'), 'utf8'));
  assert.equal(moved.instructions, 'LEFTOVER-AUTHORITATIVE');
});

test('slice 06: legacy single-workflow save path edits the default', async (t) => {
  const fx = await fixture(t);
  const a = await createWorkflow(fx.request, { name: 'Alpha', workerName: 'Worker-A' });
  await fx.request(`/v1/workflows/${a.id}/default`, { method: 'POST' });
  const { response, body } = await fx.request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: { id: 'some-other-id', name: 'Alpha-Edited', nodes: [{ id: 'w1', name: 'Worker-AE', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Edited.' }], edges: [] } }),
  });
  assert.equal(response.status, 200);
  assert.equal(body.workflow.id, a.id);
  assert.equal(body.workflow.name, 'Alpha-Edited');
  const { body: context } = await fx.request('/v1/gui/context');
  assert.equal(context.workflow.id, a.id);
  assert.equal(context.workflow.nodes[0].name, 'Worker-AE');
});

function repairWorkflow(overrides = {}) {
  const ids = ['prefix', 'coder', 'reviewer', 'suffix'];
  return { name: 'Repair chain', nodes: ids.map(id => ({ id, name: id, type: 'agy', model: 'gemini-3.8-flash-low', instructions: `Do ${id} work.`, context_sources: id === 'reviewer' ? ['prefix'] : [] })), edges: [
    { id: 'p-c', source: 'prefix', target: 'coder' },
    { id: 'c-r', source: 'coder', target: 'reviewer' },
    { id: 'r-s', source: 'reviewer', target: 'suffix' },
    { id: 'repair', source: 'reviewer', target: 'coder', kind: 'loop', criteria: 'Repair the defect and verify it.', max_passes: 3, acceptance_checks: [], ...overrides },
  ] };
}
async function submitRepair(fx, workflow = repairWorkflow(), suffix = '') {
  const saved = await fx.request('/v1/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow }) });
  assert.equal(saved.response.status, 201, JSON.stringify(saved.body));
  const accepted = await fx.request('/v1/gui/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({work_order:'Repair and verify the exact requested defect.',submission_id:'repair-'+suffix,workflow:saved.body.workflow.id}) });
  assert.equal(accepted.response.status,202,JSON.stringify(accepted.body));
  return { saved: saved.body.workflow, accepted: accepted.body };
}
async function activeExecution(fx, jobId, nodeId) {
  for(let i=0;i<200;i++) {
    const {body}=await fx.request(`/v1/jobs/${jobId}`);
    const run=body.executions.find(e=>e.node_id === nodeId && e.status === 'running');
    if(run && run.paths) return {job:body,run};
    if(['failed','succeeded','canceled','interrupted'].includes(body.status)) throw new Error(`Job ended before ${nodeId}: ${body.error}`);
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  throw new Error('Timed out finding active execution.');
}

test('repair loop derives forward order, freezes config, resumes own sessions and retains execution context/history', async t => {
  const fx=await fixture(t,{loopMode:{repeatUntil:2},agyUsage:true});
  const workflow=repairWorkflow();workflow.nodes.reverse();
  const {saved,accepted}=await submitRepair(fx,workflow,'resume');
  const changed=await fx.request(`/v1/workflows/${saved.id}`,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({workflow:{name:'Edited later'},expected_version:saved.version})});
  assert.equal(changed.response.status,200);
  const job=await waitJob(fx.request,accepted.job_id);
  assert.equal(job.status,'succeeded',job.error);assert.equal(job.loop.status,'accepted');assert.equal(job.loop.rounds.length,2);
  assert.deepEqual(job.executions.map(e=>e.node_id),['prefix','coder','reviewer','coder','reviewer','suffix']);
  assert.equal(new Set(job.executions.map(e=>e.execution_id)).size,6);
  const [coder1,coder2]=job.executions.filter(e=>e.node_id === 'coder');
  assert.equal(coder2.resumed_from_session_id,coder1.session_id);assert.equal(coder2.session_id,coder1.session_id);
  const reviewer1=job.executions.find(e=>e.node_id === 'reviewer');
  assert.deepEqual(coder2.inputs.map(r=>r.node_id),['reviewer','prefix']);
  const captured=(await readFile(path.join(fx.root,'capture','executions.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(captured[1].args.includes('--new-project'),false);
  assert.equal(captured[3].args[captured[3].args.indexOf('--conversation')+1],coder1.session_id);assert.equal(captured[3].args.includes('--new-project'),false);
  assert.equal(coder2.inputs[0].execution_id,reviewer1.execution_id);assert.equal(coder2.inputs[0].purpose,'repair feedback');
  const detail=(await fx.request(`/v1/jobs/${job.job_id}/executions/${coder2.execution_id}`)).body;
  assert.ok(detail.prompt.includes('Repair the exact defect from pass 1'));assert.ok(detail.prompt.includes('Continue your existing session'));
  assert.equal(await readFile(detail.paths.result,'utf8'),'coder result pass 2');
  assert.equal(await readFile(detail.paths.work_order,'utf8'),job.work_order);
  const reviewer2=job.executions.filter(e=>e.node_id === 'reviewer').at(-1);
  assert.deepEqual(reviewer2.inputs.map(r=>r.node_id),['coder','prefix']);
  const history=(await fx.request(`/v1/workflows/${saved.id}/nodes/coder/transcripts`)).body;
  assert.deepEqual(history.runs.map(r=>r.execution_id),[coder1.execution_id,coder2.execution_id]);
  const transcript=(await fx.request(`/v1/jobs/${job.job_id}/nodes/coder/transcript?execution_id=${coder1.execution_id}`)).body;
  assert.ok(transcript.events.length);assert.ok(transcript.events.every(e=>e.execution_id === coder1.execution_id));
  assert.equal(job.usage.input_tokens,6*148);assert.equal(job.usage.output_tokens,6*45);
  assert.equal(job.node_runs.find(n=>n.id === 'coder').usage.input_tokens,2*148);
  assert.equal(job.workflow_version,saved.version);assert.equal(job.workflow_name,'Repair chain');
});

test('repair loop rejects invalid topology, upstream selection and stale version before config writes',async t=>{
  const fx=await fixture(t);
  for(const mutation of [w=>w.edges.push({...w.edges.at(-1),id:'second'}),w=>w.edges.at(-1).target='suffix',w=>w.edges.at(-1).source='coder',w=>w.nodes[1].context_sources=['suffix'],w=>w.nodes[0].handoff_enabled=false,w=>w.edges.at(-1).max_passes=0]) {
    const workflow=repairWorkflow();mutation(workflow);
    const {response}=await fx.request('/v1/workflows',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({workflow})});assert.equal(response.status,400);
  }
  const {saved,accepted}=await submitRepair(fx,repairWorkflow(),'version');
  const write={method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({workflow:{name:'New name'},expected_version:saved.version})};
  const outcomes=await Promise.all([fx.request(`/v1/workflows/${saved.id}`,write),fx.request(`/v1/workflows/${saved.id}`,write)]);
  assert.deepEqual(outcomes.map(r=>r.response.status).sort(),[200,409]);
  const missing=await fx.request(`/v1/workflows/${saved.id}`,{...write,body:JSON.stringify({workflow:{name:'No version'}})});assert.equal(missing.response.status,409);
  await waitJob(fx.request,accepted.job_id);
});

for(const [label,mode,error] of [
 ['missing native session',{missingSession:true},'session'],
 ['missing evaluator decision',{missingDecision:true},'explicitly'],
 ['conflicting decisions',{conflicting:true},'conflicting'],
 ['session mismatch on repair',{mismatch:true,repeatUntil:2},'session'],
 ['process failure after CLI completion',{cli:true,afterControlFail:true},'code 19'],
 ['blocked after CLI completion',{cli:true,afterControlBlocked:true},'could not complete'],
]) test(`repair loop stops on ${label} without running suffix`,async t=>{
 const fx=await fixture(t,{loopMode:mode});const {accepted}=await submitRepair(fx,repairWorkflow(),label.replaceAll(' ','-'));
 const job=await waitJob(fx.request,accepted.job_id);assert.equal(job.status,'failed');assert.match(job.error,new RegExp(error,'i'));assert.equal(job.executions.some(e=>e.node_id === 'suffix'),false);
});

test('repair loop exhaustion reports latest findings and CLI repeat/complete completes two passes',async t=>{
 const fx=await fixture(t,{loopMode:{alwaysRepeat:true}});const {accepted}=await submitRepair(fx,repairWorkflow({max_passes:2}),'limit');
 const job=await waitJob(fx.request,accepted.job_id);assert.equal(job.status,'failed');assert.equal(job.loop.rounds.length,2);assert.match(job.error,/exhausted 2 total passes/);assert.match(job.loop.latest_findings,/pass 2/);
 const cliFx=await fixture(t,{loopMode:{cli:true,repeatUntil:2}});const receipt=await submitRepair(cliFx,repairWorkflow(),'cli');
 const cliJob=await waitJob(cliFx.request,receipt.accepted.job_id);assert.equal(cliJob.status,'succeeded',cliJob.error);assert.equal(cliJob.loop.rounds.length,2);
});

test('repair loop machine checks route failed evidence into repair and unknown stops',async t=>{
 const fx=await fixture(t,{loopMode:{machineFile:true}});
 const {accepted}=await submitRepair(fx,repairWorkflow({acceptance_checks:[{id:'file',type:'expected_files',config:{paths:['repaired.txt']}}]}),'checks');
 const job=await waitJob(fx.request,accepted.job_id);assert.equal(job.status,'succeeded',job.error);assert.equal(job.loop.rounds[0].check_status,'failed');assert.equal(job.loop.rounds[1].check_status,'passed');
 const repair=job.executions.filter(e=>e.node_id === 'coder').at(-1);const detail=(await fx.request(`/v1/jobs/${job.job_id}/executions/${repair.execution_id}`)).body;assert.match(detail.prompt,/Missing expected files/);
 const unknownFx=await fixture(t,{loopMode:{}});const unknown=await submitRepair(unknownFx,repairWorkflow({acceptance_checks:[{id:'git',type:'git_diff_clean',config:{}}]}),'unknown');
 const failed=await waitJob(unknownFx.request,unknown.accepted.job_id);assert.equal(failed.status,'failed');assert.match(failed.error,/unknown/);assert.equal(failed.loop.rounds.length,1);
});

test('CLI-only reports survive ordinary prose through repair, resumed sessions and suffix completion', async t => {
 const fx=await fixture(t,{loopMode:{cli:true,repeatUntil:2},agyProse:true});
 const {accepted}=await submitRepair(fx,repairWorkflow(),'cli-prose');
 const job=await waitJob(fx.request,accepted.job_id);
 assert.equal(job.status,'succeeded',job.error);
 assert.deepEqual(job.executions.map(e=>e.node_id),['prefix','coder','reviewer','coder','reviewer','suffix']);
 assert.equal(job.loop.rounds.length,2);
 assert.equal(job.executions.filter(e=>e.node_id === 'coder')[1].session_id,job.executions.find(e=>e.node_id === 'coder').session_id);
 assert.equal(job.executions.filter(e=>e.node_id === 'reviewer')[1].session_id,job.executions.find(e=>e.node_id === 'reviewer').session_id);
 const repaired=job.executions.filter(e=>e.node_id === 'coder').at(-1);
 const prompt=(await fx.request(`/v1/jobs/${job.job_id}/executions/${repaired.execution_id}`)).body.prompt;
 assert.match(prompt,/Repair the exact defect from pass 1/);
 const suffix=job.executions.at(-1);
 const suffixResult=job.node_runs.at(-1).result;
 assert.match(suffixResult,/suffix CLI report pass 1/);
 assert.equal(await readFile(suffix.paths.result,'utf8'),suffixResult);
 assert.equal(await readFile(path.join(suffix.paths.output,'report.md'),'utf8'),suffixResult);
 assert.equal(await readFile(suffix.paths.work_order,'utf8'),job.work_order);
 const suffixPrompt=(await fx.request(`/v1/jobs/${job.job_id}/executions/${suffix.execution_id}`)).body.prompt;
 assert.match(suffixPrompt,/Verified criteria pass 2/);
 assert.match(suffixPrompt,/queenctl complete/);
 const captured=(await readFile(path.join(fx.root,'capture','executions.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
 assert.ok(captured.every(e=>!e.args.includes('--json-schema')));
});

test('general completion controls stage, replay, reject stale scope and preserve blocked outcomes', async t => {
 const fx=await fixture(t,{loopMode:{},agyDelayMs:300});
 const {accepted}=await submitRepair(fx,repairWorkflow(),'complete-control');
 const {run}=await activeExecution(fx,accepted.job_id,'coder');
 const route=`/v1/jobs/${accepted.job_id}/nodes/coder/complete`;
 const payload={execution_id:run.execution_id,submission_id:'blocked-once',status:'blocked',result:'Cannot verify the requested behavior.'};
 const post=body=>({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 assert.equal((await fx.request(route,post({...payload,status:'invalid'}))).response.status,400);
 assert.equal((await fx.request(route.replace('/coder/','/reviewer/'),post(payload))).response.status,409);
 assert.equal((await fx.request(route,post({...payload,submission_id:'initial-completed',status:'completed',result:'Initial staged report.'}))).response.status,200);
 const completed=await fx.request(route,post(payload));assert.equal(completed.response.status,200);
 const staged=(await fx.request(`/v1/jobs/${accepted.job_id}`)).body;
 assert.equal(staged.status,'running');
 assert.equal((await fx.request(route,post({...payload,result:'Different.'}))).response.status,409);
 const job=await waitJob(fx.request,accepted.job_id);
 assert.equal(job.status,'failed');assert.match(job.error,/could not complete/);
 assert.equal(job.executions.some(e=>e.node_id === 'reviewer'),false);
 assert.equal(job.node_runs.find(n=>n.id === 'coder').result,payload.result);
 const replay=await fx.request(route,post(payload));assert.equal(replay.response.status,200);assert.equal(replay.body.idempotent_replay,true);
 assert.equal((await fx.request(route,post({...payload,submission_id:'stale'}))).response.status,409);
});

test('execution-scoped controls replay receipts, reject stale/conflicting controls, cancellation wins',async t=>{
 const fx=await fixture(t,{loopMode:{missingDecision:true},agyDelayMs:300});const {accepted}=await submitRepair(fx,repairWorkflow(),'controls');
 const {run}=await activeExecution(fx,accepted.job_id,'reviewer');
 const route=`/v1/jobs/${accepted.job_id}/nodes/reviewer/loop-complete`,payload={execution_id:run.execution_id,submission_id:'complete-once',evidence:'Exact criteria verified.'};
 const post=body=>({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 const bypass=await fx.request(route.replace('loop-complete','complete'),post({execution_id:run.execution_id,submission_id:'bypass',status:'completed',result:'Just done.'}));assert.equal(bypass.response.status,409);
 const completed=await fx.request(route,post(payload));assert.equal(completed.response.status,200);
 const conflicting=await fx.request(route,post({...payload,evidence:'Different evidence'}));assert.equal(conflicting.response.status,409);
 const repeat=await fx.request(route.replace('loop-complete','handoff'),post({...payload,submission_id:'repeat-too',handoff:'Repair again'}));assert.equal(repeat.response.status,409);
 const canceled=await fx.request(`/v1/jobs/${accepted.job_id}/cancel`,post({reason:'Cancel before evaluator exit'}));assert.equal(canceled.body.job.status,'canceled');
 const replay=await fx.request(route,post(payload));assert.equal(replay.response.status,200);assert.equal(replay.body.idempotent_replay,true);
 const stale=await fx.request(route,post({...payload,submission_id:'new-stale'}));assert.equal(stale.response.status,409);
 const job=(await fx.request(`/v1/jobs/${accepted.job_id}`)).body;assert.equal(job.status,'canceled');assert.equal(job.loop.status,'failed');assert.equal(job.executions.some(e=>e.node_id === 'suffix'),false);
});

test('loop snapshot queued restart preserves execution plan; running restart interrupts without replay',async t=>{
 const fx=await fixture(t,{loopMode:{repeatUntil:2},maxActiveJobs:0});const {saved,accepted}=await submitRepair(fx,repairWorkflow(),'queued-restart');
 await fx.stop();
 const resumed=await startService(t,fx.root,{AGY_LOOP_MODE:JSON.stringify({repeatUntil:2}),QUEEN_MAX_ACTIVE_JOBS:'1'});
 const finished=await waitJob(resumed.request,accepted.job_id);assert.equal(finished.status,'succeeded',finished.error);assert.equal(finished.workflow_version,saved.version);assert.equal(finished.executions.length,6);
 const running=await fixture(t,{loopMode:{repeatUntil:2},agyDelayMs:1500});const another=await submitRepair(running,repairWorkflow(),'running-restart');
 await activeExecution(running,another.accepted.job_id,'coder');await running.stop();
 const restarted=await startService(t,running.root,{AGY_LOOP_MODE:JSON.stringify({repeatUntil:2})});
 const interrupted=(await restarted.request(`/v1/jobs/${another.accepted.job_id}`)).body;assert.equal(interrupted.status,'interrupted');assert.equal(interrupted.executions.length,2);assert.equal(interrupted.loop.status,'failed');
 await new Promise(resolve=>setTimeout(resolve,100));
 assert.equal((await restarted.request(`/v1/jobs/${another.accepted.job_id}`)).body.executions.length,2);
});

test('required final acceptance gate prevents after-run scheduling after loop acceptance',async t=>{
 const fx=await fixture(t,{loopMode:{}});const workflow=repairWorkflow();workflow.after_run=[{id:'after',name:'After',type:'agy',model:'gemini-3.8-flash-low',instructions:'Do independent after work.',interval:1}];
 const saved=await fx.request('/v1/workflows',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({workflow})});assert.equal(saved.response.status,201);
 const accepted=await fx.request('/v1/gui/jobs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({work_order:'Repair requested defect.',submission_id:'final-loop-gate',workflow:saved.body.workflow.id,acceptance_checks:[{id:'missing',type:'expected_files',config:{paths:['missing-final.txt']}}]})});
 const job=await waitJob(fx.request,accepted.body.job_id);assert.equal(job.status,'failed');assert.equal(job.loop.status,'accepted');assert.equal(job.acceptance_status,'failed');assert.equal(job.after_run_runs,null);
 const db=new DatabaseSync(path.join(fx.root,'state','queen.sqlite'));try{assert.equal(db.prepare('SELECT COUNT(*) count FROM after_run_counters WHERE workflow_id=?').get(saved.body.workflow.id).count,0);}finally{db.close();}
});

test('loop preview derives actual forward order and supplies evaluator contract without saving draft criteria',async t=>{
 const fx=await fixture(t);const workflow=repairWorkflow();workflow.nodes.reverse();workflow.edges.at(-1).criteria='';
 const preview=await fx.request('/v1/workflows/preview',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({workflow,node_id:'reviewer'})});assert.equal(preview.response.status,200,JSON.stringify(preview.body));assert.match(preview.body.prompt,/Position: 3 of 4/);assert.match(preview.body.prompt,/queenctl loop complete/);assert.match(preview.body.prompt,/coder handoff path/);
 const prefix=await fx.request('/v1/workflows/preview',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({workflow,node_id:'prefix'})});assert.equal(prefix.body.prompt.includes('## Repair loop'),false);
 const context=(await fx.request('/v1/gui/context')).body;assert.equal(context.workflows.length,1);assert.equal(context.workflow.nodes.length,0);
});

test('cancel during asynchronous OpenCode resume preparation kills any late-spawned worker',async t=>{
 const fx=await fixture(t,{loopMode:{repeatUntil:2},opencodePreexportDelay:true});
 const workflow=repairWorkflow();Object.assign(workflow.nodes.find(n=>n.id === 'coder'),{type:'opencode',model:'openai/gpt-6-luna'});
 const {accepted}=await submitRepair(fx,workflow,'late-spawn');
 let prepared=false;
 for(let i=0;i<300;i++) {try {await readFile(path.join(fx.root,'capture','preexport-started'));prepared=true;break;}catch{}await new Promise(resolve=>setTimeout(resolve,20));}
 assert.equal(prepared,true,'resume export preparation must start');
 const canceled=await fx.request(`/v1/jobs/${accepted.job_id}/cancel`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({reason:'Stop during native resume preparation'})});assert.equal(canceled.body.job.status,'canceled');
 await new Promise(resolve=>setTimeout(resolve,1000));
 const job=(await fx.request(`/v1/jobs/${accepted.job_id}`)).body;assert.equal(job.status,'canceled');assert.equal(job.executions.some(e=>e.node_id === 'suffix'),false);
 const captured=(await readFile(path.join(fx.root,'capture','executions.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);assert.equal(captured.filter(e=>e.cli === 'opencode').length,1,'late worker must not reach its execution body');
});
