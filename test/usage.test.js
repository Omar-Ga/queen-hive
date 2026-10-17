import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aggregateUsageSamples, normalizeUsageSample } from '../src/usage.js';
import { parseOpenCodeUsageExport } from '../src/adapters/opencode.js';

test('per-request usage sums unique turns while retaining cache and reasoning detail', () => {
  const usage = aggregateUsageSamples([
    { value: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 40, cache_write_tokens: 5, reasoning_output_tokens: 7 }, scope: 'per-request', sampleId: 'turn-1' },
    { value: { input_tokens: 30, output_tokens: 9, cached_input_tokens: 10, cache_write_tokens: 2, reasoning_output_tokens: 3 }, scope: 'per-request', sampleId: 'turn-2' },
    { value: { input_tokens: 30, output_tokens: 9, cached_input_tokens: 10, cache_write_tokens: 2, reasoning_output_tokens: 3 }, scope: 'per-request', sampleId: 'turn-2' },
  ], { provider: 'openai', model: 'gpt-test', sessionId: 'session-1' });

  assert.deepEqual(usage, {
    input_tokens: 130,
    output_tokens: 29,
    cached_input_tokens: 50,
    cache_read_tokens: 50,
    cache_write_tokens: 7,
    reasoning_tokens: 10,
    provider: 'openai',
    model: 'gpt-test',
    session_id: 'session-1',
    scope: 'cumulative',
    source: 'adapter',
    trusted: true,
    complete: true,
    identity_consistent: true,
    request_usage: [
      { input_tokens: 100, output_tokens: 20, cached_input_tokens: 40, cache_read_tokens: 40, cache_write_tokens: 5, reasoning_tokens: 7, provider: 'openai', model: 'gpt-test', sample_id: 'turn-1' },
      { input_tokens: 30, output_tokens: 9, cached_input_tokens: 10, cache_read_tokens: 10, cache_write_tokens: 2, reasoning_tokens: 3, provider: 'openai', model: 'gpt-test', sample_id: 'turn-2' },
    ],
  });
});

test('cumulative totals replace earlier snapshots and never get added together', () => {
  const usage = aggregateUsageSamples([
    { value: { input_tokens: 80, output_tokens: 12, cached_input_tokens: 20, cache_write_tokens: 3 }, scope: 'cumulative', source: 'codex-total' },
    { value: { input_tokens: 140, output_tokens: 25, cached_input_tokens: 40, cache_write_tokens: 6 }, scope: 'cumulative', source: 'codex-total' },
  ], { provider: 'openai', model: 'gpt-test', sessionId: 'session-1' });
  assert.equal(usage.input_tokens, 140);
  assert.equal(usage.output_tokens, 25);
  assert.equal(usage.scope, 'cumulative');
  assert.equal(usage.request_usage, undefined);
});

test('missing categories stay unknown and inconsistent identities are not merged', () => {
  const partial = normalizeUsageSample({ input_tokens: 12, output_tokens: 4 }, { model: 'gpt-test' });
  assert.equal(partial.input_tokens, 12);
  assert.equal(partial.complete, false);
  assert.equal('cache_write_tokens' in partial, false);

  const mixed = aggregateUsageSamples([
    { value: { input_tokens: 5, output_tokens: 2, model: 'gpt-a' }, scope: 'per-request' },
    { value: { input_tokens: 9, output_tokens: 3, model: 'gpt-b' }, scope: 'per-request' },
  ]);
  assert.deepEqual(mixed, { scope: 'unknown', source: 'inconsistent-usage-identity', complete: false, identity_consistent: false });
});

test('Gemini thinking is billed once with output and retained as a subset', () => {
  const usage = normalizeUsageSample({ promptTokenCount: 15, candidatesTokenCount: 7, thoughtsTokenCount: 4, cachedContentTokenCount: 3 }, { provider: 'google', model: 'gemini-test' });
  assert.equal(usage.input_tokens, 15);
  assert.equal(usage.output_tokens, 11);
  assert.equal(usage.reasoning_tokens, 4);
  assert.equal(usage.cache_read_tokens, 3);
  assert.equal(usage.cache_write_tokens, undefined);
});

