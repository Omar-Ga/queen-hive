import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, chmod, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchService, repoRoot } from '../test-support/service-harness.js';

// A Codex-shaped fake (real `exec --json` events) that plays a spec → coder → reviewer
// chain with a reviewer → coder repair loop, by its QUEEN_NODE_ID. TB_FAKE selects
// other behaviours.
const fakeCodex = `#!/usr/bin/env node
import { appendFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(2);
const id = process.env.QUEEN_NODE_ID;
const capture = process.env.CAPTURE_DIR;
appendFileSync(capture + '/turns.jsonl', JSON.stringify({ id, args, prompt, depth: process.env.QUEEN_ROOM_DEPTH }) + '\\n');
const thread = args.includes('resume') ? args[args.length - 2] : 'thread-' + id;
const emit = (event) => console.log(JSON.stringify(event));
const say = (text) => emit({ type: 'item.completed', item: { id: 'i' + Math.random(), type: 'agent_message', text } });
const q = (...a) => execFileSync(process.execPath, [process.env.QUEENCTL_PATH, ...a], { env: process.env, encoding: 'utf8' }).trim();
const tryQ = (file, ...a) => { try { q(...a); } catch (error) { appendFileSync(capture + '/' + file, String(error.stderr)); } };
emit({ type: 'thread.started', thread_id: thread });
emit({ type: 'turn.started' });
const mode = process.env.TB_FAKE || 'normal';
const asked = prompt.match(/\\[Message from (\\w+), sent with queenctl ask\\]: (.*)/);
if (asked) {
  say(id === 'reviewer' ? 'I will check that add(2,2) returns 4 and has a test.' : 'Confirmed: add(a, b) returns a + b.');
} else if (id === 'spec') {
  if (mode === 'blocked') q('complete', '--blocked', 'The work order contradicts itself.');
  else say('Spec: export add(a, b) from add.js.');
} else if (id === 'coder') {
  if (mode === 'quiet' && !prompt.includes('without a final message')) {
    tryQ('handoff-error.txt', 'handoff', 'here is my handoff');
    tryQ('loop-error.txt', 'loop', 'complete', 'not mine');
  } else if (prompt.includes('sent it back to you for repair')) say('Fixed: added test/add.test.js.');
  else if (mode === 'crash' && !existsSync(capture + '/crashed')) {
    appendFileSync(capture + '/crashed', 'x');
    emit({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } });
    process.exit(1);
  } else {
    const plan = q('ask', 'reviewer', 'What will you check?');
    const spec = q('ask', 'spec', 'Is add(a, b) right?');
    say('Built add.js. Reviewer plans: ' + plan + ' Spec says: ' + spec);
  }
} else if (id === 'reviewer') {
  if (mode === 'undecided') say('Looks fine to me.');
  else if (mode === 'normal' && prompt.includes('Built add.js')) { q('loop', 'repair', 'Missing a test for add.'); say('Sent back.'); }
  else { q('loop', 'complete', 'add(2,2) is 4 and the test passes.'); say('Reviewed and accepted: add.js with a test.'); }
}
emit({ type: 'turn.completed' });
`;

