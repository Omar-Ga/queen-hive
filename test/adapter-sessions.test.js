import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listAdapterModels, runAdapterWorker } from '../src/adapters/registry.js';
import { agyWorkerEnv } from '../src/adapters/agy.js';

const result = { status: 'completed', result: 'Verified.', handoff: 'Ready.' };
const ids = {
  codex: (id) => ({ type: 'thread.started', thread_id: id }),
  agy: (id) => ({ event: 'start', conversation_id: id }),
  opencode: (id) => ({ type: 'step_start', sessionID: id, part: { type: 'step-start', sessionID: id } }),
  claude: (id) => ({ type: 'system', subtype: 'init', session_id: id }),
};
const claudeResult = (text, extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: text, permission_denials: [], ...extra });
const finals = {
  codex: { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: JSON.stringify(result) } },
  agy: { event: 'result', result: { result: { status: 'SUCCESS', structured_output: result } } },
  opencode: { type: 'text', part: { type: 'text', text: JSON.stringify(result), time: { end: 1 } } },
  claude: claudeResult(JSON.stringify(result), { structured_output: result }),
};

async function fixture(t, type, events, extra = '', tail = '') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = path.join(root, 'fake.mjs');
  await writeFile(command, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('opencode v2.0.19'); process.exit(0); }
