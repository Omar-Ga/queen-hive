const TOKEN_FIELDS = {
  input_tokens: ['input_tokens', 'inputTokens', 'input', 'prompt_tokens', 'promptTokens', 'promptTokenCount'],
  output_tokens: ['output_tokens', 'outputTokens', 'output', 'completion_tokens', 'completionTokens', 'candidatesTokenCount'],
  cached_input_tokens: ['cached_input_tokens', 'cachedInputTokens', 'cached_tokens', 'cachedTokens', 'cachedContentTokenCount'],
  cache_read_tokens: ['cache_read_tokens', 'cacheReadTokens'],
  cache_write_tokens: ['cache_write_tokens', 'cacheWriteTokens', 'cache_write_input_tokens', 'cacheWriteInputTokens'],
  reasoning_tokens: ['reasoning_tokens', 'reasoningTokens', 'reasoning_output_tokens', 'thinking_tokens', 'thinkingTokens', 'reasoning', 'thoughtsTokenCount'],
};

function numeric(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function money(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function firstNumber(source, names) {
  for (const name of names) {
    const value = numeric(source?.[name]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function getNested(source, dotted) {
  return dotted.split('.').reduce((value, key) => value?.[key], source);
}

export function normalizeUsageSample(value, metadata = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.identity_consistent === false) {
    return { scope: 'unknown', source: String(value.source || metadata.source || 'inconsistent-usage-identity'), complete: false, identity_consistent: false };
  }
  const sample = {};
  for (const [field, aliases] of Object.entries(TOKEN_FIELDS)) {
    let found = firstNumber(value, aliases);
    if (found === undefined && field === 'cached_input_tokens') {
      found = firstNumber(getNested(value, 'input_tokens_details'), ['cached_tokens'])
        ?? firstNumber(getNested(value, 'prompt_tokens_details'), ['cached_tokens'])
        ?? firstNumber(getNested(value, 'cache'), ['read']);
    }
    if (found === undefined && field === 'cache_read_tokens') found = firstNumber(getNested(value, 'cache'), ['read']);
    if (found === undefined && field === 'cache_write_tokens') found = firstNumber(getNested(value, 'cache'), ['write']);
    if (found === undefined && field === 'reasoning_tokens') found = firstNumber(getNested(value, 'completion_tokens_details'), ['reasoning_tokens']);
    if (found !== undefined) sample[field] = found;
  }

  const input = sample.input_tokens;
  if (input !== undefined && sample.cached_input_tokens !== undefined && sample.cache_read_tokens === undefined) {
    sample.cache_read_tokens = sample.cached_input_tokens;
  }
  if (typeof value.candidatesTokenCount === 'number' && typeof value.thoughtsTokenCount === 'number'
      && value.output_tokens === undefined && value.outputTokens === undefined) {
    const billedOutput = value.candidatesTokenCount + value.thoughtsTokenCount;
    if (Number.isSafeInteger(billedOutput) && billedOutput >= 0) sample.output_tokens = billedOutput;
  }
  const reportedCost = money(value.provider_cost_usd ?? value.cost_usd);
  if (reportedCost !== undefined) sample.provider_cost_usd = reportedCost;
  else if (money(value.cost) !== undefined && metadata.costCurrency === 'USD') {
    sample.provider_cost_usd = value.cost;
  }

  if (!Object.keys(sample).some((key) => key.endsWith('_tokens')) && sample.provider_cost_usd === undefined) return null;
  const model = value.model ?? value.model_id ?? value.modelID ?? metadata.model;
  const provider = value.provider ?? value.provider_id ?? value.providerID ?? metadata.provider;
  const sessionId = value.session_id ?? value.sessionID ?? metadata.sessionId;
  const scope = ['per-request', 'cumulative', 'unknown'].includes(value.scope) ? value.scope : (metadata.scope || 'unknown');
  const trusted = value.trusted !== false && metadata.trusted !== false;
  const requestUsage = Array.isArray(value.request_usage) ? value.request_usage.map((record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    const compact = {};
    for (const field of Object.keys(TOKEN_FIELDS)) {
      const tokenCount = numeric(record[field]);
      if (tokenCount !== undefined) compact[field] = tokenCount;
    }
    if (typeof record.model === 'string') compact.model = record.model;
    if (typeof record.provider === 'string') compact.provider = record.provider;
    const cost = money(record.provider_cost_usd);
    if (cost !== undefined) compact.provider_cost_usd = cost;
    const sampleId = record.sample_id ?? record.sampleId;
    if (typeof sampleId === 'string' && sampleId) compact.sample_id = sampleId;
    return Object.keys(compact).length ? compact : null;
  }).filter(Boolean) : undefined;
  return {
    ...sample,
    ...(typeof provider === 'string' && provider ? { provider } : {}),
    ...(typeof model === 'string' && model ? { model } : {}),
    ...(typeof sessionId === 'string' && sessionId ? { session_id: sessionId } : {}),
    ...(requestUsage?.length ? { request_usage: requestUsage } : {}),
    scope,
    ...(['execution', 'session', 'unknown'].includes(value.accounting_scope ?? metadata.accounting_scope) ? { accounting_scope: value.accounting_scope ?? metadata.accounting_scope } : {}),
    source: String(value.source || metadata.source || 'adapter'),
    trusted,
    ...(typeof metadata.sampleId === 'string' && metadata.sampleId ? { sample_id: metadata.sampleId } : {}),
    complete: trusted && value.complete !== false && sample.input_tokens !== undefined && sample.output_tokens !== undefined
      && sample.cache_read_tokens !== undefined && sample.cache_write_tokens !== undefined,
  };
}

function sumKnown(samples, field) {
  const values = samples.map((sample) => sample[field]);
  return values.every((value) => Number.isSafeInteger(value))
    ? values.reduce((sum, value) => sum + value, 0)
    : undefined;
}

export function aggregateUsageSamples(rawSamples, metadata = {}) {
  const seen = new Set();
  const samples = [];
  for (const raw of rawSamples || []) {
    const sample = normalizeUsageSample(raw.value ?? raw, {
      ...metadata,
      ...(raw.metadata || {}),
      sampleId: raw.sampleId ?? raw.metadata?.sampleId,
      source: raw.source ?? raw.metadata?.source ?? metadata.source,
      scope: raw.scope ?? raw.metadata?.scope ?? metadata.scope,
    });
    if (!sample) continue;
    const dedupeKey = sample.sample_id ? `${sample.session_id || ''}:${sample.sample_id}` : null;
    if (dedupeKey && seen.has(dedupeKey)) continue;
    if (dedupeKey) seen.add(dedupeKey);
    samples.push(sample);
  }
  if (!samples.length) return null;
  if (samples.some((sample) => sample.identity_consistent === false)) {
    return { scope: 'unknown', source: 'inconsistent-usage-identity', complete: false, identity_consistent: false };
  }

  for (const field of ['model', 'provider', 'session_id', 'accounting_scope']) {
    const identities = new Set(samples.map((sample) => sample[field]).filter(Boolean));
    if (identities.size > 1) {
      return { scope: 'unknown', source: 'inconsistent-usage-identity', complete: false, identity_consistent: false };
    }
  }

  const cumulative = samples.filter((sample) => sample.scope === 'cumulative');
  const perRequest = samples.filter((sample) => sample.scope === 'per-request');
  let chosen;
  if (cumulative.length) {
    // Cumulative provider snapshots supersede earlier snapshots; never add them.
    chosen = cumulative.at(-1);
  } else if (perRequest.length === samples.length) {
    chosen = { ...perRequest.at(-1) };
    for (const field of Object.keys(TOKEN_FIELDS)) {
      const total = sumKnown(perRequest, field);
      if (total !== undefined) chosen[field] = total;
      else delete chosen[field];
    }
    const costs = perRequest.map((sample) => sample.provider_cost_usd);
    if (costs.every((value) => typeof value === 'number')) chosen.provider_cost_usd = costs.reduce((sum, value) => sum + value, 0);
    else delete chosen.provider_cost_usd;
    if (perRequest.length > 1) {
      chosen.request_usage = perRequest.map((sample) => Object.fromEntries([
        ...Object.keys(TOKEN_FIELDS).filter((field) => sample[field] !== undefined).map((field) => [field, sample[field]]),
        ...(sample.provider ? [['provider', sample.provider]] : []),
        ...(sample.model ? [['model', sample.model]] : []),
        ...(sample.provider_cost_usd !== undefined ? [['provider_cost_usd', sample.provider_cost_usd]] : []),
        ...(sample.sample_id ? [['sample_id', sample.sample_id]] : []),
      ]));
      chosen.scope = 'cumulative';
    }
  } else if (samples.length === 1) {
    chosen = samples[0];
  } else {
    // Unknown/mixed scopes cannot be safely summed or compared as a total.
    chosen = { ...samples.at(-1) };
    for (const field of [...Object.keys(TOKEN_FIELDS), 'provider_cost_usd']) delete chosen[field];
    chosen.complete = false;
    chosen.scope = 'unknown';
  }
  delete chosen.sample_id;
  chosen.complete = chosen.trusted !== false && samples.every((sample) => sample.complete)
    && chosen.input_tokens !== undefined && chosen.output_tokens !== undefined
    && chosen.cache_read_tokens !== undefined && chosen.cache_write_tokens !== undefined;
  chosen.identity_consistent = true;
  return chosen;
}
