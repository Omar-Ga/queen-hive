import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchService, repoRoot } from '../test-support/service-harness.js';

const run = promisify(execFile);

// A Codex-shaped fake that plays Queen-led roles by QUEEN_NODE_ID. LED_FAKE picks behaviour.
// The coder starts: it reports; if the Queen writes to it, it answers. The reviewer answers.
const fakeCodex = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(2);
const id = process.env.QUEEN_NODE_ID;
// flaky-start: the first attempt dies before starting a session (like a SIGTERM at startup).
if (prompt.includes('[Message from the Queen]: flaky-start')) {
  const marker = process.env.CAPTURE_DIR + '/flaky-' + id;
  try { require('fs').statSync(marker); } catch { appendFileSync(marker, ''); process.exit(1); }
}
appendFileSync(process.env.CAPTURE_DIR + '/turns.jsonl', JSON.stringify({ id, args, prompt }) + '\\n');
const thread = args.includes('resume') ? args[args.length - 2] : 'thread-' + id;
const emit = (event) => console.log(JSON.stringify(event));
const say = (text) => emit({ type: 'item.completed', item: { id: 'i' + Math.random(), type: 'agent_message', text } });
const q = (...a) => execFileSync(process.execPath, [process.env.QUEENCTL_PATH, ...a], { env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
emit({ type: 'thread.started', thread_id: thread });
emit({ type: 'turn.started' });
const mode = process.env.LED_FAKE || 'hub';
const fromQueen = prompt.includes('[Message from the Queen]');
const queenText = (prompt.split('[Message from the Queen]: ')[1] || '').split('\\n')[0];
const fromPeer = /\[Message from [\w-]+, sent with queenctl ask\]/.test(prompt);
if (fromPeer) {
  say('Plan is fine.');
} else if (fromQueen && queenText.includes('ask-coder')) {
  let out; try { out = q('ask', 'coder', 'Is the plan ok?'); } catch (error) { out = 'refused: ' + String(error.stderr).trim(); }
  say(id + ' asked coder: ' + out);
} else if (fromQueen && queenText.includes('try-spawn')) {
  const attempt = (...a) => { try { q(...a); return 'allowed?!'; } catch (error) { return String(error.stderr).trim(); } };
  say('spawn: ' + attempt('spawn', process.env.QUEEN_JOB_ID, 'sneaky', '--model', 'codex:gpt-6-luna') + ' | inbox: ' + attempt('wait', process.env.QUEEN_JOB_ID, '--quiet'));
} else if (fromQueen && queenText.includes('quota-iso')) {
  emit({ type: 'turn.failed', error: { message: 'Quota exceeded. Resets at 2031-01-02T10:00:00Z' } });
  process.exit(1);
} else if (fromQueen && queenText.includes('quota-fail')) {
  emit({ type: 'turn.failed', error: { message: 'Individual quota reached for gpt-6-luna. Resets in 1h13m.' } });
  process.exit(1);
} else if (fromQueen && queenText.startsWith('write ')) {
  const file = queenText.split(' ')[1];
  execFileSync('mkdir', ['-p', file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.']);
  appendFileSync(file, 'x\\n');
  say(id + ' wrote ' + file);
} else if (fromQueen && queenText.includes('ask-queen')) {
  let out; try { out = q('ask', 'queen', 'Which port?'); } catch (error) { out = 'no answer: ' + String(error.stderr).trim(); }
  say(id + ' was told: ' + out);
} else if (id === 'coder' && (!fromQueen || queenText.startsWith('start'))) {
  let extra = '';
  if (mode === 'direct') extra = ' | reviewer said: ' + q('ask', 'reviewer', 'Is the plan ok?');
  if (mode === 'hub') { try { q('ask', 'reviewer', 'Is the plan ok?'); extra = ' | ask allowed?!'; } catch (error) { extra = ' | ask refused: ' + /Queen relays/.test(String(error.stderr)); } }
  if (mode === 'complete') { try { q('complete', 'done by me'); extra = ' | complete allowed?!'; } catch (error) { extra = ' | complete refused: ' + /Queen decides/.test(String(error.stderr)); } }
  say('Coder report: built the thing' + extra);
} else if (id === 'coder') {
  say('Coder reply to "' + queenText + '": yes, that is done now.');
} else if (id === 'reviewer') {
  if (fromQueen) say('Reviewer finding for "' + queenText + '": one bug in parse().');
  else say('Plan is fine.');
}
emit({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 } });
`;

async function setup(t, env = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'queen-led-'));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  const bin = path.join(root, 'bin'), capture = path.join(root, 'capture'), project = path.join(root, 'project');
  await mkdir(bin); await mkdir(capture); await mkdir(project);
  await writeFile(path.join(bin, 'codex'), fakeCodex); await chmod(path.join(bin, 'codex'), 0o755);
  const dataDir = path.join(root, 'state');
  const fx = await launchService(t, { env: { QUEEN_DATA_DIR: dataDir, QUEEN_PROJECT_ROOT: project,
    QUEEN_CODEX_PATH: path.join(bin, 'codex'), QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js'), CAPTURE_DIR: capture, ...env } });
  const cli = async (...args) => (await run(process.execPath, [path.join(repoRoot, 'src/cli.js'), ...args], { env: { ...process.env, QUEEN_URL: fx.url, QUEEN_DATA_DIR: dataDir } })).stdout.trim();
  const turns = async () => (await readFile(path.join(capture, 'turns.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  return { ...fx, root, project, cli, turns };
}
async function until(fx, jobId, done) {
  let job;
  for (let i = 0; i < 400; i++) { job = (await fx.request(`/v1/jobs/${jobId}`)).body; if (done(job)) return job; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(`timed out: ${JSON.stringify({ status: job?.status, error: job?.error })}`);
}

// A coder and a reviewer, spawned by the Queen; the coder starts on the work order.
async function team(fx, { coderPeers } = {}) {
  const jobId = await openRoom(fx);
  await fx.cli('spawn', jobId, 'reviewer', '--model', 'codex:gpt-6-luna', '--name', 'Reviewer');
  await fx.cli('spawn', jobId, 'coder', '--model', 'codex:gpt-6-luna', '--name', 'Coder', ...(coderPeers ? ['--peers', coderPeers] : []), 'start the work');
  return jobId;
}

test('Room: the report reaches the Queen, she replies like a user, relays to the reviewer, then closes', async (t) => {
  const fx = await setup(t);
  const jobId = await team(fx);
  const held = await until(fx, jobId, (job) => job.awaiting_queen || ['failed', 'succeeded'].includes(job.status));
  assert.equal(held.status, 'running', JSON.stringify(held.error));
  assert.equal(held.awaiting_queen.worker, 'coder');
  assert.match(held.awaiting_queen.report, /Coder report: built the thing \| ask refused: true/, 'a worker without peers cannot ask a teammate');
  const waited = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.equal(waited.status, 'running'); assert.equal(waited.reports[0].worker, 'coder'); assert.match(waited.reports[0].text, /Coder report/);
  assert.equal(waited.idle, true, 'nothing is working while the Queen decides');
  // the Queen follows up with the coder in its own session
  assert.equal(await fx.cli('send', jobId, 'coder', 'did you do Y?'), 'Coder reply to "did you do Y?": yes, that is done now.');
  // and wakes the reviewer with what to look for; she relays its findings back
  assert.match(await fx.cli('send', jobId, 'reviewer', 'check parse() for edge cases'), /Reviewer finding for "check parse\(\) for edge cases": one bug/);
  assert.match(await fx.cli('reply', jobId, 'coder', 'reviewer found a bug in parse(), please fix'), /yes, that is done now/);
  const turns = await fx.turns();
  assert.deepEqual(turns.map((x) => x.id), ['coder', 'coder', 'reviewer', 'coder']);
  assert.match(turns[0].prompt, /Working for the Queen/); assert.doesNotMatch(turns[0].prompt, /## Teammates/, 'a worker with no peers is not told about the others');
  assert.ok(turns[1].args.includes('resume'), 'a message continues the coder\'s own session');
  assert.doesNotMatch(turns[1].prompt, /Working for the Queen/, 'the brief is only sent on a first turn');
  assert.match(turns[2].prompt, /Working for the Queen/, 'a sleeping worker woken by a message gets the brief');
  assert.match(turns[2].prompt, /\[Message from the Queen\]: check parse\(\)/);
  const open = (await fx.request(`/v1/jobs/${jobId}`)).body;
  assert.equal(open.status, 'running'); assert.match(open.awaiting_queen.report, /one bug|yes, that is done/, 'the latest answer is the report');
  assert.deepEqual(open.node_runs.map((n) => [n.id, n.status]), [['reviewer', 'succeeded'], ['coder', 'succeeded']]);
  assert.equal(JSON.parse(await fx.cli('close', jobId, '--result', 'All good, shipped.')).status, 'succeeded');
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
  assert.equal(job.result, 'All good, shipped.');
  assert.equal(job.usage.turns, 4);
  assert.ok(job.executions.every((e) => e.placement === 'room'));
});

test('Room: workers spawned as peers ask each other directly', async (t) => {
  const fx = await setup(t, { LED_FAKE: 'direct' });
  const jobId = await team(fx, { coderPeers: 'reviewer' });
  const held = await until(fx, jobId, (job) => job.awaiting_queen || ['failed', 'succeeded'].includes(job.status));
  assert.match(held.awaiting_queen.report, /reviewer said: Plan is fine\./);
  await fx.cli('close', jobId);
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'succeeded'); assert.match(job.result, /Coder report/, 'closing without a result keeps the last report');
});

test('Room: workers cannot complete the job, and a forgotten job closes itself after the hold timeout', async (t) => {
  const fx = await setup(t, { LED_FAKE: 'complete', QUEEN_LED_HOLD_TIMEOUT_MS: '1500' });
  const jobId = await team(fx);
  const held = await until(fx, jobId, (job) => job.awaiting_queen || ['failed', 'succeeded'].includes(job.status));
  assert.match(held.awaiting_queen.report, /complete refused: true/);
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'succeeded'); assert.match(job.result, /Coder report/);
});

test('Room: closing as not done fails the job and keeps each worker\'s own outcome', async (t) => {
  const fx = await setup(t);
  const jobId = await team(fx);
  await until(fx, jobId, (job) => job.awaiting_queen);
  await fx.cli('close', jobId, '--blocked', '--result', 'Not what I asked for.');
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'failed'); assert.match(job.error, /Queen closed the job as not done: Not what I asked for\./);
  assert.equal(job.error_category, 'closed_not_done');
  assert.deepEqual(job.node_runs.map((n) => [n.id, n.status]), [['reviewer', 'skipped'], ['coder', 'succeeded']]);
});

async function openRoom(fx) {
  const submitted = await fx.request('/v1/gui/jobs', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Build the thing.', project_root: fx.project }) });
  assert.equal(submitted.response.status, 202, JSON.stringify(submitted.body));
  return submitted.body.job_id;
}
const failing = async (promise) => { try { await promise; } catch (error) { return String(error.stderr || error.message); } assert.fail('expected the command to fail'); };

test('Queen room: an empty room, spawned workers, wait for reports, and who may talk to whom', async (t) => {
  const fx = await setup(t);
  const jobId = await openRoom(fx);
  // nothing is working yet: wait says so instead of blocking
  const empty = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.deepEqual([empty.status, empty.idle, empty.reports.length], ['running', true, 0]);
  // spawn with a message: returns at once, the report arrives through wait
  const spawned = JSON.parse(await fx.cli('spawn', jobId, 'coder', '--model', 'codex:gpt-6-luna', 'build', 'the', 'parser'));
  assert.deepEqual([spawned.spawned, spawned.state], ['coder', 'working']);
  assert.match(spawned.saved_as, /^w-[0-9a-f]{8}$/, 'every spawned worker is recorded');
  const first = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.deepEqual(first.reports, [{ worker: 'coder', text: 'Coder reply to "build the parser": yes, that is done now.' }]);
  assert.equal(JSON.parse(await fx.cli('wait', jobId, '--quiet')).reports.length, 0, 'a report is delivered once');
  // spawn asleep; a second worker that may not talk to the coder, and one that may
  const loner = JSON.parse(await fx.cli('spawn', jobId, 'loner', '--model', 'codex:gpt-6-luna'));
  assert.deepEqual([loner.spawned, loner.state], ['loner', 'asleep']);
  assert.equal(loner.saved_as, spawned.saved_as, 'the same setup shares one saved entry');
  await fx.cli('spawn', jobId, 'reviewer', '--model', 'codex:gpt-6-luna', '--peers', 'coder', '--name', 'Reviewer');
  assert.match(await fx.cli('send', jobId, 'loner', 'ask-coder now'), /loner asked coder: refused: .*Queen relays/);
  assert.equal(await fx.cli('send', jobId, 'reviewer', 'ask-coder now'), 'reviewer asked coder: Plan is fine.');
  // a note for a sleeping worker waits and arrives with its next turn
  const told = await fx.request(`/v1/jobs/${jobId}/room/tell`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: 'coder', text: 'Requirement changed: use base 3.' }) });
  assert.deepEqual([told.response.status, told.body.delivered], [200, 'next-turn']);
  // send without waiting, then collect it
  assert.deepEqual(JSON.parse(await fx.cli('send', jobId, 'coder', 'also add tests', '--no-wait')), { sent: true, worker: 'coder', state: 'working' });
  const second = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.deepEqual(second.reports.map((r) => r.worker), ['coder']); assert.match(second.reports[0].text, /also add tests/);
  const turns = await fx.turns();
  const brief = (id) => turns.find((x) => x.id === id).prompt;
  assert.match(turns.filter((x) => x.id === 'coder').at(-1).prompt, /\[Note from queen\]: Requirement changed: use base 3\./);
  assert.match(brief('coder'), /Working for the Queen/); assert.doesNotMatch(brief('coder'), /## Teammates/);
  assert.doesNotMatch(brief('loner'), /## Teammates/, 'a worker with no peers does not learn the others exist');
  assert.match(brief('reviewer'), /## Teammates[\s\S]*\*\*coder\*\*/); assert.doesNotMatch(brief('reviewer'), /loner/);
  // refusals
  assert.match(await failing(fx.cli('spawn', jobId, 'coder', '--model', 'codex:gpt-6-luna')), /already has a worker 'coder'/);
  assert.match(await failing(fx.cli('spawn', jobId, 'x', '--model', 'nope:model')), /Unknown adapter/);
  assert.match(await failing(fx.cli('spawn', jobId, 'x', '--model', 'codex:gpt-6-luna', '--peers', 'x')), /peers must be/);
  // spawned workers are part of the finished job
  await fx.cli('close', jobId, '--result', 'Parser built and reviewed.');
  assert.equal(JSON.parse(await fx.cli('wait', jobId, '--quiet')).status, 'succeeded', 'wait after close returns the finished job, not an idle room');
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error)); assert.equal(job.result, 'Parser built and reviewed.');
  assert.deepEqual(job.node_runs.map((n) => [n.id, n.status]), [['coder', 'succeeded'], ['loner', 'succeeded'], ['reviewer', 'succeeded']]);
});

test('Queen room: closing an empty room needs a result', async (t) => {
  const fx = await setup(t);
  const jobId = await openRoom(fx);
  await until(fx, jobId, (job) => job.status === 'running' && job.activity === 'Waiting for the Queen');
  assert.match(await failing(fx.cli('close', jobId)), /give the result yourself/);
  await fx.cli('close', jobId, '--result', 'Nothing was needed.');
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'succeeded'); assert.equal(job.result, 'Nothing was needed.');
});

test('Queen room: a worker asks the Queen, her next message is the answer; unanswered, it carries on', async (t) => {
  const fx = await setup(t, { QUEEN_ROOM_QUEEN_ANSWER_MS: '1500' });
  const jobId = await openRoom(fx);
  await fx.cli('spawn', jobId, 'coder', '--model', 'codex:gpt-6-luna', 'ask-queen first');
  const asked = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.deepEqual(asked.questions.map((q) => [q.worker, q.text]), [['coder', 'Which port?']]);
  assert.deepEqual(asked.working, ['coder'], 'the worker is still in its turn, waiting');
  assert.deepEqual(JSON.parse(await fx.cli('send', jobId, 'coder', 'Port 8080.')), { answered_question: true, worker: 'coder' });
  const done = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.deepEqual(done.reports, [{ worker: 'coder', text: 'coder was told: Port 8080.' }]);
  assert.equal((await fx.turns()).length, 1, 'answering a question does not start a new turn');
  // only the Queen spawns workers and reads her inbox
  assert.match(await fx.cli('send', jobId, 'coder', 'try-spawn now'), /spawn: Workers cannot change Queen[\s\S]*inbox: [\s\S]*Only the Queen can do this/);
  // a question the Queen never answers: the worker is told to continue
  await fx.cli('send', jobId, 'coder', 'ask-queen again', '--no-wait');
  assert.equal(JSON.parse(await fx.cli('wait', jobId, '--quiet')).questions.length, 1);
  const later = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.match(later.reports[0].text, /coder was told: no answer: [\s\S]*has not answered yet/);
  await fx.cli('close', jobId);
  const job = await until(fx, jobId, (j) => !['queued', 'running'].includes(j.status));
  assert.equal(job.status, 'succeeded');
});

test('Queen room: skills per worker, saved workers reused with --from, archive and restore', async (t) => {
  const fx = await setup(t);
  const importSkill = async (id, body) => {
    const dir = path.join(fx.root, 'skill-src', id); await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${id} guidance\n---\n${body}`);
    const imported = await fx.request('/v1/warehouse/skills/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: dir }) });
    assert.equal(imported.response.status, 200, JSON.stringify(imported.body));
    return imported.body.skill.id;
  };
  const short = await importSkill('tdd-short', 'SHORT-BODY: write the test first.');
  const long = await importSkill('style-long', 'LONG-BODY ' + 'Follow the house style. '.repeat(120));
  const jobId = await openRoom(fx);
  const promptOf = async (id, n = -1) => (await fx.turns()).filter((turn) => turn.id === id).at(n).prompt;

  // the Queen picks skills at spawn: a short one is written into the prompt
  const role = path.join(fx.root, 'coder.md'); await writeFile(role, 'You write code test first.');
  const coder = JSON.parse(await fx.cli('spawn', jobId, 'coder', '--model', 'codex:gpt-6-luna', '--instructions-file', role, '--skills', short, 'build', 'it'));
  assert.deepEqual(coder.skills, [short]);
  await fx.cli('wait', jobId, '--quiet');
  assert.match(await promptOf('coder'), /SHORT-BODY: write the test first\./);
  assert.match(await fx.cli('spawn', jobId, 'x', '--model', 'codex:gpt-6-luna', '--skills', 'nope').catch((e) => e.stderr), /'nope' was not found in the warehouse/);

  // she names the worker; a template keeps model, instructions and skills
  const saved = JSON.parse(await fx.cli('workers', 'save', jobId, 'coder', '--as', 'fast-coder', '--description', 'Codex coder, test first'));
  assert.deepEqual([saved.worker.id, saved.worker.named, saved.worker.used, saved.worker.skills], ['fast-coder', true, 1, [short]]);
  const listed = JSON.parse(await fx.cli('workers'));
  assert.deepEqual(listed.workers.map((w) => w.id), ['fast-coder'], 'the unnamed entry became the named one');
  assert.equal(listed.shipped, undefined, 'shipped agents are not listed while the switch is off');

  // --from with +skill adds to the template's skills; a long skill is listed by path
  const second = JSON.parse(await fx.cli('spawn', jobId, 'coder2', '--from', 'fast-coder', '--skills', `+${long}`, 'do', 'slice', '2'));
  assert.deepEqual(second.skills, [short, long]);
  await fx.cli('wait', jobId, '--quiet');
  const p2 = await promptOf('coder2');
  assert.match(p2, /SHORT-BODY/); assert.doesNotMatch(p2, /LONG-BODY/);
  assert.match(p2, /style-long\/SKILL\.md/);

  // skills are fixed at spawn: send takes none
  assert.match(await fx.cli('send', jobId, 'coder', '--skills', long, 'hi').catch((e) => e.stderr), /set when it is spawned/);

  // archived workers leave the listing and cannot be used until restored
  await fx.cli('workers', 'archive', 'fast-coder');
  assert.ok(!JSON.parse(await fx.cli('workers')).workers.some((w) => w.id === 'fast-coder'));
  assert.deepEqual(JSON.parse(await fx.cli('workers', '--archived')).workers.map((w) => w.id), ['fast-coder']);
  assert.match(await fx.cli('spawn', jobId, 'coder3', '--from', 'fast-coder').catch((e) => e.stderr), /archived\. Restore it first/);
  await fx.cli('workers', 'restore', 'fast-coder');
  assert.equal(JSON.parse(await fx.cli('spawn', jobId, 'coder3', '--from', 'fast-coder')).state, 'asleep');

  // a closed job counts as ok for the saved workers that took part
  await fx.cli('close', jobId, '--result', 'Done.');
  await until(fx, jobId, (j) => j.status === 'succeeded');
  const record = JSON.parse(await fx.cli('workers', 'show', 'fast-coder')).worker;
  // coder and coder3 (coder2 added a skill, so it is a setup of its own)
  assert.equal(record.used, 2); assert.equal(record.ok, 1);

  // the shipped-templates switch is the user's
  assert.deepEqual(JSON.parse(await fx.cli('settings', 'shipped-templates')), { shipped_templates: 'off' });
  await fx.cli('settings', 'shipped-templates', 'on');
  assert.ok(JSON.parse(await fx.cli('workers')).shipped.some((a) => a.id === 'coder'));
});