${extra}
writeFileSync(${JSON.stringify(path.join(root, 'args.json'))}, JSON.stringify(args));
for await (const chunk of process.stdin) {}
for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
${tail}
`, { mode: 0o755 });
  const sessions = [];
  return {
    sessions,
    args: async () => JSON.parse(await readFile(path.join(root, 'args.json'), 'utf8')),
    run: (options = {}) => runAdapterWorker(type, {
      command, cwd: root, model: type === 'opencode' ? 'test/model' : 'model',
      prompt: 'Do the work.', schemaPath: '/dev/null', timeoutMs: 2000, timeoutLabel: '2s',
      onSession: (value) => sessions.push(value),
      ...options,
    }),
  };
}

for (const type of Object.keys(ids)) {
  const prose = 'Finished reviewing.\n```json\n{"status":"completed"}\n```';
  const proseFinal = type === 'agy'
    ? { event: 'result', result: { result: { status: 'SUCCESS', response: prose } } }
    : type === 'codex' ? { type: 'item.completed', item: { type: 'agent_message', text: prose } }
    : type === 'claude' ? claudeResult(prose)
    : { type: 'text', part: { type: 'text', text: prose, time: { end: 1 } } };
  test(`${type} uses CLI completion with ordinary final prose and no assistant schema`, async (t) => {
    const fx = await fixture(t, type, [ids[type]('session-one'), proseFinal]);
    const report = { status: 'completed', result: 'Canonical CLI report.', handoff: 'Ready.', loop: { decision: 'complete', evidence: 'Verified.' } };
    assert.deepEqual(await fx.run({ getRecordedResult: () => report }), report);
    const args = await fx.args();
    assert.ok(!args.includes('--json-schema') && !args.includes('--output-schema'));
    await assert.rejects(fx.run(), /JSON|contract|status/);
  });

  test(`${type} native failures and session mismatch override staged completion`, async (t) => {
    const getRecordedResult = () => result;
    const nativeError = type === 'agy'
      ? { event: 'result', result: { result: { status: 'ERROR' } } }
      : type === 'claude' ? claudeResult('API Error: 529 Overloaded', { is_error: true })
      : type === 'codex' ? { type: 'turn.failed', error: { message: 'Provider failed.' } }
      : { type: 'error', error: 'Provider failed.' };
    const failed = await fixture(t, type, [ids[type]('session-one'), type === 'claude' ? nativeError : proseFinal, ...(type === 'claude' ? [] : [nativeError])]);
    await assert.rejects(failed.run({ getRecordedResult }), /ERROR|reported an error/);
    const nonzero = await fixture(t, type, [ids[type]('session-one'), proseFinal], '', 'process.exit(19);');
    await assert.rejects(nonzero.run({ getRecordedResult }), /code 19/);
    const mismatch = await fixture(t, type, [ids[type]('wrong-session'), proseFinal]);
    await assert.rejects(mismatch.run({ getRecordedResult, resumeSessionId: 'session-one' }), (error) => error.code === 'session_mismatch');
    const timeout = await fixture(t, type, [ids[type]('session-one'), proseFinal], '', 'await new Promise((resolve) => setTimeout(resolve, 60000));');
    await assert.rejects(timeout.run({ getRecordedResult, timeoutMs: 150 }), /time limit/);
  });

  test(`${type} blocked and conflicting structured decisions remain failures`, async (t) => {
    const report = { ...result, loop: { decision: 'complete', evidence: 'CLI evidence.' } };
    const workerFinal = (candidate) => type === 'agy'
      ? { event: 'result', result: { result: { status: 'SUCCESS', structured_output: candidate } } }
      : type === 'codex' ? { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(candidate) } }
      : type === 'claude' ? claudeResult(JSON.stringify(candidate))
      : { type: 'text', part: { type: 'text', text: JSON.stringify(candidate), time: { end: 1 } } };
    const blocked = await fixture(t, type, [ids[type]('session-one'), workerFinal({ ...result, status: 'blocked' })]);
    assert.equal((await blocked.run({ getRecordedResult: () => report })).status, 'blocked');
    const conflicting = await fixture(t, type, [ids[type]('session-one'), workerFinal({ ...result, loop: { decision: 'repeat', feedback: 'Repair.' } })]);
    await assert.rejects(conflicting.run({ getRecordedResult: () => report }), /conflicting/);
    const duplicate = await fixture(t, type, [ids[type]('session-one'), workerFinal({ ...result, loop: { decision: 'complete', evidence: 'Shorter final prose.' } })]);
    assert.deepEqual(await duplicate.run({ getRecordedResult: () => report }), report);
  });

  test(`${type} reports native identity and resumes the exact session`, async (t) => {
    const fx = await fixture(t, type, [ids[type]('session-one'), finals[type]]);
    await fx.run({ resumeSessionId: 'session-one', ...(type === 'agy' ? { effort: 'high' } : {}) });
    assert.deepEqual(fx.sessions, [{ sessionId: 'session-one' }]);
    const args = await fx.args();
    if (type === 'codex') {
      assert.ok(args.includes('resume'));
      assert.ok(args.indexOf('--sandbox') < args.indexOf('resume'));
      assert.deepEqual(args.slice(-2), ['session-one', '-']);
      assert.ok(args.includes('--output-schema'));
    } else {
      assert.equal(args[args.indexOf({ agy: '--conversation', opencode: '--session', claude: '--resume' }[type]) + 1], 'session-one');
    }
    if (type === 'claude') assert.ok(args.includes('--json-schema'));
    assert.ok(!args.includes('--last') && !args.includes('--continue') && !args.includes('--fork'));
    if (type === 'agy') {
      assert.ok(!args.includes('--new-project'));
      assert.ok(!args.includes('--effort'), 'legacy AGY effort must not override the selected model on resume');
    }
  });

  test(`${type} rejects missing or replaced resume identities without fallback`, async (t) => {
    for (const events of [[finals[type]], [ids[type]('other-session'), finals[type]], [ids[type]('session-one'), ids[type]('other-session'), finals[type]]]) {
      const fx = await fixture(t, type, events);
      await assert.rejects(fx.run({ resumeSessionId: 'session-one' }), (error) => ['session_unavailable', 'session_mismatch'].includes(error.code));
      assert.ok(fx.sessions.every(({ sessionId }) => sessionId === 'session-one'));
    }
  });
}

test('AGY adapter captures session id, streams transcript, and resumes with --conversation', async (t) => {
  const events = [
    ids.agy('conv-123'),
    {
      event: 'step_update',
      step_update: {
        step_index: 0,
        step_type: 'tool',
        state: 'DONE',
        tool_name: 'read_file',
        tool_info: { name: 'read_file', parameters: { path: 'test.txt' }, output: 'data' },
      },
    },
    finals.agy,
  ];
  const fx = await fixture(t, 'agy', events);
  const activities = [];
  await fx.run({
    resumeSessionId: 'conv-123',
    env: { QUEEN_JOB_DIR: '/tmp/queen-job-test' },
    onActivity: (act) => activities.push(act),
  });
  assert.deepEqual(fx.sessions, [{ sessionId: 'conv-123' }]);
  const args = await fx.args();
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(args.includes('--add-dir'));
  assert.equal(args[args.indexOf('--add-dir') + 1], '/tmp/queen-job-test');
  assert.ok(args.includes('--conversation'));
  assert.equal(args[args.indexOf('--conversation') + 1], 'conv-123');
  assert.ok(activities.some((act) => act.kind === 'tool' && act.tool === 'read_file'));
});

test('agyWorkerEnv strips host Antigravity env vars and paths', () => {
  const dirty = {
    ANTIGRAVITY_CONVERSATION_ID: 'c1',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf1',
    ANTIGRAVITY_PROJECT_ID: 'p1',
    AGY_BROWSER_WS_URL: 'ws://localhost',
    CHROME_DEVTOOLS_MCP_JS: '/path/to/mcp.js',
    LD_LIBRARY_PATH: '/usr/lib:/home/omar/.gemini/antigravity/lib:/usr/local/lib',
    GSETTINGS_SCHEMA_DIR: '/home/omar/.gemini/antigravity/schemas:/usr/share/glib-2.0/schemas',
    OTHER_VAR: 'keep_me',
  };
  const clean = agyWorkerEnv(dirty);
  assert.equal(clean.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(clean.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(clean.ANTIGRAVITY_PROJECT_ID, undefined);
  assert.equal(clean.AGY_BROWSER_WS_URL, undefined);
  assert.equal(clean.CHROME_DEVTOOLS_MCP_JS, undefined);
  assert.equal(clean.LD_LIBRARY_PATH, '/usr/lib:/usr/local/lib');
  assert.equal(clean.GSETTINGS_SCHEMA_DIR, '/usr/share/glib-2.0/schemas');
  assert.equal(clean.OTHER_VAR, 'keep_me');
});

test('AGY flushes streaming assistant message immediately on DONE without text_delta', async (t) => {
  const transcripts = [];
  const events = [
    ids.agy('agy-stream'),
    { event: 'step_update', step_update: { step_index: 1, state: 'GENERATING', text_delta: 'Hello ' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'GENERATING', text_delta: 'world!' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE' } },
    finals.agy,
  ];
  const fx = await fixture(t, 'agy', events);
  await fx.run({ onTranscript: (tr) => transcripts.push(tr) });
  assert.ok(transcripts.some((tr) => tr.kind === 'message' && tr.role === 'assistant' && tr.content === 'Hello world!'));
});

test('AGY fresh calls ignore legacy effort and preserve the selected model', async (t) => {
  const fx = await fixture(t, 'agy', [ids.agy('agy-one'), finals.agy]);
  await fx.run({ model: 'gemini-3.8-flash-high', effort: 'low' });
  const args = await fx.args();
  assert.ok(!args.includes('--new-project'));
  assert.ok(!args.includes('--effort'));
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-3.8-flash-high');
});

test('worker-authored session fields do not establish native identity', async (t) => {
  const authored = { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: JSON.stringify({ ...result, thread_id: 'invented' }), thread_id: 'invented' } };
  const fx = await fixture(t, 'codex', [authored, { type: 'turn.completed', thread_id: 'invented' }]);
  await assert.rejects(fx.run({ resumeSessionId: 'invented' }), (error) => error.code === 'session_unavailable');
  assert.deepEqual(fx.sessions, []);
});

test('Claude Code respects effort flag and fails on denied actions', async (t) => {
  const fx = await fixture(t, 'claude', [ids.claude('claude-one'), finals.claude]);
  await fx.run({ resumeSessionId: 'claude-one', effort: 'high' });
  const args = await fx.args();
  assert.equal(args[args.indexOf('--effort') + 1], 'high');

  const auto = await fixture(t, 'claude', [ids.claude('claude-two'), finals.claude]);
  await auto.run({ effort: '' });
  assert.ok(!(await auto.args()).includes('--effort'), 'unset effort leaves the choice to Claude Code');

  const denied = await fixture(t, 'claude', [ids.claude('claude-three'), { ...finals.claude, permission_denials: [{ tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: {} }] }]);
  await assert.rejects(denied.run(), /denied actions: Bash/);
});

test('Claude Code model listing reports a signed-out CLI', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-claude-auth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = path.join(root, 'claude.mjs');
  await writeFile(command, `#!/usr/bin/env node
console.log(JSON.stringify({ loggedIn: process.env.SIGNED_IN === '1', authMethod: 'none' }));
process.exit(process.env.SIGNED_IN === '1' ? 0 : 1);
`, { mode: 0o755 });
  await assert.rejects(listAdapterModels('claude', { command }), /not signed in/);
  process.env.SIGNED_IN = '1';
  t.after(() => { delete process.env.SIGNED_IN; });
  assert.ok((await listAdapterModels('claude', { command })).some((model) => model.id === 'sonnet'));
});
