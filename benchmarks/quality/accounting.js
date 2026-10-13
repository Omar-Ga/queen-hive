import pricing from './pricing.json' with { type: 'json' };

const numeric = (value) => Number.isFinite(value) && value >= 0;
export function collectUsage(records = []) {
  const valid = records.filter((record) => record && typeof record === 'object');
  const unique = valid.filter((record, index) => !record.event_id || valid.findIndex((other) => other.session_id === record.session_id && other.event_id === record.event_id) === index);
  const latestCumulative = new Map();
  const perRequest = [];
  for (const record of unique) {
    if (record.scope === 'cumulative') {
      const key = `${record.provider || ''}/${record.model || ''}/${record.session_id || 'unknown-session'}`;
      latestCumulative.set(key, record);
    } else perRequest.push(record);
  }
  const cumulativeSessions = new Set([...latestCumulative.values()].map((record) => record.session_id).filter(Boolean));
  return [...perRequest.filter((record) => !record.session_id || !cumulativeSessions.has(record.session_id)), ...latestCumulative.values()];
}

function modelKey(record) {
  const direct = `${record.provider || ''}/${record.model || ''}`.toLowerCase();
  const model = String(record.model || '').toLowerCase();
  return pricing.mappings[model] || pricing.mappings[model.replace(/-(low|medium|high|xhigh|max|ultra)$/, '')]
    || (direct.includes('gpt-6.1-sol') ? 'openai/gpt-6.1-sol' : direct.includes('gemini-3.8-flash') ? 'google/gemini-3.8-flash'
      : direct.includes('muse-spark-1.3-contributor') ? 'meta/muse-spark-1.3-contributor' : direct.includes('muse-spark-1.3') ? 'meta/muse-spark-1.3' : null);
}

function boundsFor(record, rate, context = 'short') {
  const input = record.input_tokens;
  const output = record.output_tokens;
  const read = record.cache_read_tokens ?? record.cached_input_tokens;
  const write = record.cache_write_tokens;
  if (!numeric(input) || !numeric(output)) return null;
  const readsKnown = numeric(read);
  const writesKnown = numeric(write) || rate.cache_write === undefined;
  if (readsKnown && read > input || writesKnown && write > input || readsKnown && writesKnown && read + write > input) return null;
  const contexts = context === 'unknown' && rate.long_context_multiplier ? ['short', 'long'] : [context];
  const candidates = [];
  for (const current of contexts) {
    const multiplier = current === 'long' ? rate.long_context_multiplier : null;
    const inputRate = rate.input * (multiplier?.input ?? 1);
    const readRate = (rate.cached_input ?? rate.input) * (multiplier?.cached_input ?? 1);
    const writeRate = (rate.cache_write ?? rate.input) * (multiplier?.cache_write ?? 1);
    const outputRate = rate.output * (multiplier?.output ?? 1);
    const fixedWrite = writesKnown && numeric(write) ? write : 0;
    const flexible = input - fixedWrite - (readsKnown ? read : 0);
    const fixedRead = readsKnown ? read : 0;
    const flexibleRates = readsKnown && writesKnown ? [inputRate] : readsKnown ? [inputRate, writeRate] : writesKnown ? [inputRate, readRate] : [inputRate, readRate, writeRate];
    const fixed = (fixedRead * readRate + fixedWrite * writeRate + output * outputRate) / 1_000_000;
    candidates.push(fixed + flexible * Math.min(...flexibleRates) / 1_000_000, fixed + flexible * Math.max(...flexibleRates) / 1_000_000);
  }
  return { min: Math.min(...candidates), max: Math.max(...candidates) };
}

