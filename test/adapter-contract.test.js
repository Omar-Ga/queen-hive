import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  const root = await mkdtemp(path.join(os.tmpdir(), 'queen-adapter-'));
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
if (process.env.AGY_FAIL) process.exit(19);
if (process.env.AGY_ERROR_RESULT) {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection: model ' + process.argv[process.argv.indexOf('--model') + 1] + ' is not recognized\\nAvailable models:\\n  Gemini 3.8 Flash (Low)' } }));
  process.exit(1);
}
if (process.env.AGY_USAGE_BEFORE_HANG) {
  const usage = { input_tokens: 19, output_tokens: 6, thinking_tokens: 2, cache_read_tokens: 4, total_tokens: 25 };
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 0, usage } }));
  console.log(JSON.stringify({ event: 'result', usage, result: { result: { status: 'SUCCESS', structured_output: { status: 'completed', result: 'partial', handoff: 'partial' } } } }));
}
if (process.env.AGY_HANG || process.env.AGY_USAGE_BEFORE_HANG) { await new Promise((resolve) => setTimeout(resolve, 60_000)); process.exit(0); }
if (process.env.AGY_MALFORMED) { console.log('this is not stream-json {{{'); process.exit(0); }
// Real AGY shapes: a finished tool step, then the reply streamed as text_delta pieces.
console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.5, tool_info: { name: 'run_command', parameters: { CommandLine: 'node -v' }, output: 'v26.10.0' } } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Checked the ' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'version.' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 0, message: 'working', ...(process.env.AGY_USAGE ? { usage: { input_tokens: 123, output_tokens: 45, thinking_tokens: 5, cache_read_tokens: 25, total_tokens: 168 } } : {}) } }));
const blocked = Boolean(process.env.AGY_BLOCKED);
const result = {
  status: blocked ? 'blocked' : 'completed',
  result: blocked ? 'AGY blocker reported.' : 'AGY task verified.',
  handoff: 'AGY-HANDOFF-PAYLOAD',
};
console.log(JSON.stringify({ event: 'result', ...(process.env.AGY_USAGE ? { usage: { input_tokens: 123, output_tokens: 45, thinking_tokens: 5, cache_read_tokens: 25, total_tokens: 168 } } : {}), result: { result: { status: 'SUCCESS', denied_actions: [], structured_output: result } } }));
`;

  const codex = `#!/usr/bin/env node
