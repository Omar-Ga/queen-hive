import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const repo = fileURLToPath(new URL('..', import.meta.url));
const post = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const worker = (id, type = 'codex') => ({ id, name: id, type, model: type === 'opencode' ? 'openai/test-model' : 'test-model', instructions: 'USER PURPOSE', skills: [] });
const workflow = (type = 'codex') => ({ name: 'Gated', nodes: [worker('first'), worker('second')], edges: [{ source: 'first', target: 'second' }], before_run: worker('gate', type), after_run: [] });

// Fake native protocols, real queenctl deliveries, real service and SQLite.
const fake = String.raw`#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.0.19'); process.exit(0); }
if (args[0] === 'session') { console.log('{}'); process.exit(0); }
if (args[0] === 'models' || args[0] === 'debug' || args[0] === 'api' || args[0] === 'auth') { console.log('{}'); process.exit(0); }
let input = ''; for await (const chunk of process.stdin) input += chunk;
let prompt = input; try { prompt = JSON.parse(input).message.content; } catch {}
const gate = process.env.QUEEN_NODE_ID === 'gate';
const mode = process.env.BEFORE_MODE;
const type = process.argv[1].match(/fake-(\w+)/)[1];
const session = args.includes('resume') ? args[args.length - 2] : 'session-' + process.env.QUEEN_EXECUTION_ID;
if (type === 'codex') console.log(JSON.stringify({ type: 'thread.started', thread_id: session }));
appendFileSync(process.env.CAPTURE + '/calls.jsonl', JSON.stringify({ node: process.env.QUEEN_NODE_ID, prompt, args, execution: process.env.QUEEN_EXECUTION_ID, token: process.env.QUEEN_TOKEN }) + '\n');
const ctl = commands => {
 const r = spawnSync(process.execPath, [process.env.QUEENCTL_PATH, ...commands], { env: process.env, encoding: 'utf8' });
 if (r.status !== 0) { console.error(r.stderr); process.exit(21); }
};
if (gate && mode === 'hang') await new Promise(r => setTimeout(r, 60000));
if (gate && !['missing','json','prose','hang'].includes(mode)) {
 const decision = mode.startsWith('stop') ? 'stop' : 'continue';
 const report = process.env.REPORT || 'USER REPORT';
 if (mode.endsWith('file')) {
   const file = process.env.QUEEN_OUTPUT_DIR + '/custom.md'; writeFileSync(file, report);
   ctl(['before-run', decision, '-f', file]);
 } else ctl(['before-run', decision, report]);
}
if (gate && mode === 'hold') await new Promise(r => setTimeout(r, 60000));
if (gate && mode === 'fail') process.exit(19);
if (gate && mode === 'timeout') await new Promise(r => setTimeout(r, 60000));
if (gate && mode === 'session') console.log(JSON.stringify({ type: 'thread.started', thread_id: 'different-session' }));
if (!gate && process.env.QUEEN_NODE_ID !== 'after') {
 if (mode === 'chain-hold') await new Promise(r => setTimeout(r, 60000));
 const secondCalls = (await import('node:fs')).readFileSync(process.env.CAPTURE + '/calls.jsonl', 'utf8').split('\n').filter(line => line.includes('"node":"second"')).length;
 if (process.env.CHAIN_LOOP === '2' && process.env.QUEEN_NODE_ID === 'second' && secondCalls === 1) ctl(['handoff','FIX IT']);
 else if (process.env.CHAIN_LOOP && process.env.QUEEN_NODE_ID === 'second') ctl(['loop','complete','CHAIN REPORT']);
 else ctl([process.env.QUEEN_NODE_ID === 'first' ? 'handoff' : 'complete', 'CHAIN REPORT']);
}
const candidate = gate ? (mode === 'json' ? { status: 'completed', result: 'CONTINUE', decision: 'continue', handoff: 'JSON ONLY' } : { status: 'blocked', result: 'Assistant text cannot override a decision.' }) : { status: 'completed', result: 'CHAIN REPORT', handoff: 'CHAIN REPORT' };
const finalText = mode === 'prose' && gate ? 'CONTINUE. This is ordinary assistant text.' : JSON.stringify(candidate);
if (type === 'codex') {
 console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: finalText } }));
 console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
} else if (type === 'agy') {
 console.log(JSON.stringify({ event: 'result', result: { result: { status: 'SUCCESS', denied_actions: [], structured_output: candidate } } }));
} else if (type === 'claude') {
 console.log(JSON.stringify({ type: 'result', session_id: session, is_error: false, result: JSON.stringify(candidate) }));
} else {
 console.log(JSON.stringify({ type: 'text', sessionID: session, part: { type: 'text', text: JSON.stringify(candidate), time: { end: Date.now() } } }));
}
`;