export function priceUsage(records, { tier = 'standard' } = {}) {
  const normalized = collectUsage(records);
  const groups = new Map();
  for (const record of normalized) {
    const key = modelKey(record);
    const role = record.role || record.stage || 'unknown';
    const id = key || `${record.provider || 'unknown'}/${record.model || 'unknown'}`;
    const groupKey = `${role}:${id}`;
    const group = groups.get(groupKey) || { role, model: id, requestCount: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, unknown: [], min: 0, max: 0, priced: 0, unbounded: false, exact: true };
    group.requestCount += 1;
    if (record.trusted === false) {
      group.unknown.push({ session_id: record.session_id || null, reason: 'usage is untrusted' }); group.unbounded = true; group.exact = false;
      groups.set(groupKey, group);
      continue;
    }
    for (const [field, name] of [['input_tokens', 'inputTokens'], ['output_tokens', 'outputTokens'], ['cache_read_tokens', 'cacheReadTokens'], ['cache_write_tokens', 'cacheWriteTokens'], ['reasoning_tokens', 'reasoningTokens']]) {
      if (numeric(record[field])) group[name] += record[field];
    }
    if (!numeric(record.cache_read_tokens) && numeric(record.cached_input_tokens)) group.cacheReadTokens += record.cached_input_tokens;
    const standardKey = key === 'meta/muse-spark-1.3-contributor' ? 'meta/muse-spark-1.3' : key;
    const rate = pricing.models[standardKey];
    if (!rate || !numeric(record.input_tokens) || !numeric(record.output_tokens) || !['per-request', 'cumulative'].includes(record.scope)) {
      group.unknown.push({ session_id: record.session_id || null, reason: !rate ? 'unpriced model' : !numeric(record.input_tokens) || !numeric(record.output_tokens) ? 'missing input/output usage' : 'usage scope is unknown' }); group.unbounded = true; group.exact = false;
    }
    else {
      const threshold = rate.long_context_threshold_input_tokens;
      const maximumRequestInput = record.max_request_input_tokens;
      const context = !threshold ? 'short' : maximumRequestInput > threshold || record.scope === 'per-request' && record.input_tokens > threshold ? 'long' : ['cumulative', 'unknown'].includes(record.scope) && !numeric(maximumRequestInput) && record.input_tokens > threshold ? 'unknown' : 'short';
      const bounds = boundsFor(record, rate, context);
      if (!bounds) { group.unknown.push({ session_id: record.session_id || null, reason: 'inconsistent token categories' }); group.unbounded = true; group.exact = false; }
      else {
        group.min += bounds.min;
        group.max += bounds.max;
        group.priced += 1;
        if (bounds.min !== bounds.max) group.exact = false;
      }
    }
    groups.set(groupKey, group);
  }
  const entries = [...groups.values()].map((group) => ({
    ...group,
    bounded: !group.unbounded,
    standard_api_equivalent_usd: { min: group.min, max: group.unbounded ? null : group.max, complete: group.exact && !group.unbounded, bounded: !group.unbounded },
    ...(group.model === 'meta/muse-spark-1.3-contributor' ? { contributor_equivalent_usd: contributorCost(normalized.filter((r) => (r.role || r.stage || 'unknown') === group.role && modelKey(r) === group.model)) } : {}),
  }));
  if (!normalized.length) return { snapshot_date: pricing.snapshot_date, currency: 'USD', primary: 'Standard API-equivalent', status: 'inconclusive', standard_api_equivalent_usd: null, contributor_equivalent_usd: null, actual_provider_reported_usd: null, models: [], note: 'No usage evidence; zero cost is not assumed.', pricing_snapshot: pricing };
  const incomplete = entries.some((entry) => !entry.bounded);
  const total = entries.reduce((sum, entry) => ({ min: sum.min + entry.standard_api_equivalent_usd.min, max: entry.bounded && sum.max !== null ? sum.max + entry.standard_api_equivalent_usd.max : null }), { min: 0, max: 0 });
  const actual = normalized.map((entry) => entry.provider_cost_usd ?? entry.actual_cost_usd).filter(numeric);
  const contributor = entries.filter((entry) => entry.contributor_equivalent_usd).map((entry) => entry.contributor_equivalent_usd);
  const contributorEquivalent = contributor.length && contributor.every(Boolean) ? { min: contributor.reduce((sum, value) => sum + value.min, 0), max: contributor.reduce((sum, value) => sum + value.max, 0), complete: contributor.every((value) => value.complete) } : null;
  return { snapshot_date: pricing.snapshot_date, currency: 'USD', primary: 'Standard API-equivalent', status: incomplete ? 'inconclusive' : entries.every((entry) => entry.standard_api_equivalent_usd.complete) ? 'complete' : 'range', standard_api_equivalent_usd: incomplete ? null : { ...total, complete: entries.every((entry) => entry.standard_api_equivalent_usd.complete), bounded: true }, observed_priced_subtotal_usd: incomplete ? { min: total.min, max: total.max } : null, contributor_equivalent_usd: contributorEquivalent, actual_provider_reported_usd: actual.length ? { amount: actual.reduce((a, b) => a + b, 0), records: actual.length, complete: actual.length === normalized.length } : null, models: entries, pricing_snapshot: pricing };
}

function contributorCost(records) {
  const rate = pricing.models['meta/muse-spark-1.3-contributor'];
  if (!records.length) return null;
  const values = records.map((record) => {
    if (record.trusted === false || !['per-request', 'cumulative'].includes(record.scope)) return null;
    return boundsFor(record, rate, record.max_request_input_tokens > rate.long_context_threshold_input_tokens ? 'long' : record.scope === 'cumulative' && !numeric(record.max_request_input_tokens) ? 'unknown' : 'short');
  });
  if (values.some((value) => !value)) return null;
  return { min: values.reduce((sum, value) => sum + value.min, 0), max: values.reduce((sum, value) => sum + value.max, 0), complete: values.every((value) => value.min === value.max) };
}

export function summarizeRuns(attempts) {
  const durations = attempts.map((attempt) => attempt.elapsed_ms).filter(numeric).sort((a, b) => a - b);
  const scores = attempts.map((attempt) => attempt.score?.total).filter(numeric).sort((a, b) => a - b);
  return { attempts: attempts.length, pass_rate: attempts.length ? attempts.filter((attempt) => attempt.status === 'succeeded').length / attempts.length : null, duration_ms: durations.length ? { median: durations[Math.floor(durations.length / 2)], min: durations[0], max: durations.at(-1) } : null, score: scores.length ? { median: scores[Math.floor(scores.length / 2)], min: scores[0], max: scores.at(-1) } : null };
}

export { pricing };