test('room: Codex hook trust edits only its own config table', async () => {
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

test('Queen tools: per-turn diffs, allowed paths, verification, forward, resume and the close summary', async (t) => {
  const fx = await setup(t);
  const git = (...a) => run('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: fx.project });
  await git('init', '-q'); await writeFile(path.join(fx.project, 'README.md'), 'hi\n'); await git('add', '.'); await git('commit', '-qm', 'init');
  const jobId = await openRoom(fx);
  // peers may name a worker that does not exist yet
  const a = JSON.parse(await fx.cli('spawn', jobId, 'coder', '--model', 'codex:gpt-6-luna', '--name', 'Coder', '--peers', 'reviewer', '--paths', 'src/', 'write src/a.js'));
  assert.deepEqual([a.name, a.pending_peers, a.paths], ['Coder', ['reviewer'], ['src/']]);
  const first = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.equal(first.reports[0].text, 'coder wrote src/a.js');
  assert.deepEqual([first.reports[0].changes.files, first.reports[0].changes.paths, first.reports[0].changes.outside_paths], [1, ['src/a.js'], undefined]);
  assert.match((await fx.turns())[0].prompt, /## Files you may change[\s\S]*`src\/`/);
  // a change outside the allowed paths is reported to the Queen
  assert.match(await fx.cli('send', jobId, 'coder', 'write notes.txt'), /coder wrote notes\.txt[\s\S]*\[Queen service\][\s\S]*OUTSIDE ALLOWED PATHS \(src\/\): notes\.txt/);
  const diff = await fx.cli('diff', jobId, 'coder');
  assert.match(diff, /### coder turn 1[\s\S]*src\/a\.js[\s\S]*\+x/); assert.match(diff, /### coder turn 2[\s\S]*Outside its allowed paths: notes\.txt/);
  assert.match(await fx.cli('diff', jobId, 'coder', '--turn', '1', '--stat'), /src\/a\.js \| 1 \+/);
  assert.equal((await run('git', ['status', '--porcelain'], { cwd: fx.project })).stdout.split('\n').filter(Boolean).sort().join(','), '?? notes.txt,?? src/', 'snapshots write nothing into the project');
  // verification runs after each report and is attached to it
  await fx.cli('verify', jobId, 'set', 'test -f src/a.js', 'echo checked-ok');
  assert.match(await fx.cli('send', jobId, 'coder', 'write src/b.js'), /Verification passed[\s\S]*checked-ok/);
  await fx.cli('verify', jobId, 'set', 'echo broken; exit 3');
  await fx.cli('send', jobId, 'coder', 'write src/c.js', '--no-wait');
  const verified = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.deepEqual([verified.reports[0].verify.passed, verified.reports[0].verify.commands[0].exit], [false, 3]);
  assert.match(verified.reports[0].verify.tail, /broken/);
  assert.match(await fx.cli('verify', jobId, 'run').then(() => assert.fail('a failing verification exits 1'), (e) => e.stdout), /"passed":false/);
  await fx.cli('verify', jobId, 'clear');
  // the reviewer joins later: the coder (which already worked) is told it may contact it
  await fx.cli('spawn', jobId, 'reviewer', '--model', 'codex:gpt-6-luna', '--name', 'Reviewer');
  // forward: the coder's latest report, word for word, with a note
  assert.match(await fx.cli('forward', jobId, 'coder', 'reviewer', '--note', 'check it'), /Reviewer finding/);
  const reviewerPrompt = (await fx.turns()).filter((x) => x.id === 'reviewer').at(-1).prompt;
  assert.match(reviewerPrompt, /\[Forwarded by the Queen: coder's report\]\n\ncoder wrote src\/c\.js\n\n\[Note from the Queen\]: check it/);
  await fx.cli('send', jobId, 'coder', 'write src/d.js');
  assert.match((await fx.turns()).filter((x) => x.id === 'coder').at(-1).prompt, /reviewer \(Reviewer\) joined the job, and you may contact it/);
  // resume: the open job, its workers and their state
  const resumed = JSON.parse(await fx.cli('resume'));
  const open = resumed.open.find((j) => j.job_id === jobId);
  assert.equal(open.title, 'Build the thing.');
  assert.deepEqual(open.workers.map((w) => [w.id, w.state]), [['coder', 'reported'], ['reviewer', 'reported']]);
  assert.ok(open.workers[0].work_tokens > 0);
  // close prints how it ended and the tokens per worker; saved workers keep the average
  const closed = JSON.parse(await fx.cli('close', jobId, '--result', 'Done.'));
  assert.equal(closed.status, 'succeeded');
  assert.deepEqual(closed.workers.map((w) => [w.id, w.work_tokens, w.turns]), [['coder', 3250, 5], ['reviewer', 650, 1]]);
  assert.equal(closed.work_tokens, 3900);
  const saved = JSON.parse(await fx.cli('workers')).workers;
  assert.ok(saved.every((w) => w.avg_work_tokens > 0), JSON.stringify(saved));
});

test('Queen tools: quota errors, startup retry, keep, skipped and file-changing verification, brief wait, report, spawn cost', async (t) => {
  const fx = await setup(t, { QUEEN_LED_HOLD_TIMEOUT_MS: '1500', QUEEN_ROOM_RETRY_DELAY_MS: '0' });
  const git = (...a) => run('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: fx.project });
  await git('init', '-q'); await writeFile(path.join(fx.project, 'README.md'), 'hi\n'); await git('add', '.'); await git('commit', '-qm', 'init');
  const jobId = await openRoom(fx);
  await fx.cli('spawn', jobId, 'coder', '--model', 'codex:gpt-6-luna', '--name', 'Coder');
  await fx.cli('spawn', jobId, 'reviewer', '--model', 'codex:gpt-6-luna', '--name', 'Reviewer', '--instructions-file', path.join(repoRoot, 'README.md'));
  // a worker that dies at startup, before any session or tokens, is started again once
  const flaky = await fx.cli('send', jobId, 'coder', 'flaky-start');
  assert.match(flaky, /Started again once after: .*exited/);
  // a quota error is structured, says when it resets, and keeps the job open past the idle limit
  await fx.cli('send', jobId, 'coder', 'quota-fail', '--no-wait');
  const quota = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.equal(quota.errors[0].error.category, 'quota_exhausted');
  const resets = Date.parse(quota.errors[0].error.resets_at) - Date.now();
  assert.ok(resets > 72 * 60_000 && resets < 74 * 60_000, quota.errors[0].error.resets_at);
  assert.ok(Date.parse(quota.errors[0].error.kept_until) > Date.parse(quota.errors[0].error.resets_at));
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal((await fx.request(`/v1/jobs/${jobId}`)).body.status, 'running', 'a quota wait does not close the job');
  // verification: per-command summaries, skipped after a turn that changed nothing, and edits made by the checks are reported
  await fx.cli('verify', jobId, 'set', 'printf "ok\\n12 passed, 1 skipped in 0.1s\\n"', 'echo shot > artifacts.png');
  const wrote = await fx.cli('send', jobId, 'coder', 'write src/a.js');
  assert.match(wrote, /Verification passed: .*-> 0 \(12 passed, 1 skipped in 0\.1s\)/);
  assert.match(wrote, /VERIFICATION CHANGED FILES \(1\): artifacts\.png/);
  assert.match(await fx.cli('send', jobId, 'reviewer', 'check parse()'), /Verification skipped: no files changed this turn/);
  // wait --brief: one readable line per item, with the end of the report
  await fx.cli('send', jobId, 'coder', 'write src/b.js', '--no-wait');
  const brief = await fx.cli('wait', jobId, '--brief');
  assert.match(brief, /^job \S+ running/);
  assert.match(brief, /REPORT coder · 1 file\(s\): src\/b\.js · verify PASS: .*\(12 passed, 1 skipped in 0\.1s\)/);
  assert.match(brief, /\n {4}coder wrote src\/b\.js/);
  // report: the latest report again
  assert.equal(await fx.cli('report', jobId, 'coder'), 'coder wrote src/b.js');
  // keep: an idle job stays open past the idle limit for the time asked
  await fx.cli('verify', jobId, 'clear');
  const kept = JSON.parse(await fx.cli('keep', jobId, '--for', '1m'));
  assert.ok(Date.parse(kept.kept_until) > Date.now() + 50_000);
  await fx.cli('close', jobId, '--result', 'Done.');
  // reuse: spawn --from by the saved worker's name shows its record and cost
  const next = await openRoom(fx);
  const reused = JSON.parse(await fx.cli('spawn', next, 'coder2', '--from', 'Coder'));
  assert.equal(reused.saved_name, 'Coder'); assert.ok(reused.saved_avg_work_tokens > 0, JSON.stringify(reused));
  const listed = JSON.parse(await fx.cli('workers')).workers;
  assert.ok(listed.some((w) => w.name === 'Coder'));
  await fx.cli('close', next, '--result', 'Nothing.');
});

test('Queen tools: an ISO quota reset time survives scrubbing, and wait is not idle during a startup retry', async (t) => {
  const fx = await setup(t, { QUEEN_ROOM_RETRY_DELAY_MS: '1500' });
  const jobId = await openRoom(fx);
  await fx.cli('spawn', jobId, 'coder', '--model', 'codex:gpt-6-luna', 'quota-iso');
  const quota = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  assert.equal(quota.errors[0].error.resets_at, '2031-01-02T10:00:00.000Z');
  assert.equal(quota.errors[0].error.kept_until, '2031-01-02T10:15:00.000Z');
  // the first attempt dies at once; during the 1.5s pause before the retry the worker still counts as working
  await fx.cli('send', jobId, 'coder', 'flaky-start', '--no-wait');
  const waited = JSON.parse(await fx.cli('wait', jobId, '--quiet'));
  // wait does not return early with an empty, idle inbox: it returns with the retried report
  assert.equal(waited.reports.length, 1, JSON.stringify(waited));
  assert.equal(waited.reports[0].retried_after.length > 0, true);
  await fx.cli('close', jobId, '--result', 'Done.');
});
