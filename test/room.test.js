import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, chmod, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchService, repoRoot } from '../test-support/service-harness.js';

// A Codex-shaped fake (real `exec --json` events) that plays room roles by its
// QUEEN_NODE_ID: the lead asks the helper, leaves it a note and completes the job;
// the helper answers. ROOM_FAKE selects other behaviours.
const fakeCodex = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(2);
const id = process.env.QUEEN_NODE_ID;
appendFileSync(process.env.CAPTURE_DIR + '/turns.jsonl', JSON.stringify({ id, args, prompt, depth: process.env.QUEEN_ROOM_DEPTH }) + '\\n');
const thread = args.includes('resume') ? args[args.length - 2] : 'thread-' + id;
const emit = (event) => console.log(JSON.stringify(event));
const say = (text) => emit({ type: 'item.completed', item: { id: 'i' + Math.random(), type: 'agent_message', text } });
const q = (...a) => execFileSync(process.execPath, [process.env.QUEENCTL_PATH, ...a], { env: process.env, encoding: 'utf8' }).trim();
emit({ type: 'thread.started', thread_id: thread });
emit({ type: 'turn.started' });
const mode = process.env.ROOM_FAKE || 'normal';
if (id === 'lead') {
  if (mode === 'idle') { say('I looked around and stopped.'); }
  else if (mode === 'listen') {
    appendFileSync(process.env.CAPTURE_DIR + '/lead-started', 'x');
    await new Promise((r) => setTimeout(r, 1500));
    const notes = q('room', 'inbox');
    q('complete', 'Heard: ' + notes); say('done');
  }
  else if (mode === 'budget') {
    q('ask', 'helper', 'First question?');
    let refused = '';
    try { q('ask', 'helper', 'Second question?'); } catch (error) { refused = String(error.stderr); }
    q('complete', 'Refused: ' + refused); say('done');
  }
  else if (mode === 'handoff') {
    try { q('handoff', 'not in a room'); } catch (error) { appendFileSync(process.env.CAPTURE_DIR + '/handoff-error.txt', String(error.stderr)); }
    q('complete', 'done anyway'); say('done');
  } else if (!prompt.includes('[Note from')) {
    const peers = q('peers');
    const answer = q('ask', 'helper', 'What is 2+2?');
    const again = q('ask', 'helper', 'What is 2+2?');
    q('tell', 'helper', 'Thanks, noted.');
    const read = q('read', 'helper');
    q('complete', 'Lead finished. Helper said: ' + answer + ' | cached: ' + (again === answer || again.startsWith(answer)) + ' | read: ' + read + ' | peers: ' + peers.split('\\n').length);
    say('Lead turn over.');
  }
} else if (id === 'helper') {
  say(prompt.includes('Thanks, noted.') ? 'Got your note.' : 'The answer is 4.');
}
emit({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 } });
`;

async function setup(t, env = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'queen-room-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'), capture = path.join(root, 'capture'), project = path.join(root, 'project');
  await mkdir(bin); await mkdir(capture); await mkdir(project);
  await writeFile(path.join(bin, 'codex'), fakeCodex); await chmod(path.join(bin, 'codex'), 0o755);
  const fx = await launchService(t, { env: { QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: project,
    QUEEN_CODEX_PATH: path.join(bin, 'codex'), QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'), CAPTURE_DIR: capture, ...env } });
  return { ...fx, root, capture, project };
}
const worker = (id, x) => ({ id, name: id[0].toUpperCase() + id.slice(1), type: 'codex', model: 'gpt-6-luna', instructions: `You are the ${id}.`, position: { x, y: 100 } });
const roomWorkflow = { name: 'Room', mode: 'room', nodes: [worker('lead', 100), worker('helper', 400)], edges: [{ id: 'e1', source: 'lead', target: 'helper' }] };
async function runJob(fx, workflow = roomWorkflow) {
  const created = await fx.request('/v1/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(workflow) });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.workflow.mode, 'room');
  const submitted = await fx.request('/v1/gui/jobs', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Add two and two.', project_root: fx.project, workflow_id: created.body.workflow.id }) });
  assert.equal(submitted.response.status, 202, JSON.stringify(submitted.body));
  let job;
  for (let i = 0; i < 400; i++) { job = (await fx.request(`/v1/jobs/${submitted.body.job_id}`)).body; if (!['queued', 'running'].includes(job.status)) break; await new Promise((r) => setTimeout(r, 50)); }
  const turns = (await readFile(path.join(fx.capture, 'turns.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  return { job, turns };
}

test('team room: workers ask, tell, read and complete through Queen', async (t) => {
  const fx = await setup(t);
  const { job, turns } = await runJob(fx);
  assert.equal(job.status, 'succeeded', JSON.stringify({ error: job.error, output: fx.output().slice(-2000) }));
  assert.match(job.result, /Helper said: The answer is 4\./);
  assert.match(job.result, /cached: true/, 'the identical second ask is answered from the cache');
  assert.match(job.result, /read: The answer is 4\./);
  assert.match(job.result, /peers: 1/, 'peers lists the teammates other than the asker');
  // lead turn, one helper turn (the repeat ask was cached); the tell waits for helper's next turn
  assert.deepEqual(turns.map((x) => x.id), ['lead', 'helper']);
  const [lead, helper] = turns;
  assert.match(lead.prompt, /## Team room/); assert.match(lead.prompt, /You start the job/); assert.match(lead.prompt, /Add two and two\./);
  assert.match(helper.prompt, /## Team room/, 'a teammate gets the brief on its first turn');
  assert.match(helper.prompt, /\[Message from lead, sent with queenctl ask\]: What is 2\+2\?/);
  assert.equal(helper.depth, '1'); assert.equal(lead.depth, '0');
  for (const x of turns) {
    assert.ok(!x.args.includes('--output-schema'), 'room turns end in prose, not a schema');
    assert.ok(x.args.some((a) => a.startsWith('hooks.PostToolUse=') && a.includes('room inbox --hook codex')), 'Codex turns carry the live-delivery hook');
  }
  const room = (await fx.request(`/v1/jobs/${job.job_id}/room`)).body;
  assert.deepEqual(room.messages.map((m) => [m.kind, m.from_id, m.to_id]), [['ask', 'lead', 'helper'], ['answer', 'helper', 'lead'], ['tell', 'lead', 'helper']]);
  assert.deepEqual(room.team.map((w) => w.id), ['lead', 'helper']);
  assert.equal(room.messages[2].delivered_at, null, 'the note waits for the idle helper');
  assert.ok(job.executions.every((e) => e.placement === 'room'));
  assert.deepEqual(job.executions[0].usage, { input: 1000, cached: 400, output: 50, turns: 1 }, 'token use is recorded per execution');
  assert.equal(job.usage.input, 2000); assert.equal(job.usage.turns, 2);
  assert.equal(await stat(path.join(fx.project, '.queen')).then(() => true, () => false), false, 'a room writes no workspace folder into the project');
});

test('team room: the starter is nudged, then the job fails when it never completes', async (t) => {
  const fx = await setup(t, { ROOM_FAKE: 'idle' });
  const { job, turns } = await runJob(fx);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /without completing the job/);
  assert.equal(turns.length, 3, 'first turn plus two nudges');
  assert.match(turns[1].prompt, /the job is not finished/);
  assert.ok(turns[1].args.includes('resume'), 'nudges continue the same native session');
});

test('team room: handoffs are refused; complete still finishes the job', async (t) => {
  const fx = await setup(t, { ROOM_FAKE: 'handoff' });
  const { job } = await runJob(fx);
  assert.equal(job.status, 'succeeded');
  assert.match(await readFile(path.join(fx.capture, 'handoff-error.txt'), 'utf8'), /team room/);
});

test('team room: a room cannot carry a repair loop, and the mode must be known', async (t) => {
  const fx = await setup(t);
  const post = (body) => fx.request('/v1/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const loop = await post({ ...roomWorkflow, name: 'Loop room', edges: [...roomWorkflow.edges, { id: 'l', source: 'helper', target: 'lead', kind: 'loop', criteria: 'done' }] });
  assert.equal(loop.response.status, 400); assert.match(loop.body.error, /no repair loop/);
  const bad = await post({ ...roomWorkflow, name: 'Odd', mode: 'swarm' });
  assert.equal(bad.response.status, 400); assert.match(bad.body.error, /mode must be one of/);
  const chain = await post({ ...roomWorkflow, name: 'Chain', mode: undefined });
  assert.equal(chain.body.workflow.mode, 'chain', 'workflows default to chain mode');
});

test('team room: Codex hook trust edits only its own config table', async () => {
  const { withHookTrust } = await import('../src/codex-hook-trust.js');
  const key = '/<session-flags>/config.toml:post_tool_use:0:0';
  const base = 'model = "gpt"\n\n[tui]\ntheme = "x"\n';
  const added = withHookTrust(base, key, 'sha256:aa');
  assert.match(added, /\[tui\]\ntheme = "x"/);
  assert.match(added, /\[hooks\.state\."\/<session-flags>\/config\.toml:post_tool_use:0:0"\]\ntrusted_hash = "sha256:aa"\n$/);
  const updated = withHookTrust(`${added}\n[mcp]\nx = 1\n`, key, 'sha256:bb');
  assert.equal(updated.split('[hooks.state.').length - 1, 1, 'one table per key, never a duplicate');
  assert.match(updated, /trusted_hash = "sha256:bb"/);
  assert.doesNotMatch(updated, /sha256:aa/);
  assert.match(updated, /\[mcp\]\nx = 1/, 'tables after it are kept');
});

test('team room: the user or Queen can send a note into a running room', async (t) => {
  const fx = await setup(t, { ROOM_FAKE: 'listen' });
  const created = await fx.request('/v1/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(roomWorkflow) });
  const submitted = await fx.request('/v1/gui/jobs', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Listen.', project_root: fx.project, workflow_id: created.body.workflow.id }) });
  const jobId = submitted.body.job_id;
  for (let i = 0; i < 200; i++) { if (await stat(path.join(fx.capture, 'lead-started')).then(() => true, () => false)) break; await new Promise((r) => setTimeout(r, 25)); }
  const told = await fx.request(`/v1/jobs/${jobId}/room/tell`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: 'lead', text: 'Requirement changed: use base 3.' }) });
  assert.equal(told.response.status, 200, JSON.stringify(told.body));
  assert.equal(told.body.delivered, 'live');
  let job;
  for (let i = 0; i < 200; i++) { job = (await fx.request(`/v1/jobs/${jobId}`)).body; if (!['queued', 'running'].includes(job.status)) break; await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(job.status, 'succeeded', job.error);
  assert.match(job.result, /Heard: \[Note from queen\]: Requirement changed: use base 3\./);
  const room = (await fx.request(`/v1/jobs/${jobId}/room`)).body;
  assert.ok(room.messages[0].delivered_at, 'the drained note is marked delivered');
});

test('team room: a token budget refuses new asks once the team has spent it', async (t) => {
  const fx = await setup(t, { ROOM_FAKE: 'budget', QUEEN_ROOM_TOKEN_BUDGET: '500' });
  const { job, turns } = await runJob(fx);
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
  assert.match(job.result, /Refused: .*token budget is used up \(650 of 500\)/s);
  assert.deepEqual(turns.map((x) => x.id), ['lead', 'helper'], 'the refused ask never started a turn');
  const room = (await fx.request(`/v1/jobs/${job.job_id}/room`)).body;
  assert.equal(room.spend.budget, 500); assert.ok(room.spend.work >= 650); assert.equal(room.spend.by_worker.helper.work, 650);
});