async function fixture(t, mode = 'continue', env = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-before-run-'));
  await mkdir(path.join(root, 'target'));
  await mkdir(path.join(root, 'capture'));
  for (const type of ['agy','codex','opencode','claude']) await writeFile(path.join(root, `fake-${type}.mjs`), fake, { mode: 0o755 });
  const net = createServer(); net.listen(0, '127.0.0.1'); await once(net, 'listening');
  const port = net.address().port; await new Promise(resolve => net.close(resolve));
  const serviceEnv = { ...process.env, QUEEN_PORT: String(port), QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: path.join(root, 'target'),
      ...Object.fromEntries(['agy','codex','opencode','claude'].map(type => [`QUEEN_${type.toUpperCase()}_PATH`, path.join(root, `fake-${type}.mjs`)])),
      QUEEN_PRINT_TIMEOUT: '3s', QUEEN_CANCEL_KILL_GRACE_MS: '50', BEFORE_MODE: mode, CAPTURE: path.join(root, 'capture'), QUEENCTL_PATH: path.join(repo, 'src/cli.js'), ...env };
  let logs = '';
  const launch = () => {
    const child = spawn(process.execPath, [path.join(repo, 'src/service.js')], { cwd: repo, env: serviceEnv, stdio: ['ignore','pipe','pipe'] });
    child.stdout.on('data', c => logs += c); child.stderr.on('data', c => logs += c); return child;
  };
  let child = launch();
  const stop = async () => { if (child.exitCode !== null) return; child.kill('SIGTERM'); await once(child, 'exit'); };
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${port}`;
  const ready = async () => { for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url + '/v1/health')).ok) break; } catch {}
    if (child.exitCode !== null) assert.fail(logs);
    await new Promise(r => setTimeout(r, 30));
  }
  };
  await ready();
  const restart = async (changes = {}) => {
    if(child.exitCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    Object.assign(serviceEnv, changes); child = launch(); await ready();
  };
  const cli = (args, cwd = root) => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(repo, 'src/cli.js'), ...args], {cwd, env:{...serviceEnv, QUEEN_URL:url}});
    let stdout='',stderr='';proc.stdout.on('data',c=>stdout+=c);proc.stderr.on('data',c=>stderr+=c);proc.on('error',reject);proc.on('close',code=>resolve({code,stdout,stderr}));
  });
  const token = (await readFile(path.join(root, 'state/service.token'), 'utf8')).trim();
  const request = async (route, options = {}, auth = token) => {
    const response = await fetch(url + route, { ...options, headers: { authorization: `Bearer ${auth}`, ...options.headers } });
    const body = await response.json(); return { response, body };
  };
  const save = async wf => {
    const r = await request('/v1/workflows', post(wf)); assert.equal(r.response.status, 201, JSON.stringify(r.body)); return r.body.workflow;
  };
  const submit = async (wf, extra = {}) => {
    const r = await request('/v1/gui/jobs', post({ work_order: 'ORIGINAL TASK', submission_id: crypto.randomUUID(), workflow_id: wf.id, ...extra }));
    assert.equal(r.response.status, 202, JSON.stringify(r.body)); return r.body.job_id;
  };
  const until = async (id, predicate = j => !['queued','running'].includes(j.status)) => {
    for (let i = 0; i < 300; i++) { const { body } = await request('/v1/jobs/' + id); if (predicate(body)) return body; await new Promise(r => setTimeout(r, 30)); }
    assert.fail('Job did not settle: ' + logs);
  };
  const calls = async () => (await readFile(path.join(root, 'capture/calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  return { root, get child() { return child; }, stop, restart, cli, url, token, request, save, submit, until, calls };
}

for (const type of ['agy','codex','opencode','claude']) for (const mode of ['continue','stop','continue-file','stop-file']) {
  test(`before-run ${type}: ${mode} is CLI-authoritative`, async t => {
    const fx = await fixture(t, mode);
    const wf = await fx.save(workflow(type)); const id = await fx.submit(wf); const job = await fx.until(id);
    const stopped = mode.startsWith('stop');
    assert.equal(job.status, stopped ? 'stopped' : 'succeeded', JSON.stringify(job));
    assert.equal(job.before_run.status, 'succeeded');
    assert.equal(job.before_run.decision, stopped ? 'stop' : 'continue');
    assert.equal(job.before_run.result, 'USER REPORT');
    assert.equal(job.error, null);
    const calls = await fx.calls(); assert.deepEqual(calls.map(c => c.node), stopped ? ['gate'] : ['gate','first','second']);
    if (stopped) { assert.equal(job.result, 'USER REPORT'); assert.ok(job.node_runs.every(n => n.status === 'skipped')); }
    else {
      assert.match(calls[1].prompt, /ORIGINAL TASK/); assert.match(calls[1].prompt, /USER REPORT/);
      assert.doesNotMatch(calls[2].prompt, /USER REPORT/);
      assert.equal(job.executions[1].inputs[0].execution_id, job.before_run.execution_id);
    }
    assert.equal(await readFile(job.before_run.paths.result, 'utf8'), 'USER REPORT');
    const frozen = JSON.parse(await readFile(path.join(job.job_dir, 'snapshot/workflow.json'), 'utf8'));
    assert.equal(frozen.before_run.instructions, 'USER PURPOSE'); assert.equal(frozen.nodes.length, 2);
    const transcript = await fx.request(`/v1/jobs/${id}/nodes/gate/transcript`); assert.equal(transcript.response.status, 200);
    const history = await fx.request(`/v1/workflows/${wf.id}/nodes/gate/transcripts`); assert.equal(history.body.runs.length, 1);
  });
}

for (const mode of ['missing','json','prose','fail','timeout','session']) test(`before-run ${mode} cannot start the workflow`, async t => {
  const fx = await fixture(t, mode); const id = await fx.submit(await fx.save(workflow())); const job = await fx.until(id);
  assert.equal(job.status, 'failed', JSON.stringify(job)); assert.equal(job.before_run.status, 'failed'); assert.equal(job.before_run.decision, null);
  assert.ok(job.node_runs.every(n => n.status === 'skipped'));
  assert.deepEqual((await fx.calls()).map(c => c.node), ['gate']);
  if (['missing','json','prose'].includes(mode)) assert.equal(job.before_run.error_category, 'before_run_decision_missing');
});

test('before-run controls validate scope, placement, conflicts, replay and cancellation', async t => {
  const fx = await fixture(t, 'hold'); const wf = await fx.save(workflow()); const id = await fx.submit(wf);
  const running = await fx.until(id, j => j.before_run?.staged_decision === 'continue');
  const execution_id = running.before_run.execution_id;
  const route = `/v1/jobs/${id}/nodes/gate/before-run-decision`;
  const payload = { execution_id, submission_id: 'test-replay', decision: 'continue', report: 'USER REPORT' };
  assert.equal((await fx.request(route, post(payload))).response.status, 200);
  assert.equal((await fx.request(route, post(payload))).body.idempotent_replay, true);
  assert.equal((await fx.request(route, post({ ...payload, report: 'DIFFERENT' }))).response.status, 409);
  assert.equal((await fx.request(route, post({ ...payload, submission_id: 'opposite', decision: 'stop' }))).response.status, 409);
  assert.equal((await fx.request(route, post({ ...payload, submission_id: 'stale', execution_id: 'stale' }))).response.status, 409);
  assert.equal((await fx.request(route, post({ ...payload, submission_id: 'invalid', decision: 'yes' }))).response.status, 400);
  assert.equal((await fx.request(`/v1/jobs/${id}/nodes/gate/complete`, post({ execution_id, submission_id: 'ordinary', status: 'completed', result: 'No' }))).response.status, 409);
  const gateToken = (await fx.calls())[0].token;
  assert.equal((await fx.request(`/v1/jobs/other/nodes/gate/before-run-decision`, post(payload), gateToken)).response.status, 403);
  assert.equal((await fx.request(`/v1/workflows/${wf.id}`, { ...post({ workflow: wf }), method: 'PUT' }, gateToken)).response.status, 403);
  await fx.request(`/v1/jobs/${id}/cancel`, post({ reason: 'Test cancellation' }));
  const done = await fx.until(id); assert.equal(done.status, 'canceled'); assert.equal(done.before_run.staged_report, 'USER REPORT'); assert.deepEqual((await fx.calls()).map(c => c.node), ['gate']);
  assert.equal((await fx.request(route, post({ ...payload, submission_id: 'late' }))).response.status, 409);
});

test('before-run STOP skips configured checks, loop, and after-run counters', async t => {
  const fx = await fixture(t, 'stop'); const wf = workflow();
  wf.edges.push({ kind: 'loop', source: 'second', target: 'first', criteria: 'User criteria', max_passes: 2 });
  wf.after_run = [{ ...worker('after'), interval: 1 }];
  const saved = await fx.save(wf);
  const r = await fx.request('/v1/gui/jobs', post({ work_order: 'ORIGINAL TASK', submission_id: crypto.randomUUID(), workflow_id: saved.id,
    acceptance_checks: [{ id: 'check', type: 'verification_command', config: { argv: ['touch', 'must-not-exist'] } }] }));
  assert.equal(r.response.status, 202, JSON.stringify(r.body)); const job = await fx.until(r.body.job_id);
  assert.equal(job.status, 'stopped'); assert.equal(job.acceptance_status, 'unknown'); assert.equal(job.acceptance_results[0].actual.skipped, true);
  assert.equal(job.loop.status, 'skipped'); assert.equal(job.after_run_runs, null);
  assert.deepEqual(await readdir(path.join(fx.root, 'target')), ['.queen']); // only the job's scratch workspace
  const db = new DatabaseSync(path.join(fx.root, 'state/queen.sqlite')); t.after(() => db.close());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM after_run_counters').get().n, 0);
});

test('before-run config validates, preserves omitted config, removes explicitly, and snapshots queued work', async t => {
  const fx = await fixture(t, 'stop', { QUEEN_MAX_ACTIVE_JOBS: '0' }); const wf = await fx.save(workflow());
  for (const before of [[], { ...wf.before_run, id: 'first' }, { ...wf.before_run, instructions: '' }, { ...wf.before_run, interval: 1 }]) {
    const r = await fx.request(`/v1/workflows/${wf.id}`, { ...post({ workflow: { before_run: before }, expected_version: wf.version }), method: 'PUT' });
    assert.equal(r.response.status, 400, JSON.stringify(r.body));
  }
  const id = await fx.submit(wf);
  const renamed = await fx.request(`/v1/workflows/${wf.id}`, { ...post({ workflow: { name: 'Renamed' }, expected_version: wf.version }), method: 'PUT' });
  assert.equal(renamed.body.workflow.before_run.instructions, 'USER PURPOSE');
  const removed = await fx.request(`/v1/workflows/${wf.id}`, { ...post({ workflow: { before_run: null }, expected_version: renamed.body.workflow.version }), method: 'PUT' });
  assert.equal(removed.body.workflow.before_run, null);
  const job = (await fx.request(`/v1/jobs/${id}`)).body;
  const frozen = JSON.parse(await readFile(path.join(job.job_dir, 'snapshot/workflow.json'), 'utf8'));
  assert.equal(frozen.name, 'Gated'); assert.equal(frozen.before_run.instructions, 'USER PURPOSE');
});

test('before-run CLI config can add without a template, set, preview, preserve on chain edits and remove', async t => {
  const fx = await fixture(t); const wf = workflow(); delete wf.before_run;
  const saved = await fx.save(wf); const instructions = path.join(fx.root, 'instructions.md');
  await writeFile(instructions, 'CUSTOM GATE INSTRUCTIONS');
  const added = await fx.cli(['workflow','add',saved.id,'--before-run','--id','gate','--model','codex:test-model@medium','--instructions-file',instructions]);
  assert.equal(added.code, 0, added.stderr); assert.equal(JSON.parse(added.stdout).before_run.id, 'gate');
  const duplicate = await fx.cli(['workflow','add',saved.id,'--before-run','--instructions-file',instructions]);
  assert.equal(duplicate.code, 1); assert.match(duplicate.stderr, /already has a before-run/);
  for (const args of [['workflow','set',saved.id,'gate','name=Custom gate'], ['workflow','set',saved.id,'first','name=Renamed first']]) {
    const r = await fx.cli(args); assert.equal(r.code, 0, r.stderr);
  }
  const preview = await fx.cli(['workflow','preview',saved.id,'gate']);
  assert.equal(preview.code, 0, preview.stderr); assert.match(preview.stdout, /CUSTOM GATE INSTRUCTIONS/);
  assert.match(preview.stdout, /queenctl before-run continue/);
  const shown = JSON.parse((await fx.cli(['workflow','show',saved.id])).stdout).workflow;
  assert.equal(shown.before_run.name, 'Custom gate'); assert.equal(shown.before_run.effort, 'medium');
  assert.equal((await fx.cli(['workflow','move',saved.id,'gate','--first'])).code, 1);
  assert.equal((await fx.cli(['workflow','set',saved.id,'gate','handoff=off'])).code, 1);
  const removed = await fx.cli(['workflow','remove',saved.id,'gate']); assert.equal(removed.code, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).before_run, null);
});

test('before-run draft models and stale workflow updates are handled like other agents', async t => {
  const fx = await fixture(t); const wf = workflow(); wf.before_run.model = '';
  const saved = await fx.save(wf); assert.ok(saved.missing_models.includes('gate'));
  const submit = await fx.request('/v1/gui/jobs', post({ work_order: 'TASK', submission_id: crypto.randomUUID(), workflow_id: saved.id }));
  assert.equal(submit.response.status, 400); assert.match(submit.body.error, /choose a model/);
  const stale = await fx.request(`/v1/workflows/${saved.id}`, { ...post({ workflow: { before_run: null }, expected_version: saved.version - 1 }), method: 'PUT' });
  assert.equal(stale.response.status, 409);
  const dry = await fx.request('/v1/workflows/validate', post(saved)); assert.equal(dry.body.before_run, 'gate'); assert.equal(dry.body.runnable, false);
});

test('before-run queued snapshot and skills survive edits, removal and restart', async t => {
  const fx = await fixture(t, 'continue', { QUEEN_MAX_ACTIVE_JOBS: '0' });
  const skill = path.join(fx.root, 'source-skill'); await mkdir(skill);
  await writeFile(path.join(skill, 'SKILL.md'), '---\nname: User skill\ndescription: USER SKILL DESCRIPTION\n---\nORIGINAL SKILL BODY');
  const imported = await fx.request('/v1/warehouse/skills/import', post({ path: skill }));
  assert.equal(imported.response.status, 200, JSON.stringify(imported.body));
  const wf = workflow(); wf.before_run.skills = [imported.body.skill.id]; const saved = await fx.save(wf);
  const id = await fx.submit(saved);
  await writeFile(path.join(fx.root, 'state/warehouse/skills', imported.body.skill.id, 'SKILL.md'), 'CHANGED SKILL BODY');
  await fx.request(`/v1/workflows/${saved.id}`, { ...post({ workflow: { before_run: null }, expected_version: saved.version }), method: 'PUT' });
  await fx.restart({ QUEEN_MAX_ACTIVE_JOBS: '2' }); const job = await fx.until(id);
  assert.equal(job.status, 'succeeded', JSON.stringify(job));
  assert.deepEqual((await fx.calls()).map(c => c.node), ['gate','first','second']);
  const prompt = await readFile(job.before_run.prompt_path, 'utf8');
  assert.match(prompt, /USER PURPOSE/); assert.match(prompt, /USER SKILL DESCRIPTION/); assert.doesNotMatch(prompt, /ORIGINAL SKILL BODY|CHANGED SKILL BODY/);
  const frozen = await readFile(path.join(job.job_dir, 'snapshot/skills', imported.body.skill.id, 'SKILL.md'), 'utf8');
  assert.match(frozen, /ORIGINAL SKILL BODY/);
});

test('before-run active CONTINUE is interrupted on hard restart, never replayed', async t => {
  const fx = await fixture(t, 'hold'); const saved = await fx.save(workflow()); const id = await fx.submit(saved);
  await fx.until(id, j => j.before_run?.staged_decision === 'continue');
  await fx.restart(); const job = await fx.until(id);
  assert.equal(job.status, 'interrupted'); assert.equal(job.before_run.decision, null);
  assert.ok(job.node_runs.every(n => n.status === 'skipped'));
  assert.deepEqual((await fx.calls()).map(c => c.node), ['gate']);
});

test('before-run active execution is interrupted on clean shutdown', async t => {
  const fx = await fixture(t, 'hold'); const id = await fx.submit(await fx.save(workflow()));
  await fx.until(id, j => j.before_run?.staged_decision === 'continue'); await fx.stop();
  await fx.restart(); const job = await fx.until(id);
  assert.equal(job.status, 'interrupted'); assert.deepEqual((await fx.calls()).map(c => c.node), ['gate']);
});

test('before-run controls are rejected for an active chain worker', async t => {
  const fx = await fixture(t, 'chain-hold'); const id = await fx.submit(await fx.save(workflow()));
  const job = await fx.until(id, j => j.node_runs[0]?.status === 'running');
  const r = await fx.request(`/v1/jobs/${id}/nodes/first/before-run-decision`, post({ execution_id: job.active_execution_id, submission_id: 'wrong-placement', decision: 'stop', report: 'NO' }));
  assert.equal(r.response.status, 409); assert.match(r.body.error, /placement/);
  await fx.request(`/v1/jobs/${id}/cancel`, post({ reason: 'End test' }));
});

test('before-run CONTINUE preserves repair acceptance and after-run execution', async t => {
  const fx = await fixture(t, 'continue', { CHAIN_LOOP: '1' }); const wf = workflow();
  wf.edges.push({ kind: 'loop', source: 'second', target: 'first', criteria: 'USER CRITERIA', max_passes: 2 });
  wf.after_run = [{ ...worker('after'), interval: 1 }];
  const job = await fx.until(await fx.submit(await fx.save(wf)));
  assert.equal(job.status, 'succeeded', JSON.stringify(job)); assert.equal(job.loop.status, 'accepted');
  assert.equal(job.after_run_runs[0].status, 'succeeded');
  assert.deepEqual((await fx.calls()).map(c => c.node), ['gate','first','second','after']);
});

for (const type of ['agy','opencode','claude']) test(`before-run ${type} JSON alone never authorizes startup`, async t => {
  const fx = await fixture(t, 'json'); const job = await fx.until(await fx.submit(await fx.save(workflow(type))));
  assert.equal(job.status, 'failed'); assert.equal(job.before_run.error_category, 'before_run_decision_missing');
  assert.deepEqual((await fx.calls()).map(c => c.node), ['gate']);
});

test('before-run large handoff uses the existing full-file delivery contract', async t => {
  const report = 'R'.repeat(2400) + 'END OF USER REPORT'; const fx = await fixture(t, 'continue-file', { REPORT: report });
  const job = await fx.until(await fx.submit(await fx.save(workflow()))); assert.equal(job.status, 'succeeded');
  const calls = await fx.calls(); assert.match(calls[1].prompt, /first 2,000 characters/);
  assert.doesNotMatch(calls[1].prompt, /END OF USER REPORT/); assert.equal(await readFile(job.before_run.paths.handoff, 'utf8'), report);
});

test('before-run queued cancellation skips downstream state without starting an agent', async t => {
  const fx = await fixture(t, 'continue', { QUEEN_MAX_ACTIVE_JOBS: '0' }); const wf = workflow();
  wf.edges.push({ kind: 'loop', source: 'second', target: 'first', criteria: 'USER CRITERIA', max_passes: 2 });
  const saved = await fx.save(wf);
  const accepted = await fx.request('/v1/gui/jobs', post({ work_order: 'TASK', submission_id: crypto.randomUUID(), workflow_id: saved.id,
    acceptance_checks: [{ id: 'check', type: 'required_text', config: { text: 'required' } }] }));
  assert.equal(accepted.response.status, 202, JSON.stringify(accepted.body));
  await fx.request(`/v1/jobs/${accepted.body.job_id}/cancel`, post({ reason: 'Cancel queued gate' }));
  const job = await fx.until(accepted.body.job_id); assert.equal(job.status, 'canceled');
  assert.ok(job.node_runs.every(n => n.status === 'skipped')); assert.equal(job.loop.status, 'skipped');
  assert.equal(job.acceptance_status, 'unknown'); assert.equal(job.executions.length, 0);
});

test('before-run runs once per job, never again on repair passes', async t => {
  const fx = await fixture(t, 'continue', { CHAIN_LOOP: '2' }); const wf = workflow();
  wf.edges.push({ kind: 'loop', source: 'second', target: 'first', criteria: 'USER CRITERIA', max_passes: 3 });
  const job = await fx.until(await fx.submit(await fx.save(wf)));
  assert.equal(job.status, 'succeeded', JSON.stringify(job)); assert.equal(job.loop.status, 'accepted');
  assert.deepEqual((await fx.calls()).map(c => c.node), ['gate','first','second','first','second']);
});

test('before-run skip at submission runs only the chain and binds the submission ID', async t => {
  const fx = await fixture(t); const wf = await fx.save(workflow());
  const submissionId = crypto.randomUUID();
  const body = { work_order: 'ORIGINAL TASK', submission_id: submissionId, workflow_id: wf.id, skip_before_run: true };
  const accepted = await fx.request('/v1/gui/jobs', post(body)); assert.equal(accepted.response.status, 202, JSON.stringify(accepted.body));
  const job = await fx.until(accepted.body.job_id);
  assert.equal(job.status, 'succeeded', JSON.stringify(job));
  assert.deepEqual(job.before_run, { id: 'gate', name: 'gate', status: 'skipped', skipped_at_submission: true, reason: 'Skipped at submission (--skip-before-run).' });
  const calls = await fx.calls(); assert.deepEqual(calls.map(c => c.node), ['first','second']);
  assert.doesNotMatch(calls[0].prompt, /USER REPORT/); assert.match(calls[0].prompt, /ORIGINAL TASK/);
  const frozen = JSON.parse(await readFile(path.join(job.job_dir, 'snapshot/workflow.json'), 'utf8'));
  assert.equal(frozen.before_run, null); assert.equal(frozen.before_run_skipped.id, 'gate');
  const replay = await fx.request('/v1/gui/jobs', post(body)); assert.equal(replay.response.status, 200); assert.equal(replay.body.idempotent_replay, true);
  const mismatch = await fx.request('/v1/gui/jobs', post({ ...body, skip_before_run: false })); assert.equal(mismatch.response.status, 409);
  assert.match(mismatch.body.error, /skip/);
  const bad = await fx.request('/v1/gui/jobs', post({ ...body, submission_id: crypto.randomUUID(), skip_before_run: 'yes' })); assert.equal(bad.response.status, 400);
  const plain = workflow(); delete plain.before_run; plain.name = 'Plain';
  const none = await fx.request('/v1/gui/jobs', post({ work_order: 'X', submission_id: crypto.randomUUID(), workflow_id: (await fx.save(plain)).id, skip_before_run: true }));
  assert.equal(none.response.status, 400); assert.match(none.body.error, /no before-run agent/);
});

test('required before-run cannot be skipped; CLI and API toggle it', async t => {
  const fx = await fixture(t); const wf = workflow(); wf.before_run.required = true;
  const saved = await fx.save(wf); assert.equal(saved.before_run.required, true);
  const refused = await fx.request('/v1/gui/jobs', post({ work_order: 'ORIGINAL TASK', submission_id: crypto.randomUUID(), workflow_id: saved.id, skip_before_run: true }));
  assert.equal(refused.response.status, 400); assert.match(refused.body.error, /required/);
  const order = path.join(fx.root, 'order.md'); await writeFile(order, 'ORIGINAL TASK');
  const target = path.join(fx.root, 'target');
  const cliRefused = await fx.cli(['submit', order, '--workflow', saved.id, '--skip-before-run'], target);
  assert.equal(cliRefused.code, 1); assert.match(cliRefused.stderr, /required/);
  assert.equal((await fx.cli(['workflow','set',saved.id,'gate','required=maybe'])).code, 1);
  assert.equal((await fx.cli(['workflow','set',saved.id,'first','required=on'])).code, 1);
  const off = await fx.cli(['workflow','set',saved.id,'gate','required=off']); assert.equal(off.code, 0, off.stderr);
  assert.equal(JSON.parse(off.stdout).before_run.required, false);
  const accepted = await fx.cli(['submit', order, '--workflow', saved.id, '--skip-before-run'], target); assert.equal(accepted.code, 0, accepted.stderr);
  const job = await fx.until(JSON.parse(accepted.stdout).job_id);
  assert.equal(job.status, 'succeeded', JSON.stringify(job)); assert.equal(job.before_run.status, 'skipped');
  const on = await fx.cli(['workflow','set',saved.id,'gate','required=on']); assert.equal(on.code, 0, on.stderr);
  assert.equal(JSON.parse(on.stdout).before_run.required, true);
  const shown = (await fx.request('/v1/workflows/' + saved.id)).body.workflow; assert.equal(shown.before_run.required, true);
  const invalid = workflow(); invalid.name = 'Invalid'; invalid.before_run.required = 'yes';
  assert.equal((await fx.request('/v1/workflows', post(invalid))).response.status, 400);
});