if (process.argv.includes('debug') && process.argv.includes('models')) {
  console.log(JSON.stringify({ models: [
    { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }] },
    { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', visibility: 'list', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] },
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
if (process.env.CODER_MALFORMED) { console.log('not-json-at-all {{{'); process.exit(0); }
emit({ type: 'thread.started', thread_id: thread });
emit({ type: 'turn.started' });
if (process.env.CODER_USAGE_BEFORE_HANG) emit({ type: 'turn.completed', usage: { input_tokens: 29, cached_input_tokens: 7, cache_write_input_tokens: 2, output_tokens: 11, reasoning_output_tokens: 0 } });
if (process.env.CODER_HANG || process.env.CODER_USAGE_BEFORE_HANG) { await new Promise((resolve) => setTimeout(resolve, 60_000)); process.exit(0); }
if (process.env.CODER_STREAM) item({ type: 'command_execution', command: "/usr/bin/bash -lc 'pwd'", aggregated_output: '/project', exit_code: 0, status: 'completed' });
if (process.env.CODER_LARGE_STREAM) item({ type: 'command_execution', command: "/usr/bin/bash -lc 'cat large.txt'", aggregated_output: 'large-output '.repeat(12_000), exit_code: 0, status: 'completed' });
if (process.env.CODER_FAIL) process.exit(17);
if (process.env.CODER_TURN_FAILED) {
  const providerError = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: "The 'gpt-6-nonexistent' model is not supported." } });
  emit({ type: 'error', message: providerError });
  emit({ type: 'turn.failed', error: { message: providerError } });
  process.exit(1);
}
process.stderr.write('codex progress\\n');
const blocked = Boolean(process.env.CODER_BLOCKED);
const result = {
  status: blocked ? 'blocked' : 'completed',
  result: blocked ? 'Codex blocker reported.' : 'Codex task verified.',
  handoff: 'CODEX-HANDOFF-PAYLOAD',
};
if (process.env.CODER_STREAM) item({ type: 'reasoning', text: 'Checking the folder first.' });
item({ type: 'agent_message', text: JSON.stringify(result) });
emit({ type: 'turn.completed', ...(process.env.CODER_USAGE ? { usage: { input_tokens: 7, cached_input_tokens: 3, cache_write_input_tokens: 0, output_tokens: 8, reasoning_output_tokens: 2 } } : {}) });
`;

// Real OpenCode 2.0.19 shapes: \`run --standalone --format json\` emits step_start /
// reasoning / text / tool_use / step_finish (part.tokens) / error ({ type, message });
// \`session export --standalone <id>\` returns { info: { id }, messages: [{ id, type, model, tokens }] }.
const opencode = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const sessionId = 'ses_contract';
if (process.argv[2] === '--version') { console.log('opencode v2.0.19'); process.exit(0); }
if (process.argv[2] === 'session' && process.argv[3] === 'export') {
  const id = process.argv.at(-1);
  appendFileSync(process.env.CAPTURE_DIR + '/exported-sessions.txt', id + '\\n');
  console.log(JSON.stringify({ info: { id, projectID: 'global' }, messages: [
    { id: 'msg_user', type: 'user', text: 'Do.', files: [] },
    ...(process.env.OPENCODE_USAGE || process.env.OPENCODE_EXPORT_USAGE ? [{ id: 'msg_assistant', type: 'assistant', agent: 'build', model: { id: 'spark-1.3', providerID: 'muse', variant: 'default' }, cost: 0, tokens: { input: 41, output: 12, reasoning: 3, cache: { read: 5, write: 2 } } }] : []),
    { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
  ] }));
  process.exit(0);
}
if (process.argv[2] === 'api' && process.argv[3] === 'model.list') {
  const model = (providerID, id, variants) => ({ id, modelID: id, providerID, name: id, enabled: true, status: 'active', variants: variants.map((variant) => ({ id: variant })) });
  console.log(JSON.stringify({ location: { directory: process.cwd() }, data: [model('openai', 'gpt-6-luna', ['none', 'low', 'medium']), model('anthropic', 'claude-4-sonnet', ['high'])] }));
  process.exit(0);
}
const emit = (event) => console.log(JSON.stringify({ timestamp: Date.now(), sessionID: sessionId, ...event }));
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const execution = { cli: 'opencode', prompt, args: process.argv.slice(2), cwd: process.cwd(), PWD: process.env.PWD };
appendFileSync(process.env.CAPTURE_DIR + '/executions.jsonl', JSON.stringify(execution) + '\\n');
appendFileSync(process.env.CAPTURE_DIR + '/order.txt', 'opencode\\n');
if (process.env.OPENCODE_EXPORT_USAGE) console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses_exact', part: { type: 'step-start', sessionID: 'ses_exact' } }));
if (process.env.OPENCODE_HANG || process.env.OPENCODE_EXPORT_USAGE) { await new Promise((resolve) => setTimeout(resolve, 60_000)); process.exit(0); }
if (process.env.OPENCODE_FAIL) process.exit(18);
if (process.env.OPENCODE_ERROR_EVENT) {
  emit(process.env.OPENCODE_NESTED_ERROR
    ? { type: 'error', error: { type: 'provider.no-route', message: 'Model unavailable: openai/gpt-6-luna' } }
    : { type: 'error', error: { type: 'provider.error', message: 'Provider rejected request' } });
  process.exit(1);
}
const result = {
  status: process.env.OPENCODE_BLOCKED ? 'blocked' : 'completed',
  result: process.env.OPENCODE_BLOCKED ? 'OpenCode blocker reported.' : 'OpenCode task verified.',
  handoff: 'OPENCODE-HANDOFF-PAYLOAD',
};
emit({ type: 'step_start', part: { type: 'step-start', sessionID: sessionId } });
if (process.env.OPENCODE_STREAM) {
  emit({ type: 'reasoning', part: { type: 'reasoning', text: 'Explicit thinking block.', time: { start: 1, end: 2 } } });
  emit({ type: 'tool_use', part: { type: 'tool', tool: 'shell', state: { status: 'completed', input: { command: 'pwd' }, output: '/project', title: 'shell', time: { start: 1, end: 3 } } } });
}
if (process.env.OPENCODE_MANY) {
  for (let i = 0; i < 520; i += 1) emit({ type: 'tool_use', part: { type: 'tool', tool: 'shell', state: { status: 'completed', input: { command: 'pwd' }, output: 'api_key=ThisIsASecretValueThatIsLongEnoughForRedaction', time: { start: 1, end: 2 } } } });
}
emit({ type: 'text', part: { type: 'text', text: process.env.OPENCODE_BAD_JSON ? 'not json' : JSON.stringify(result), time: { start: Date.now(), end: Date.now() } } });
`;

// Real Claude Code stream-json shapes (claude 2.1.301): every event carries
// session_id; tools are assistant tool_use blocks answered by user tool_result
// blocks; the result event holds the final text, usage and cost.
const claude = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const execution = { cli: 'claude', prompt, args, cwd: process.cwd(), claudecode: process.env.CLAUDECODE ?? null };
appendFileSync(process.env.CAPTURE_DIR + '/executions.jsonl', JSON.stringify(execution) + '\\n');
appendFileSync(process.env.CAPTURE_DIR + '/order.txt', 'claude\\n');
const session_id = 'claude-session-' + (process.env.QUEEN_EXECUTION_ID || 'one');
const emit = (event) => console.log(JSON.stringify({ ...event, session_id }));
emit({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', permissionMode: 'bypassPermissions' });
if (process.env.CLAUDE_FAIL) process.exit(21);
if (process.env.CLAUDE_ERROR_RESULT) {
  const text = 'There\\'s an issue with the selected model (' + args[args.indexOf('--model') + 1] + '). It may not exist or you may not have access to it. Run --model to pick a different model.';
  emit({ type: 'assistant', message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, error: 'model_not_found', is_api_error_message: true });
  emit({ type: 'result', subtype: 'success', is_error: true, result: text, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, total_cost_usd: 0, permission_denials: [] });
  process.exit(1);
}
if (process.env.CLAUDE_HANG) { await new Promise((resolve) => setTimeout(resolve, 60_000)); process.exit(0); }
if (process.env.CLAUDE_MALFORMED) { console.log('not stream-json {{{'); process.exit(0); }
if (process.env.CLAUDE_STREAM) {
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Explicit thinking block.', signature: 'sig' }] } });
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'pwd', description: 'Show folder' } }] } });
  emit({ type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: '/project', is_error: false }] } });
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: '/home/someone/projects/queen-hive/src/adapters/registry.js' } }] } });
  emit({ type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_2', type: 'tool_result', content: 'const token = ghp_abcdefghijklmnopqrstuvwxyz0123456789;', is_error: false }] } });
}
const result = {
  status: process.env.CLAUDE_BLOCKED ? 'blocked' : 'completed',
  result: process.env.CLAUDE_BLOCKED ? 'Claude blocker reported.' : 'Claude task verified.',
  handoff: 'CLAUDE-HANDOFF-PAYLOAD',
};
const text = JSON.stringify(result);
emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
emit({ type: 'result', subtype: 'success', is_error: false, result: text,
  ...(args.includes('--json-schema') ? { structured_output: result } : {}),
  ...(process.env.CLAUDE_USAGE ? { usage: { input_tokens: 3, cache_creation_input_tokens: 20, cache_read_input_tokens: 100, output_tokens: 40, output_tokens_details: { thinking_tokens: 12 } }, total_cost_usd: 0.0125 } : {}),
  permission_denials: [] });
emit({ type: 'system', subtype: 'task_summary', detail: null });
`;

  await Promise.all([
    writeFile(path.join(root, 'fake-agy.mjs'), agy, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-codex.mjs'), codex, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-opencode.mjs'), opencode, { mode: 0o755 }),
    writeFile(path.join(root, 'fake-claude.mjs'), claude, { mode: 0o755 }),
  ]);

  const workerEnv = { QUEENCTL_PATH: path.join(repoRoot, 'src/cli.js') };
  for (const [key, value] of Object.entries(options)) {
    if (key === 'maxActiveJobs' || key === 'shutdownGraceMs' || key === 'cancelKillGraceMs' || key === 'sseHeartbeatMs' || key === 'agyPath' || key === 'codexPath' || key === 'opencodePath' || key === 'claudePath' || key === 'insideClaude' || key === 'printTimeout') continue;
    if (typeof value === 'boolean' && value) {
      const map = {
        agyBlocked: 'AGY_BLOCKED', agyFails: 'AGY_FAIL', agyErrorResult: 'AGY_ERROR_RESULT', agyMalformed: 'AGY_MALFORMED', agyHang: 'AGY_HANG', agyUsage: 'AGY_USAGE', agyUsageBeforeHang: 'AGY_USAGE_BEFORE_HANG',
        coderBlocked: 'CODER_BLOCKED', coderFails: 'CODER_FAIL', coderTurnFailed: 'CODER_TURN_FAILED', coderMalformed: 'CODER_MALFORMED', coderHang: 'CODER_HANG', coderUsage: 'CODER_USAGE', coderUsageBeforeHang: 'CODER_USAGE_BEFORE_HANG',
        opencodeBlocked: 'OPENCODE_BLOCKED', opencodeFails: 'OPENCODE_FAIL', opencodeBadJson: 'OPENCODE_BAD_JSON',
        opencodeErrorEvent: 'OPENCODE_ERROR_EVENT', opencodeNestedError: 'OPENCODE_NESTED_ERROR', opencodeHang: 'OPENCODE_HANG', opencodeUsage: 'OPENCODE_USAGE', opencodeExportUsage: 'OPENCODE_EXPORT_USAGE',
        coderStream: 'CODER_STREAM', coderLargeStream: 'CODER_LARGE_STREAM', opencodeStream: 'OPENCODE_STREAM', opencodeMany: 'OPENCODE_MANY',
        claudeBlocked: 'CLAUDE_BLOCKED', claudeFails: 'CLAUDE_FAIL', claudeErrorResult: 'CLAUDE_ERROR_RESULT', claudeMalformed: 'CLAUDE_MALFORMED',
        claudeHang: 'CLAUDE_HANG', claudeUsage: 'CLAUDE_USAGE', claudeStream: 'CLAUDE_STREAM',
      };
      if (map[key]) workerEnv[map[key]] = '1';
    }
  }
  if (options.maxActiveJobs !== undefined) workerEnv.QUEEN_MAX_ACTIVE_JOBS = String(options.maxActiveJobs);
  if (options.agyPath) workerEnv.QUEEN_AGY_PATH = options.agyPath;
  if (options.codexPath) workerEnv.QUEEN_CODEX_PATH = options.codexPath;
  if (options.opencodePath) workerEnv.QUEEN_OPENCODE_PATH = options.opencodePath;
  if (options.claudePath) workerEnv.QUEEN_CLAUDE_PATH = options.claudePath;
  // As when the service itself was started from inside a Claude Code session.
  if (options.insideClaude) Object.assign(workerEnv, { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'host-session' });
  if (options.printTimeout) workerEnv.QUEEN_PRINT_TIMEOUT = options.printTimeout;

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

async function saveWorkflow(request, workflow) {
  return request('/v1/gui/workflow', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow }),
  });
}

test('adapter metadata exposes the four runtimes with capabilities', async (t) => {
  const fx = await fixture(t);
  const { response, body } = await fx.request('/v1/adapters');
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(body.adapters));
  const ids = body.adapters.map((a) => a.id).sort();
  assert.deepEqual(ids, ['agy', 'claude', 'codex', 'opencode']);
  const byId = Object.fromEntries(body.adapters.map((a) => [a.id, a]));
  assert.equal(byId.agy.supportsEffort, false);
  assert.deepEqual(byId.agy.effortLevels, []);
  assert.equal(byId.agy.supportsVariant, false);
  assert.equal(byId.codex.supportsEffort, true);
  assert.deepEqual(byId.codex.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal(byId.codex.defaultEffort, 'medium');
  assert.equal(byId.opencode.supportsVariant, true);
  assert.equal(byId.opencode.modelFormat, 'provider/model');
  assert.equal(byId.opencode.modelPicker, 'provider-search');
  assert.equal(byId.claude.label, 'Claude Code');
  assert.equal(byId.claude.supportsEffort, true);
  assert.deepEqual(byId.claude.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(byId.claude.defaultEffort, null);
  assert.equal(byId.claude.supportsVariant, false);

  const health = await (await fetch(`${fx.url}/v1/health`)).json();
  assert.deepEqual(Object.keys(health.adapters).sort(), ['agy', 'claude', 'codex', 'opencode']);
});

test('legacy AGY effort fields load without controls and cannot override model-selected thinking', async (t) => {
  const fx = await fixture(t);
  const { body: saved } = await saveWorkflow(fx.request, {
    id: 'agy-model-thinking', name: 'Model-selected thinking', version: 1, active: true,
    nodes: [{ id: 'main', name: 'Main', type: 'agy', model: 'gemini-3.8-flash-high', instructions: 'Inspect.' }],
    edges: [],
    after_run: [{ id: 'after', name: 'After', type: 'agy', model: 'gemini-3.8-flash-medium', instructions: 'Review.', interval: 1 }],
  });
  for (const id of ['main', 'after']) {
    const file = path.join(fx.root, 'state', 'workers', saved.workflow.id, id, 'manifest.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...manifest, effort: 'low' }));
  }
  const { body: context } = await fx.request('/v1/gui/context');
  assert.equal(context.workflow.nodes[0].effort, '');
  assert.equal(context.workflow.nodes[0].model, 'gemini-3.8-flash-high');
  assert.equal(context.workflow.after_run[0].effort, '');
  assert.equal(context.workflow.after_run[0].model, 'gemini-3.8-flash-medium');
  const { response, body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Use model-selected AGY thinking.' }),
  });
  assert.equal(response.status, 202);
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.node_runs[0].effort, null);
  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(executions.every((execution) => !execution.args.includes('--effort')));
  assert.equal(executions[0].args[executions[0].args.indexOf('--model') + 1], 'gemini-3.8-flash-high');
});

test('unsupported options are rejected with actionable errors', async (t) => {
  const fx = await fixture(t);
  const cases = [
    {
      name: 'separate effort on agy',
      node: { id: 'w1', name: 'Agy', type: 'agy', model: 'gemini-3.8-flash-high', effort: 'low', instructions: 'Do.' },
      match: /does not support.*effort/i,
    },
    {
      name: 'variant on agy',
      node: { id: 'w1', name: 'Agy', type: 'agy', model: 'm', variant: 'fast', instructions: 'Do.' },
      match: /does not support.*variant/i,
    },
    {
      name: 'variant on codex',
      node: { id: 'w1', name: 'Coder', type: 'codex', model: 'gpt-6-luna', variant: 'fast', instructions: 'Do.' },
      match: /does not support.*variant/i,
    },
    {
      name: 'effort on opencode',
      node: { id: 'w1', name: 'OC', type: 'opencode', model: 'openai/gpt-6-luna', effort: 'high', instructions: 'Do.' },
      match: /does not support.*effort|thinking/i,
    },
    {
      name: 'invalid effort value',
      node: { id: 'w1', name: 'Coder', type: 'codex', model: 'gpt-6-luna', effort: 'turbo', instructions: 'Do.' },
      match: /thinking level/i,
    },
    {
      name: 'variant on claude',
      node: { id: 'w1', name: 'Claude', type: 'claude', model: 'sonnet', variant: 'fast', instructions: 'Do.' },
      match: /does not support.*variant/i,
    },
    {
      name: 'codex-only effort on claude',
      node: { id: 'w1', name: 'Claude', type: 'claude', model: 'sonnet', effort: 'ultra', instructions: 'Do.' },
      match: /thinking level 'ultra'.*low, medium, high, xhigh, max/i,
    },
    {
      name: 'opencode model without provider',
      node: { id: 'w1', name: 'OC', type: 'opencode', model: 'gpt-6-luna', instructions: 'Do.' },
      match: /provider\/model/i,
    },
    {
      name: 'unknown adapter',
      node: { id: 'w1', name: 'X', type: 'fourth', model: 'm', instructions: 'Do.' },
      match: /invalid CLI type/i,
    },
  ];
  for (const c of cases) {
    const { response, body } = await saveWorkflow(fx.request, { name: `Bad ${c.name}`, nodes: [c.node], edges: [] });
    assert.equal(response.status, 400, c.name);
    assert.match(body.error, c.match, c.name);
  }
});

test('valid per-adapter options save, reload, and snapshot unchanged', async (t) => {
  const fx = await fixture(t);
  const workflow = {
    id: 'workflow-compat', name: 'Compat', version: 1, active: true,
    nodes: [
      { id: 'a', name: 'Scout', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Scout.' },
      { id: 'c', name: 'Thinker', type: 'codex', model: 'gpt-6-luna', effort: 'xhigh', instructions: 'Think.' },
      { id: 'o', name: 'OC', type: 'opencode', model: 'openai/gpt-6-luna', variant: 'medium', instructions: 'Work.' },
    ],
    edges: [{ id: 'e1', source: 'a', target: 'c' }, { id: 'e2', source: 'c', target: 'o' }],
  };
  const { response, body } = await saveWorkflow(fx.request, workflow);
  assert.equal(response.status, 200);
  assert.equal(body.workflow.nodes[1].effort, 'xhigh');
  assert.equal(body.workflow.nodes[2].variant, 'medium');

  const { body: context } = await fx.request('/v1/gui/context');
  assert.equal(context.workflow.nodes[1].effort, 'xhigh');
  assert.equal(context.workflow.nodes[2].model, 'openai/gpt-6-luna');

  const manifest = JSON.parse(await readFile(path.join(fx.root, 'state', 'workers', body.workflow.id, 'c', 'manifest.json'), 'utf8'));
  assert.equal(manifest.type, 'codex');
  assert.equal(manifest.effort, 'xhigh');

  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Compat run.', submission_id: 'sub-compat' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  const snapshot = JSON.parse(await readFile(
    path.join(fx.root, 'state', 'jobs', accepted.job_id, 'snapshot', 'workers', 'o', 'manifest.json'), 'utf8'));
  assert.equal(snapshot.type, 'opencode');
  assert.equal(snapshot.model, 'openai/gpt-6-luna');
  assert.equal(snapshot.variant, 'medium');

  await fx.stop();
  const restarted = await startService(t, fx.root);
  const { body: context2 } = await restarted.request('/v1/gui/context');
  assert.equal(context2.workflow.nodes[0].type, 'agy');
  assert.equal(context2.workflow.nodes[1].effort, 'xhigh');
  assert.equal(context2.workflow.nodes[2].variant, 'medium');
});

test('mixed agy/codex/opencode/claude chain runs in order with correct flags and predecessor-only handoffs', async (t) => {
  const fx = await fixture(t, { insideClaude: true });
  await saveWorkflow(fx.request, {
    id: 'w', name: 'Mixed', version: 1, active: true,
    nodes: [
      { id: 'w1', name: 'Scout', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Scout.' },
      { id: 'w2', name: 'Coder', type: 'codex', model: 'gpt-6-luna', effort: 'xhigh', instructions: 'Code.' },
      { id: 'w3', name: 'OC', type: 'opencode', model: 'openai/gpt-6-luna', variant: 'medium', instructions: 'Finish.' },
      { id: 'w4', name: 'Claude', type: 'claude', model: 'opus', effort: 'max', instructions: 'Polish.' },
    ],
    edges: [{ id: 'e1', source: 'w1', target: 'w2' }, { id: 'e2', source: 'w2', target: 'w3' }, { id: 'e3', source: 'w3', target: 'w4' }],
  });
  const workOrder = '## Objective\n\nMixed registry run.\n';
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: workOrder, submission_id: 'sub-mixed-registry' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.node_runs.map((n) => n.type).join(','), 'agy,codex,opencode,claude');
  assert.equal(job.node_runs[1].effort, 'xhigh');
  assert.equal(job.node_runs[2].variant, 'medium');
  assert.equal(job.node_runs[3].effort, 'max');

  const executions = (await readFile(path.join(fx.root, 'capture', 'executions.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(executions.map((e) => e.cli).join(','), 'agy,codex,opencode,claude');
  const [, codexExec, ocExec, claudeExec] = executions;
  assert.ok(codexExec.args.includes('model_reasoning_effort=xhigh'));
  assert.ok(codexExec.args.includes('--json'));
  assert.deepEqual(ocExec.args.slice(0, 4), ['run', '--standalone', '--model', 'openai/gpt-6-luna#medium']);
  assert.ok(ocExec.args.includes('--thinking'));
  assert.deepEqual(claudeExec.args, ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'opus', '--permission-mode', 'bypassPermissions', '--effort', 'max']);
  assert.equal(claudeExec.claudecode, null, 'a worker must not inherit the host Claude Code session');
  assert.ok(claudeExec.prompt.includes('OPENCODE-HANDOFF-PAYLOAD'));
  assert.equal(job.node_runs[3].session_id, `claude-session-${job.node_runs[3].execution_id}`);
  assert.equal(executions[0].prompt.includes('## Predecessor handoff'), false);
  assert.ok(executions[1].prompt.includes('AGY-HANDOFF-PAYLOAD'));
  assert.ok(executions[2].prompt.includes('CODEX-HANDOFF-PAYLOAD'));
  assert.equal(executions[2].prompt.includes('AGY-HANDOFF-PAYLOAD'), false);
});

test('authenticated node transcript stores AGY activity privately and exposes frozen run history', async (t) => {
  const fx = await fixture(t);
  await saveWorkflow(fx.request, {
    name: 'Transcript',
    nodes: [{ id: 'scout', name: 'Scout', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Inspect.' }],
    edges: [],
  });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Transcript-specific work order.', submission_id: 'sub-transcript-scout' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  const workflowId = job.workflow_id;
  const historyPath = `/v1/workflows/${workflowId}/nodes/scout/transcripts`;
  const unauthenticated = await fetch(`${fx.url}${historyPath}`);
  assert.equal(unauthenticated.status, 401);
  const { body: history } = await fx.request(historyPath);
  assert.equal(history.runs[0].job_id, accepted.job_id);
  assert.equal(history.runs[0].name, 'Scout');
  assert.equal(history.runs[0].model, 'gemini-3.8-flash-low');
  assert.equal(history.runs[0].available, true);

  const { body: transcript } = await fx.request(`/v1/jobs/${accepted.job_id}/nodes/scout/transcript?limit=20`);
  assert.deepEqual(transcript.events.filter((event) => event.kind === 'activity').map((event) => event.content), ['working']);
  const tool = transcript.events.find((event) => event.kind === 'tool');
  assert.equal(tool.tool, 'run_command');
  assert.match(tool.content, /node -v[\s\S]*v26\.10\.0/);
  assert.ok(transcript.events.some((event) => event.kind === 'message' && event.content === 'Checked the version.'));
  assert.ok(transcript.events.some((event) => event.kind === 'result' && event.content === 'AGY task verified.'));
  assert.equal(JSON.stringify(transcript).includes('Transcript-specific work order.'), false);
  const { body: publicJob } = await fx.request(`/v1/jobs/${accepted.job_id}`);
  assert.equal(Object.hasOwn(publicJob, 'transcript'), false);
  assert.equal(Object.hasOwn(publicJob, 'transcript_events'), false);
  assert.equal(JSON.stringify(publicJob).includes('working'), false);
  const { body: publicEvents } = await fx.request(`/v1/jobs/${accepted.job_id}/events?limit=500`);
  assert.equal(JSON.stringify(publicEvents).includes('working'), false);
  const { body: secondAccepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Second transcript run.', submission_id: 'sub-transcript-scout-second' }),
  });
  await waitJob(fx.request, secondAccepted.job_id);
  const { body: newestPage } = await fx.request(`${historyPath}?limit=1`);
  assert.equal(newestPage.runs[0].job_id, secondAccepted.job_id);
  assert.equal(newestPage.has_more, true);
  const { body: olderPage } = await fx.request(`${historyPath}?limit=1&offset=${newestPage.next_offset}`);
  assert.equal(olderPage.runs[0].job_id, accepted.job_id);
});

test('Codex, OpenCode and Claude Code stream tool details and explicit reasoning into the private transcript', async (t) => {
  const cases = [
    { adapter: 'codex', model: 'gpt-6-luna', flag: 'coderStream', expected: ['tool', 'reasoning', 'message'] },
    { adapter: 'opencode', model: 'openai/gpt-6-luna', flag: 'opencodeStream', expected: ['tool', 'reasoning'] },
    { adapter: 'claude', model: 'sonnet', flag: 'claudeStream', expected: ['tool', 'reasoning', 'message'] },
  ];
  for (const item of cases) await t.test(item.adapter, async (st) => {
    const fx = await fixture(st, { [item.flag]: true });
    await saveWorkflow(fx.request, { name: `Transcript ${item.adapter}`, nodes: [{ id: 'worker', name: 'Worker', type: item.adapter, model: item.model, instructions: 'Do the work.' }], edges: [] });
    const { body: accepted } = await fx.request('/v1/gui/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ work_order: 'Capture emitted CLI events.', submission_id: `sub-transcript-${item.adapter}` }),
    });
    const job = await waitJob(fx.request, accepted.job_id);
    assert.equal(job.status, 'succeeded');
    const { body: transcript } = await fx.request(`/v1/jobs/${accepted.job_id}/nodes/worker/transcript?limit=200`);
    const kinds = transcript.events.map((event) => event.kind);
    for (const kind of item.expected) assert.ok(kinds.includes(kind), `${item.adapter} transcript should include ${kind}`);
    if (item.adapter === 'claude') {
      assert.ok(transcript.events.some((event) => event.kind === 'tool' && event.tool === 'Bash' && /Arguments:[\s\S]*pwd[\s\S]*Output:\n\/project/.test(event.content)));
      // Transcripts keep paths legible and still hide known secret shapes.
      const read = transcript.events.find((event) => event.tool === 'Read');
      assert.match(read.content, /\/home\/someone\/projects\/queen-hive\/src\/adapters\/registry\.js/);
      assert.equal(read.content.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), false);
    }
    else assert.ok(transcript.events.some((event) => event.kind === 'tool' && /Arguments:[\s\S]*Output:[\s\S]*Status/.test(event.content)));
    if (item.adapter !== 'codex') assert.ok(transcript.events.some((event) => event.kind === 'reasoning' && event.content === 'Explicit thinking block.'));
  });
});

test('Codex transcript retains live tool events when the CLI exits unsuccessfully', async (t) => {
  const fx = await fixture(t, { coderStream: true, coderFails: true });
  await saveWorkflow(fx.request, { name: 'Failed transcript', nodes: [{ id: 'worker', name: 'Worker', type: 'codex', model: 'gpt-6-luna', instructions: 'Run and fail.' }], edges: [] });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Keep events emitted before failure.', submission_id: 'sub-transcript-failed-codex' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  const { body: transcript } = await fx.request(`/v1/jobs/${accepted.job_id}/nodes/worker/transcript?limit=200`);
  assert.ok(transcript.events.some((event) => event.kind === 'tool'));
  assert.ok(transcript.events.some((event) => event.kind === 'status' && event.content.includes('failed')));
});

test('a real-shaped OpenCode error reports its message, not raw JSON', async (t) => {
  const fx = await fixture(t, { opencodeErrorEvent: true, opencodeNestedError: true });
  await saveWorkflow(fx.request, { name: 'OpenCode error', nodes: [{ id: 'worker', name: 'Worker', type: 'opencode', model: 'openai/gpt-6-luna', instructions: 'Fail.' }], edges: [] });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Report why OpenCode failed.', submission_id: 'sub-opencode-nested-error' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'OpenCode reported an error: Model unavailable: openai/gpt-6-luna');
});

test('workflows flag a model missing from the CLI model listing without blocking it', async (t) => {
  const fx = await fixture(t);
  await saveWorkflow(fx.request, { name: 'Typo', nodes: [
    { id: 'good', name: 'Good', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Work.' },
    { id: 'typo', name: 'Typo', type: 'agy', model: 'gemini-3.8-flash-lwo', instructions: 'Work.' },
  ], edges: [{ id: 'good-typo', source: 'good', target: 'typo' }] });
  assert.equal((await fx.request('/v1/models?type=agy')).response.status, 200);
  const { body } = await fx.request('/v1/workflows');
  const saved = body.workflows.find((workflow) => workflow.nodes.some((node) => node.id === 'typo'));
  assert.deepEqual(saved.unknown_models, ['typo']);
  assert.deepEqual(saved.missing_models, []);
});

test('a failed AGY turn reports its own error line, not only the exit code', async (t) => {
  const fx = await fixture(t, { agyErrorResult: true });
  // Long enough to look like an opaque token to the scrubber, which must keep it.
  await saveWorkflow(fx.request, { name: 'AGY error', nodes: [{ id: 'worker', name: 'Worker', type: 'agy', model: 'gemini-3.8-flash-medium-typo-long', instructions: 'Fail.' }], edges: [] });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Report why AGY failed.', submission_id: 'sub-agy-error-result' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'AGY reported an error: invalid model selection: model gemini-3.8-flash-medium-typo-long is not recognized');
});

test('a failed Codex turn reports the provider message, not only the exit code', async (t) => {
  const fx = await fixture(t, { coderTurnFailed: true });
  await saveWorkflow(fx.request, { name: 'Turn failed', nodes: [{ id: 'worker', name: 'Worker', type: 'codex', model: 'gpt-6-luna', instructions: 'Fail.' }], edges: [] });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Report why the turn failed.', submission_id: 'sub-codex-turn-failed' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /Codex reported an error: The 'gpt-6-nonexistent' model is not supported\./);
});

test('a failed Claude Code turn reports its own message, not only the exit code', async (t) => {
  const fx = await fixture(t, { claudeErrorResult: true });
  await saveWorkflow(fx.request, { name: 'Claude error', nodes: [{ id: 'worker', name: 'Worker', type: 'claude', model: 'claude-nonexistent-model-long', instructions: 'Fail.' }], edges: [] });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Report why Claude Code failed.', submission_id: 'sub-claude-error-result' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'failed');
  assert.equal(job.error, "Claude Code reported an error: There's an issue with the selected model (claude-nonexistent-model-long). It may not exist or you may not have access to it. Run --model to pick a different model.");
  assert.equal(job.node_runs[0].error_category, 'provider_failure');
  const { body: transcript } = await fx.request(`/v1/jobs/${accepted.job_id}/nodes/worker/transcript?limit=50`);
  assert.ok(transcript.events.some((event) => event.kind === 'error' && event.content.includes('issue with the selected model')));
});

test('large Codex tool output is clipped for transcript storage without breaking the worker result', async (t) => {
  const fx = await fixture(t, { coderLargeStream: true });
  await saveWorkflow(fx.request, { name: 'Large transcript', nodes: [{ id: 'worker', name: 'Worker', type: 'codex', model: 'gpt-6-luna', instructions: 'Return the requested result.' }], edges: [] });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Keep large tool output bounded.', submission_id: 'sub-transcript-large-codex' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  const { body: transcript } = await fx.request(`/v1/jobs/${accepted.job_id}/nodes/worker/transcript?limit=200`);
  assert.equal(transcript.truncated, true);
  assert.ok(transcript.events.some((event) => event.kind === 'tool' && event.content_truncated === true));
  assert.ok(transcript.events.some((event) => event.kind === 'result' && event.content === 'Codex task verified.'));
});

test('transcript limits preserve final milestones and redact secret-shaped tool output', async (t) => {
  const fx = await fixture(t, { opencodeMany: true });
  await saveWorkflow(fx.request, { name: 'Capped transcript', nodes: [{ id: 'worker', name: 'Worker', type: 'opencode', model: 'openai/gpt-6-luna', instructions: 'Emit many events.' }], edges: [] });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ work_order: 'Exercise transcript bounds.', submission_id: 'sub-transcript-bounds' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  let after = 0;
  const events = [];
  let truncated = false;
  for (let page = 0; page < 4; page += 1) {
    const { body } = await fx.request(`/v1/jobs/${accepted.job_id}/nodes/worker/transcript?after_seq=${after}&limit=200`);
    events.push(...body.events);
    after = body.next_after_seq;
    truncated ||= body.truncated;
    if (body.events.length < 200) break;
  }
  assert.equal(truncated, true);
  assert.ok(events.some((event) => event.kind === 'truncated'));
  assert.ok(events.some((event) => event.kind === 'result' && event.content === 'OpenCode task verified.'));
  assert.ok(events.some((event) => event.kind === 'handoff' && event.content === 'OPENCODE-HANDOFF-PAYLOAD'));
  assert.equal(JSON.stringify(events).includes('ThisIsASecretValueThatIsLongEnoughForRedaction'), false);
});

test('per-adapter blocked results fail the node visibly', async (t) => {
  for (const [option, cli] of [['agyBlocked', 'agy'], ['coderBlocked', 'codex'], ['opencodeBlocked', 'opencode'], ['claudeBlocked', 'claude']]) {
    await t.test(`${cli} blocked`, async (st) => {
      const fx = await fixture(st, { [option]: true });
      const type = cli;
      const model = type === 'opencode' ? 'openai/gpt-6-luna' : type === 'codex' ? 'gpt-6-luna' : type === 'claude' ? 'sonnet' : 'gemini-3.8-flash-low';
      await saveWorkflow(fx.request, {
        name: 'Blocked', nodes: [
          { id: 'w1', name: 'First', type, model, instructions: 'Do.' },
          { id: 'w2', name: 'Second', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Next.' },
        ], edges: [{ id: 'e', source: 'w1', target: 'w2' }],
      });
      const { body: accepted } = await fx.request('/v1/gui/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ work_order: 'Blocked run.', submission_id: `sub-blocked-${cli}` }),
      });
      const job = await waitJob(fx.request, accepted.job_id);
      assert.equal(job.status, 'failed');
      assert.equal(job.node_runs[0].status, 'failed');
      assert.equal(job.node_runs[0].error_category, 'worker_blocked');
      assert.equal(job.node_runs[1].status, 'pending');
    });
  }
});

test('per-adapter malformed and provider failures classify correctly', async (t) => {
  const agyFx = await fixture(t, { agyMalformed: true });
  await saveWorkflow(agyFx.request, { name: 'M', nodes: [{ id: 'w1', name: 'Solo', type: 'agy', model: 'gemini-3.8-flash-low', instructions: 'Do.' }], edges: [] });
  const { body: agyAccepted } = await agyFx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'M.', submission_id: 'sub-mal-agy' }),
  });
  const agyJob = await waitJob(agyFx.request, agyAccepted.job_id);
  assert.equal(agyJob.node_runs[0].error_category, 'contract_violation');

  const codexFx = await fixture(t, { coderMalformed: true });
  await saveWorkflow(codexFx.request, { name: 'M', nodes: [{ id: 'w1', name: 'Solo', type: 'codex', model: 'gpt-6-luna', instructions: 'Do.' }], edges: [] });
  const { body: codexAccepted } = await codexFx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'M.', submission_id: 'sub-mal-codex' }),
  });
  const codexJob = await waitJob(codexFx.request, codexAccepted.job_id);
  assert.equal(codexJob.node_runs[0].error_category, 'contract_violation');

  const ocFx = await fixture(t, { opencodeBadJson: true });
  await saveWorkflow(ocFx.request, { name: 'M', nodes: [{ id: 'w1', name: 'Solo', type: 'opencode', model: 'openai/gpt-6-luna', instructions: 'Do.' }], edges: [] });
  const { body: ocAccepted } = await ocFx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'M.', submission_id: 'sub-mal-oc' }),
  });
  const ocJob = await waitJob(ocFx.request, ocAccepted.job_id);
  assert.equal(ocJob.status, 'failed');
  assert.match(ocJob.error, /not valid JSON/i);

  const claudeFx = await fixture(t, { claudeMalformed: true });
  await saveWorkflow(claudeFx.request, { name: 'M', nodes: [{ id: 'w1', name: 'Solo', type: 'claude', model: 'sonnet', instructions: 'Do.' }], edges: [] });
  const { body: claudeAccepted } = await claudeFx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'M.', submission_id: 'sub-mal-claude' }),
  });
  const claudeJob = await waitJob(claudeFx.request, claudeAccepted.job_id);
  assert.equal(claudeJob.node_runs[0].error_category, 'contract_violation');

  const errFx = await fixture(t, { opencodeErrorEvent: true });
  await saveWorkflow(errFx.request, { name: 'M', nodes: [{ id: 'w1', name: 'Solo', type: 'opencode', model: 'openai/gpt-6-luna', instructions: 'Do.' }], edges: [] });
  const { body: errAccepted } = await errFx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'M.', submission_id: 'sub-err-oc' }),
  });
  const errJob = await waitJob(errFx.request, errAccepted.job_id);
  assert.match(errJob.error, /Provider rejected request/);
});

test('missing executable fails visibly without hiding other adapters', async (t) => {
  const missing = path.join(os.tmpdir(), 'missing-queen-adapter-binary');
  const cases = [
    { id: 'agy', pathKey: 'agyPath', model: 'gemini-3.8-flash-low' },
    { id: 'codex', pathKey: 'codexPath', model: 'gpt-6-luna' },
    { id: 'opencode', pathKey: 'opencodePath', model: 'openai/gpt-6-luna' },
    { id: 'claude', pathKey: 'claudePath', model: 'sonnet' },
  ];
  for (const c of cases) {
    await t.test(`${c.id} missing executable`, async (st) => {
      const fx = await fixture(st, { [c.pathKey]: missing });
      const { body } = await fx.request('/v1/models');
      // The other runtimes still list; only the missing one errors.
      for (const other of cases) {
        if (other.id === c.id) {
          assert.deepEqual(body[other.id], []);
          assert.match(body.errors[other.id], /Could not find|ENOENT|spawn/i);
        } else {
          assert.ok(body[other.id].length > 0, `expected ${other.id} models`);
          assert.equal(body.errors[other.id], undefined);
        }
      }
      await saveWorkflow(fx.request, { name: 'M', nodes: [{ id: 'w1', name: 'Solo', type: c.id, model: c.model, instructions: 'Do.' }], edges: [] });
      const { body: accepted } = await fx.request('/v1/gui/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'Missing binary.', submission_id: `sub-missing-bin-${c.id}` }),
      });
      const job = await waitJob(fx.request, accepted.job_id);
      assert.equal(job.status, 'failed');
      assert.equal(job.node_runs[0].error_category, 'startup_failure');
    });
  }
});

test('manual model IDs run even when discovery is unavailable', async (t) => {
  const fx = await fixture(t);
  await saveWorkflow(fx.request, {
    name: 'Manual', nodes: [{ id: 'w1', name: 'Custom', type: 'agy', model: 'custom-manual-model-xyz', instructions: 'Do.' }], edges: [],
  });
  const { body: accepted } = await fx.request('/v1/gui/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'Manual model.', submission_id: 'sub-manual' }),
  });
  const job = await waitJob(fx.request, accepted.job_id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.node_runs[0].model, 'custom-manual-model-xyz');
});

test('shared conformance: success reports activity and null usage for every adapter', async (t) => {
  const cases = [
    { id: 'agy', model: 'gemini-3.8-flash-low' },
    { id: 'codex', model: 'gpt-6-luna' },
    { id: 'opencode', model: 'openai/gpt-6-luna' },
    { id: 'claude', model: 'sonnet' },
  ];
  for (const c of cases) {
    await t.test(`${c.id} success`, async (st) => {
      const fx = await fixture(st);
      await saveWorkflow(fx.request, { name: 'S', nodes: [{ id: 'w1', name: 'Solo', type: c.id, model: c.model, instructions: 'Do.' }], edges: [] });
      const { body: accepted } = await fx.request('/v1/gui/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'Succeed.', submission_id: `sub-success-${c.id}` }),
      });
      const job = await waitJob(fx.request, accepted.job_id);
      assert.equal(job.status, 'succeeded');
      assert.equal(job.node_runs[0].status, 'succeeded');
      assert.ok(job.node_runs[0].result && job.node_runs[0].result.trim());
      assert.ok(job.node_runs[0].handoff && job.node_runs[0].handoff.trim());
      assert.equal(job.node_runs[0].usage, null);
      const { body: events } = await fx.request(`/v1/jobs/${accepted.job_id}/events?limit=500`);
      const types = events.events.map((e) => e.type);
      assert.ok(types.includes('node.completed'), `expected node.completed for ${c.id}`);
      assert.ok(types.includes('node.activity'), `expected node.activity for ${c.id}`);
    });
  }
});

test('shared conformance: usage is present when reported for every adapter', async (t) => {
  const cases = [
    { id: 'agy', model: 'gemini-3.8-flash-low', usageKey: 'agyUsage', expected: { input_tokens: 148, output_tokens: 45, cached_input_tokens: 25, cache_read_tokens: 25, reasoning_tokens: 5, provider: 'google', model: 'gemini-3.8-flash-low', scope: 'cumulative', accounting_scope: 'execution', source: 'agy-step-usage+result-total-verified', trusted: true, complete: false, identity_consistent: true } },
    { id: 'codex', model: 'gpt-6-luna', usageKey: 'coderUsage', expected: { input_tokens: 7, output_tokens: 8, cached_input_tokens: 3, cache_write_tokens: 0, reasoning_tokens: 2, cache_read_tokens: 3, provider: 'openai', model: 'gpt-6-luna', scope: 'per-request', accounting_scope: 'execution', source: 'codex-turn-usage', trusted: true, complete: true, identity_consistent: true } },
    { id: 'opencode', model: 'muse/spark-1.3', usageKey: 'opencodeUsage', expected: { input_tokens: 48, output_tokens: 15, cached_input_tokens: 5, cache_read_tokens: 5, cache_write_tokens: 2, reasoning_tokens: 3, provider_cost_usd: 0, provider: 'muse', model: 'muse/spark-1.3', scope: 'per-request', accounting_scope: 'execution', source: 'opencode-session-export', trusted: true, complete: true, identity_consistent: true } },
    { id: 'claude', model: 'sonnet', usageKey: 'claudeUsage', expected: { input_tokens: 123, output_tokens: 40, cached_input_tokens: 100, cache_read_tokens: 100, cache_write_tokens: 20, reasoning_tokens: 12, provider_cost_usd: 0.0125, provider: 'anthropic', model: 'sonnet', scope: 'cumulative', accounting_scope: 'execution', source: 'claude-result-usage', trusted: true, complete: true, identity_consistent: true } },
  ];
  for (const c of cases) {
    await t.test(`${c.id} usage`, async (st) => {
      const fx = await fixture(st, { [c.usageKey]: true });
      await saveWorkflow(fx.request, { name: 'U', nodes: [{ id: 'w1', name: 'Solo', type: c.id, model: c.model, instructions: 'Do.' }], edges: [] });
      const { body: accepted } = await fx.request('/v1/gui/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'U.', submission_id: `sub-usage-${c.id}` }),
      });
      const job = await waitJob(fx.request, accepted.job_id);
      assert.equal(job.status, 'succeeded');
      const { session_id: sessionId, ...usage } = job.node_runs[0].usage;
      assert.deepEqual(usage, c.expected);
      assert.equal(sessionId, ['claude', 'codex', 'opencode'].includes(c.id) ? job.node_runs[0].session_id : undefined);
    });
  }
});

test('timeout is classified through the shared execution boundary', async (t) => {
  const cases = [
    { id: 'agy', model: 'gemini-3.8-flash-low', hangKey: 'agyHang' },
    { id: 'codex', model: 'gpt-6-luna', hangKey: 'coderHang' },
    { id: 'opencode', model: 'openai/gpt-6-luna', hangKey: 'opencodeHang' },
    { id: 'claude', model: 'sonnet', hangKey: 'claudeHang' },
  ];
  for (const c of cases) {
    await t.test(`${c.id} timeout`, async (st) => {
      const fx = await fixture(st, { [c.hangKey]: true, printTimeout: '2s' });
      await saveWorkflow(fx.request, { name: 'T', nodes: [{ id: 'w1', name: 'Solo', type: c.id, model: c.model, instructions: 'Do.' }], edges: [] });
      const { body: accepted } = await fx.request('/v1/gui/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ work_order: 'Hang.', submission_id: `sub-timeout-${c.id}` }),
      });
      const job = await waitJob(fx.request, accepted.job_id);
      assert.equal(job.status, 'failed');
      assert.equal(job.node_runs[0].error_category, 'timeout');
      assert.equal(job.node_runs[0].exit?.timeout, true);
    });
  }
});

test('reported usage survives worker timeouts', async (t) => {
  for (const item of [
    { type: 'agy', model: 'gemini-3.8-flash-low', flag: 'agyUsageBeforeHang', input: 23, output: 6, scope: 'cumulative' },
    { type: 'codex', model: 'gpt-6-luna', flag: 'coderUsageBeforeHang', input: 29, output: 11, scope: 'per-request' },
    { type: 'opencode', model: 'muse/spark-1.3', flag: 'opencodeExportUsage', input: 48, output: 15, scope: 'per-request' },
  ]) {
    await t.test(item.type, async (st) => {
      const fx = await fixture(st, { [item.flag]: true, printTimeout: '1s' });
      await saveWorkflow(fx.request, { name: 'Timeout usage', nodes: [{ id: 'w1', name: 'Solo', type: item.type, model: item.model, instructions: 'Do.' }], edges: [] });
      const { body: accepted } = await fx.request('/v1/gui/jobs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ work_order: 'Preserve usage.', submission_id: `sub-timeout-usage-${item.type}` }),
      });
      const job = await waitJob(fx.request, accepted.job_id);
      assert.equal(job.status, 'failed');
      assert.equal(job.node_runs[0].error_category, 'timeout');
      assert.equal(job.node_runs[0].usage.input_tokens, item.input);
      assert.equal(job.node_runs[0].usage.output_tokens, item.output);
      assert.equal(job.node_runs[0].usage.scope, item.scope);
      if (item.type === 'opencode') {
        const usage = job.node_runs[0].usage;
        assert.equal(usage.session_id, 'ses_exact');
        assert.equal(usage.source, 'opencode-session-export');
        assert.equal(usage.provider, 'muse');
        assert.equal(usage.cache_read_tokens, 5);
        assert.equal(usage.cache_write_tokens, 2);
        assert.equal(usage.reasoning_tokens, 3);
        assert.equal(usage.provider_cost_usd, 0);
        assert.equal(await readFile(path.join(fx.root, 'capture', 'exported-sessions.txt'), 'utf8'), 'ses_exact\n');
      }
    });
  }
});