// Real OpenCode 2.0.19 `session export` shape.
const ocMessage = (id, tokens, extra = {}) => ({ id, type: 'assistant', agent: 'build', model: { id: 'spark', providerID: 'muse', variant: 'low' }, cost: 0, tokens, ...extra });

test('OpenCode reconstructs inclusive billed totals from exclusive session export fields', () => {
  const usage = parseOpenCodeUsageExport({ info: { id: 's1', tokens: { input: 22, output: 8, reasoning: 3, cache: { read: 5, write: 2 } } }, messages: [
    { id: 'user-1', type: 'user', text: 'Do it.', files: [] },
    ocMessage('assistant-1', { input: 22, output: 8, reasoning: 3, cache: { read: 5, write: 2 } }),
    { id: 'idle-1', type: 'idle', outcome: 'succeeded' },
  ] }, { sessionId: 's1', version: 'opencode v2.0.19' });
  assert.equal(usage.input_tokens, 29);
  assert.equal(usage.output_tokens, 11);
  assert.equal(usage.reasoning_tokens, 3);
  assert.equal(usage.cache_read_tokens, 5);
  assert.equal(usage.cache_write_tokens, 2);
  assert.equal(usage.complete, true);
  assert.equal(usage.provider_cost_usd, 0);
  assert.equal(usage.model, 'muse/spark');
  assert.equal(usage.session_id, 's1');
});

test('OpenCode ignores an export of a different session', () => {
  const usage = parseOpenCodeUsageExport({ info: { id: 's2' }, messages: [ocMessage('assistant-1', { input: 700, output: 100, reasoning: 0, cache: { read: 0, write: 0 } })] },
    { sessionId: 's1', version: 'opencode v2.0.19' });
  assert.equal(usage, null);
});

test('OpenCode preserves inclusive per-request samples when pricing a run total', () => {
  const usage = parseOpenCodeUsageExport({ info: { id: 's1' }, messages: [
    ocMessage('assistant-1', { input: 12, output: 3, reasoning: 1, cache: { read: 2, write: 0 } }),
    ocMessage('assistant-2', { input: 120, output: 4, reasoning: 1, cache: { read: 20, write: 0 } }),
  ] }, { model: 'muse/spark', sessionId: 's1', version: 'opencode v2.0.19' });
  assert.equal(usage.scope, 'cumulative');
  assert.equal(usage.input_tokens, 154);
  assert.equal(usage.request_usage.length, 2);
  assert.deepEqual(usage.request_usage.map((request) => request.input_tokens), [14, 140]);
  assert.deepEqual(usage.request_usage.map((request) => request.output_tokens), [4, 5]);
  assert.deepEqual(usage.request_usage.map((request) => request.model), ['muse/spark', 'muse/spark']);
});

test('OpenCode leaves billable totals unknown when export partitions are absent or version is unverified', () => {
  const missing = parseOpenCodeUsageExport({ info: { id: 's1' }, messages: [
    ocMessage('assistant-1', { input: 12, output: 3, cache: { read: 2 } }),
  ] }, { sessionId: 's1', version: 'opencode v2.0.19' });
  assert.equal(missing.input_tokens, undefined);
  assert.equal(missing.output_tokens, undefined);
  assert.equal(missing.complete, false);

  for (const version of ['1.18.33', 'opencode v2.1.0']) {
    const unverified = parseOpenCodeUsageExport({ info: { id: 's1' }, messages: [] }, { model: 'muse/spark', sessionId: 's1', version });
    assert.equal(unverified.scope, 'unknown');
    assert.equal(unverified.trusted, false);
    assert.equal(unverified.complete, false);
  }
});