async function setup(t, env = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'queen-talkback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'), capture = path.join(root, 'capture'), project = path.join(root, 'project');
  await mkdir(bin); await mkdir(capture); await mkdir(project);
  await writeFile(path.join(bin, 'codex'), fakeCodex); await chmod(path.join(bin, 'codex'), 0o755);
  const fx = await launchService(t, { env: { QUEEN_DATA_DIR: path.join(root, 'state'), QUEEN_PROJECT_ROOT: project,
    QUEEN_CODEX_PATH: path.join(bin, 'codex'), QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'), CAPTURE_DIR: capture, ...env } });
  return { ...fx, root, capture, project };
}
const worker = (id, x) => ({ id, name: id[0].toUpperCase() + id.slice(1), type: 'codex', model: 'gpt-6-luna', instructions: `You are the ${id}.`, position: { x, y: 100 } });
const talkbackWorkflow = { name: 'Talk-back', mode: 'talkback', nodes: [worker('spec', 100), worker('coder', 400), worker('reviewer', 700)],
  edges: [{ id: 'e1', source: 'spec', target: 'coder' }, { id: 'e2', source: 'coder', target: 'reviewer' },
    { id: 'l1', source: 'reviewer', target: 'coder', kind: 'loop', criteria: 'add works and has a test.', max_passes: 3 }] };
async function runJob(fx, workflow = talkbackWorkflow) {
  const created = await fx.request('/v1/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(workflow) });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.workflow.mode, 'talkback');
  const submitted = await fx.request('/v1/gui/jobs', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Write add(a, b).', project_root: fx.project, workflow_id: created.body.workflow.id }) });
  assert.equal(submitted.response.status, 202, JSON.stringify(submitted.body));
  assert.equal(submitted.body.workspace_path, undefined, 'the receipt names no workspace');
  let job;
  for (let i = 0; i < 400; i++) { job = (await fx.request(`/v1/jobs/${submitted.body.job_id}`)).body; if (!['queued', 'running'].includes(job.status)) break; await new Promise((r) => setTimeout(r, 50)); }
  const turns = (await readFile(path.join(fx.capture, 'turns.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  return { job, turns };
}

test('talk-back: steps run in chain order, pass final messages, ask both ways and repair through the loop', async (t) => {
  const fx = await setup(t);
  const { job, turns } = await runJob(fx);
  assert.equal(job.status, 'succeeded', JSON.stringify({ error: job.error, output: fx.output().slice(-2000) }));
  assert.equal(job.result, 'Reviewed and accepted: add.js with a test.');
  // spec step; coder step asks reviewer (not started yet) and spec (resumed); reviewer
  // repairs; coder pass 2; reviewer accepts.
  assert.deepEqual(turns.map((x) => x.id), ['spec', 'coder', 'reviewer', 'spec', 'reviewer', 'coder', 'reviewer']);
  const [spec, coder, reviewerAsked, specAsked, review1, coder2, review2] = turns;
  assert.match(spec.prompt, /## Chain with talk-back/); assert.match(spec.prompt, /You start the chain/); assert.match(spec.prompt, /Write add\(a, b\)\./);
  assert.match(coder.prompt, /\*\*spec\*\* finished the step before yours with this message:\n\nSpec: export add\(a, b\) from add\.js\./);
  assert.match(coder.prompt, /final message for \*\*reviewer\*\*/);
  assert.match(reviewerAsked.prompt, /## Chain with talk-back/, 'a later worker asked first gets the brief');
  assert.match(reviewerAsked.prompt, /do not start your step's work early/);
  assert.equal(reviewerAsked.depth, '1');
  assert.ok(specAsked.args.includes('resume'), 'an earlier worker answers in its own session');
  assert.doesNotMatch(specAsked.prompt, /## Chain with talk-back/);
  assert.ok(review1.args.includes('resume'), 'the reviewer step continues the session it answered in');
  assert.doesNotMatch(review1.prompt, /## Chain with talk-back/);
  assert.match(review1.prompt, /Built add\.js\. Reviewer plans: I will check/);
  assert.match(review1.prompt, /queenctl loop repair/);
  assert.match(coder2.prompt, /\*\*reviewer\*\* reviewed the work and sent it back to you for repair:\n\nMissing a test for add\./);
  assert.match(coder2.prompt, /pass 2 of 3/);
  assert.ok(coder2.args.includes('resume'));
  assert.match(review2.prompt, /Fixed: added test\/add\.test\.js\./);
  for (const x of turns) assert.ok(!x.args.includes('--output-schema'), 'talk-back turns end in prose, not a schema');
  assert.equal(job.loop.status, 'accepted');
  assert.deepEqual(job.loop.rounds.map((r) => r.decision), ['repeat', 'complete']);
  assert.deepEqual(job.node_runs.map((n) => [n.id, n.status]), [['spec', 'succeeded'], ['coder', 'succeeded'], ['reviewer', 'succeeded']]);
  assert.equal(job.node_runs[1].pass, 2);
  const placements = job.executions.map((e) => e.placement);
  assert.deepEqual(placements, ['talkback', 'talkback', 'room', 'room', 'talkback', 'talkback', 'talkback']);
  const room = (await fx.request(`/v1/jobs/${job.job_id}/room`)).body;
  assert.equal(room.mode, 'talkback');
  assert.deepEqual(room.messages.map((m) => [m.kind, m.from_id, m.to_id]), [['ask', 'coder', 'reviewer'], ['answer', 'reviewer', 'coder'], ['ask', 'coder', 'spec'], ['answer', 'spec', 'coder']]);
  assert.equal(await stat(path.join(fx.project, '.queen')).then(() => true, () => false), false, 'talk-back writes no workspace folder into the project');
  assert.equal(job.workspace_path, undefined, 'and reports none');
});

test('talk-back: a step whose process fails is rerun once in its session', async (t) => {
  const fx = await setup(t, { TB_FAKE: 'crash', QUEEN_WORKER_RETRY_DELAY_MS: '0' });
  const { job, turns } = await runJob(fx);
  assert.equal(job.status, 'succeeded', job.error);
  const coder = turns.filter((x) => x.id === 'coder');
  assert.match(coder[1].prompt, /previous attempt at this step stopped/);
  assert.ok(coder[1].args.includes('resume'), 'the rerun continues the captured session');
  assert.equal(job.node_runs[1].retries, 1);
});

test('talk-back: preview shows the step prompt; a room preview shows the brief', async (t) => {
  const fx = await setup(t);
  const preview = (workflow, node_id) => fx.request('/v1/workflows/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow, node_id }) });
  const reviewer = await preview(talkbackWorkflow, 'reviewer');
  assert.equal(reviewer.response.status, 200, JSON.stringify(reviewer.body));
  assert.match(reviewer.body.prompt, /## Chain with talk-back/);
  assert.match(reviewer.body.prompt, /\[coder's final message\]/);
  assert.match(reviewer.body.prompt, /queenctl loop repair/);
  assert.doesNotMatch(reviewer.body.prompt, /handoff/i);
  const room = await preview({ ...talkbackWorkflow, mode: 'room', edges: talkbackWorkflow.edges.slice(0, 2) }, 'spec');
  assert.match(room.body.prompt, /## Team room/); assert.match(room.body.prompt, /You start the job/);
});

test('talk-back: handoff and loop controls are refused for ordinary steps; a silent step is reminded once', async (t) => {
  const fx = await setup(t, { TB_FAKE: 'quiet' });
  const { job, turns } = await runJob(fx);
  assert.equal(job.status, 'succeeded', job.error);
  assert.match(await readFile(path.join(fx.capture, 'handoff-error.txt'), 'utf8'), /no handoff is needed/);
  assert.match(await readFile(path.join(fx.capture, 'loop-error.txt'), 'utf8'), /Only the active loop evaluator/);
  const coderTurns = turns.filter((x) => x.id === 'coder');
  assert.equal(coderTurns.length, 2);
  assert.match(coderTurns[1].prompt, /without a final message/);
  assert.ok(coderTurns[1].args.includes('resume'), 'the reminder continues the same session');
});

test('talk-back: an evaluator that never decides is reminded once, then the job fails', async (t) => {
  const fx = await setup(t, { TB_FAKE: 'undecided' });
  const { job, turns } = await runJob(fx);
  assert.equal(job.status, 'failed');
  assert.equal(job.node_runs.find((n) => n.status === 'failed')?.error_category, 'loop_decision_invalid');
  const reviews = turns.filter((x) => x.id === 'reviewer' && x.depth === '0');
  assert.equal(reviews.length, 2);
  assert.match(reviews[1].prompt, /without a review decision/);
});

test('talk-back: a blocked step stops the chain', async (t) => {
  const fx = await setup(t, { TB_FAKE: 'blocked' });
  const { job, turns } = await runJob(fx);
  assert.equal(job.status, 'failed');
  assert.equal(job.node_runs.find((n) => n.status === 'failed')?.error_category, 'worker_blocked');
  assert.match(job.error, /contradicts itself/);
  assert.deepEqual(turns.map((x) => x.id), ['spec']);
});

test('talk-back: the mode keeps the loop and is set with workflow mode', async (t) => {
  const fx = await setup(t);
  const post = (body) => fx.request('/v1/workflows', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const created = await post({ ...talkbackWorkflow, name: 'Saved' });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  assert.ok(created.body.workflow.edges.some((e) => e.kind === 'loop'));
  const listed = (await fx.request(`/v1/workflows/${created.body.workflow.id}`)).body;
  assert.equal((listed.workflow || listed).mode, 'talkback');
});
