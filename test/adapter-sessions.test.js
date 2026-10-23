import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listAdapterModels, runAdapterWorker } from '../src/adapters/registry.js';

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
if (args[0] === 'session' && args[1] === 'export') process.exit(1);
writeFileSync(${JSON.stringify(path.join(root, 'args.json'))}, JSON.stringify(args));
for await (const chunk of process.stdin) {}
for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
${tail}
`, { mode: 0o755 });
  const sessions = [], usage = [];
  return {
    sessions, usage,
    args: async () => JSON.parse(await readFile(path.join(root, 'args.json'), 'utf8')),
    run: (options = {}) => runAdapterWorker(type, {
      command, cwd: root, model: type === 'opencode' ? 'test/model' : 'model',
      prompt: 'Do the work.', schemaPath: '/dev/null', timeoutMs: 2000, timeoutLabel: '2s',
      onSession: (value) => sessions.push(value), onUsage: (value) => usage.push(value),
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

  test(`${type} reports native identity without usage and resumes the exact session`, async (t) => {
    const fx = await fixture(t, type, [ids[type]('session-one'), finals[type]]);
    await fx.run({ resumeSessionId: 'session-one', ...(type === 'agy' ? { effort: 'high' } : {}) });
    assert.deepEqual(fx.sessions, [{ sessionId: 'session-one' }]);
    assert.equal(fx.usage.length, 0);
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

test('AGY fresh calls ignore legacy effort, preserve the selected model, and report invocation usage', async (t) => {
  const counters = { input_tokens: 10, output_tokens: 3, thinking_tokens: 2, cache_read_tokens: 4, cache_write_tokens: 1 };
  const fx = await fixture(t, 'agy', [ids.agy('agy-one'), { event: 'step_update', step_update: { id: 'step-one', usage: counters } }, { ...finals.agy, usage: counters }]);
  await fx.run({ model: 'gemini-3.8-flash-high', effort: 'low' });
  const args = await fx.args();
  assert.ok(!args.includes('--new-project'));
  assert.ok(!args.includes('--effort'));
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-3.8-flash-high');
  assert.equal(fx.usage[0].accounting_scope, 'execution');
  assert.equal(fx.usage[0].input_tokens, 14);
  assert.equal(fx.usage[0].output_tokens, 3);
  assert.equal(fx.usage[0].cache_write_tokens, 1);
});

test('Codex bills the turn.completed usage of this invocation, also when resumed', async (t) => {
  // Captured from codex-cli 0.159.2: a resumed turn reports only its own requests.
  const usage = { input_tokens: 65987, cached_input_tokens: 48896, cache_write_input_tokens: 0, output_tokens: 69, reasoning_output_tokens: 4 };
  const fx = await fixture(t, 'codex', [ids.codex('codex-one'), { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: "/usr/bin/bash -lc 'pwd'", aggregated_output: '/project', exit_code: 0, status: 'completed' } },
    finals.codex, { type: 'turn.completed', usage },
  ]);
  await fx.run({ resumeSessionId: 'codex-one' });
  assert.equal(fx.usage.length, 1);
  assert.equal(fx.usage[0].accounting_scope, 'execution');
  assert.equal(fx.usage[0].input_tokens, 65987);
  assert.equal(fx.usage[0].cache_read_tokens, 48896);
  assert.equal(fx.usage[0].reasoning_tokens, 4);
  assert.equal(fx.usage[0].complete, true);
});

test('OpenCode resumed exports bill only new assistant messages', async (t) => {
  const extra = `if (args[0] === 'session' && args[1] === 'export') {
    const counter = new URL('./export-count', import.meta.url);
    let count = 0; try { count = Number(readFileSync(counter, 'utf8')); } catch {}
    writeFileSync(counter, String(count + 1));
    const message = (id, input) => ({ id, type: 'assistant', model: { id: 'model', providerID: 'test' }, tokens: { input, output: 2, reasoning: 1, cache: { read: 0, write: 0 } } });
    console.log(JSON.stringify({ info: { id: 'oc-one' }, messages: count === 0 ? [message('old', 100)] : [message('old', 100), message('new', 7)] }));
    process.exit(0);
  }`;
  const fx = await fixture(t, 'opencode', [ids.opencode('oc-one'), finals.opencode], extra);
  await fx.run({ resumeSessionId: 'oc-one' });
  assert.equal(fx.usage[0].accounting_scope, 'execution');
  assert.equal(fx.usage[0].input_tokens, 7);
  assert.equal(fx.usage[0].output_tokens, 3);
});

test('OpenCode missing export baseline retains unknown usage', async (t) => {
  const extra = `if (args[0] === 'session' && args[1] === 'export') {
    const counter = new URL('./export-count', import.meta.url);
    let count = 0; try { count = Number(readFileSync(counter, 'utf8')); } catch {}
    writeFileSync(counter, String(count + 1));
    if (!count) process.exit(1);
    console.log(JSON.stringify({ info: { id: 'oc-one' }, messages: [] })); process.exit(0);
  }`;
  const fx = await fixture(t, 'opencode', [ids.opencode('oc-one'), finals.opencode], extra);
  await fx.run({ resumeSessionId: 'oc-one' });
  assert.equal(fx.usage[0].accounting_scope, 'unknown');
  assert.equal(fx.usage[0].input_tokens, undefined);
});

test('OpenCode falls back to step_finish tokens when the session export is unavailable', async (t) => {
  const step = (id, tokens) => ({ type: 'step_finish', sessionID: 'oc-one', part: { id, type: 'step-finish', reason: 'tool-calls', cost: 0, tokens } });
  const fx = await fixture(t, 'opencode', [ids.opencode('oc-one'), step('prt_1', { input: 20, output: 3, reasoning: 2, cache: { read: 5, write: 0 } }), ids.opencode('oc-one'), finals.opencode]);
  await fx.run();
  const args = await fx.args();
  assert.deepEqual(args.slice(0, 3), ['run', '--standalone', '--model']);
  assert.equal(fx.usage.length, 1);
  assert.equal(fx.usage[0].source, 'opencode-json-event');
  assert.equal(fx.usage[0].accounting_scope, 'unknown');
  assert.equal(fx.usage[0].input_tokens, 25);
  assert.equal(fx.usage[0].output_tokens, 5);
  assert.equal(fx.usage[0].complete, false);
});

test('resumed Codex preserves current invocation usage when canceled', async (t) => {
  const fx = await fixture(t, 'codex', [ids.codex('codex-one'),
    { type: 'turn.completed', usage: { input_tokens: 9, output_tokens: 3 } },
  ], '', 'await new Promise((resolve) => setTimeout(resolve, 60000));');
  await assert.rejects(fx.run({ resumeSessionId: 'codex-one', timeoutMs: 100 }), /time limit/);
  assert.deepEqual(fx.sessions, [{ sessionId: 'codex-one' }]);
  assert.equal(fx.usage[0].accounting_scope, 'execution');
  assert.equal(fx.usage[0].input_tokens, 9);
});

test('worker-authored session fields do not establish native identity', async (t) => {
  const authored = { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: JSON.stringify({ ...result, thread_id: 'invented' }), thread_id: 'invented' } };
  const fx = await fixture(t, 'codex', [authored, { type: 'turn.completed', usage: { input_tokens: 8, output_tokens: 2 }, thread_id: 'invented' }]);
  await assert.rejects(fx.run({ resumeSessionId: 'invented' }), (error) => error.code === 'session_unavailable');
  assert.deepEqual(fx.sessions, []);
});

test('replaced session identity makes all invocation counters untrusted diagnostics', async (t) => {
  for (const type of Object.keys(ids)) {
    const counters = { input_tokens: 10, output_tokens: 3, thinking_tokens: 2, cache_read_tokens: 4, cache_write_tokens: 1 };
    const events = [ids[type]('expected-session'), ids[type]('replacement-session')];
    if (type === 'agy') events.push({ event: 'step_update', step_update: { id: 'one', usage: counters } }, { ...finals.agy, usage: counters });
    else if (type === 'codex') events.push(finals.codex, { type: 'turn.completed', usage: counters });
    else if (type === 'claude') events.push({ ...finals.claude, session_id: 'replacement-session', usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 1 } });
    else events.push({ type: 'step_finish', sessionID: 'replacement-session', part: { type: 'step-finish', tokens: { input: 6, output: 1, reasoning: 2, cache: { read: 4, write: 0 } } } }, finals.opencode);
    const fx = await fixture(t, type, events);
    await assert.rejects(fx.run({ resumeSessionId: 'expected-session' }), (error) => error.code === 'session_mismatch');
    assert.ok(fx.usage.length, `expected retained ${type} usage diagnostics`);
    assert.ok(fx.usage.every((value) => value.accounting_scope === 'unknown' && value.identity_consistent === false && value.trusted === false));
    assert.deepEqual(fx.sessions, [{ sessionId: 'expected-session' }]);
  }
});

test('Claude Code bills the result usage of this invocation and fails on denied actions', async (t) => {
  const usage = { input_tokens: 2, cache_creation_input_tokens: 47, cache_read_input_tokens: 34773, output_tokens: 4, output_tokens_details: { thinking_tokens: 1 } };
  const fx = await fixture(t, 'claude', [ids.claude('claude-one'), { ...finals.claude, session_id: 'claude-one', usage, total_cost_usd: 0.0037 }]);
  await fx.run({ resumeSessionId: 'claude-one', effort: 'high' });
  const args = await fx.args();
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  assert.equal(fx.usage.length, 1);
  assert.equal(fx.usage[0].accounting_scope, 'execution');
  assert.equal(fx.usage[0].input_tokens, 34822);
  assert.equal(fx.usage[0].cache_write_tokens, 47);
  assert.equal(fx.usage[0].reasoning_tokens, 1);
  assert.equal(fx.usage[0].provider_cost_usd, 0.0037);
  assert.equal(fx.usage[0].complete, true);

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
