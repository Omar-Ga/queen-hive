import test from 'node:test';
import assert from 'node:assert/strict';
import { collectUsage, priceUsage } from './accounting.js';

test('cumulative final totals replace same-session streamed usage and dedupe repeated totals', () => {
  const request = { provider: 'openai', model: 'gpt-6.1-sol', session_id: 's1', scope: 'per-request', input_tokens: 10, output_tokens: 2 };
  const first = { provider: 'openai', model: 'gpt-6.1-sol', session_id: 's1', scope: 'cumulative', input_tokens: 100, output_tokens: 20, cache_read_tokens: 5 };
  const second = { ...first, input_tokens: 120, output_tokens: 25 };
  assert.deepEqual(collectUsage([request, first, second]), [second]);
  assert.equal(priceUsage([request, first, second]).models[0].inputTokens, 120);
});

test('distinct request records with identical counters remain distinct and reasoning is not charged twice', () => {
  const usage = { provider: 'google', model: 'gemini-3.8-flash-high', scope: 'per-request', input_tokens: 100, output_tokens: 20, cached_input_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 12 };
  const result = priceUsage([usage, { ...usage }]);
  assert.equal(result.models[0].requestCount, 2);
  assert.equal(result.models[0].reasoningTokens, 24);
  assert.equal(result.standard_api_equivalent_usd.min, 0.0003);
});

test('cached input aliases are counted once and missing cache categories produce a defensible range', () => {
  const known = priceUsage([{ provider: 'openai', model: 'gpt-6.1-sol', scope: 'per-request', input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 }]);
  assert.equal(known.models[0].cacheReadTokens, 50);
  assert.equal(known.standard_api_equivalent_usd.min, 0.000205);
  const unknown = priceUsage([{ provider: 'openai', model: 'gpt-6.1-sol', scope: 'per-request', input_tokens: 100, output_tokens: 10 }]);
  assert.equal(unknown.status, 'range');
  assert.ok(unknown.standard_api_equivalent_usd.min < unknown.standard_api_equivalent_usd.max);
});

test('unknown cumulative request context spans short and long rates', () => {
  const result = priceUsage([{ provider: 'openai', model: 'gpt-6.1-sol', scope: 'cumulative', input_tokens: 300000, output_tokens: 100 }]);
  assert.equal(result.status, 'range');
  assert.ok(result.standard_api_equivalent_usd.max > result.standard_api_equivalent_usd.min);
});

test('contributor execution uses standard API equivalent as primary and exposes contributor equivalent separately', () => {
  const result = priceUsage([{ provider: 'opencode', model: 'muse-spark-1.3-contributor-free', scope: 'per-request', input_tokens: 1_000_000, output_tokens: 1_000_000, cached_input_tokens: 0, provider_cost_usd: 0.4 }]);
  assert.equal(result.standard_api_equivalent_usd.min, 5.5);
  assert.ok(Math.abs(result.contributor_equivalent_usd.min - 0.3) < 1e-12);
  assert.equal(result.actual_provider_reported_usd.amount, 0.4);
});

test('missing usage stays inconclusive rather than becoming zero cost', () => {
  assert.equal(priceUsage([]).status, 'inconclusive');
  assert.equal(priceUsage([]).standard_api_equivalent_usd, null);
  assert.equal(priceUsage([{ provider: 'unknown', model: 'unknown' }]).status, 'inconclusive');
});

test('assistant-reported usage is retained as unknown and never priced', () => {
  const result = priceUsage([{ provider: 'openai', model: 'gpt-6.1-sol', scope: 'unknown', trusted: false, input_tokens: 1000, output_tokens: 500 }]);
  assert.equal(result.status, 'inconclusive');
  assert.equal(result.standard_api_equivalent_usd, null);
  assert.ok(result.models[0].unknown.some((entry) => entry.reason === 'usage is untrusted'));
});
