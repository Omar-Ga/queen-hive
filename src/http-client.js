import { setTimeout as delay } from 'node:timers/promises';

const RETRY_STATUSES = new Set([408, 429, 502, 503, 504]);

export class HttpError extends Error {
  constructor(status, body) {
    super(body?.error || `Queen service returned HTTP ${status}.`);
    this.status = status;
    this.body = body;
  }
}

// Only reads and requests with a server-enforced idempotency key may retry.
export async function requestJsonResponse(url, {
  idempotent = false, timeoutMs = 10_000, attempts = 4,
  retryDelays = [250, 500, 1_000], fetchImpl = fetch, validateBody, ...options
} = {}) {
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new Error('Request attempts must be a positive integer.');
  const method = (options.method || 'GET').toUpperCase();
  const limit = method === 'GET' || method === 'HEAD' || idempotent ? attempts : 1;
  for (let attempt = 0; attempt < limit; attempt += 1) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let response;
    try {
      response = await fetchImpl(url, { ...options, signal });
    } catch (cause) {
      if (options.signal?.aborted || attempt + 1 === limit) {
        throw new Error(`Cannot reach Queen service at ${url}: ${cause.message}`, { cause });
      }
      await delay(retryDelays[attempt] ?? retryDelays.at(-1) ?? 0, undefined, { signal: options.signal });
      continue;
    }
    if (RETRY_STATUSES.has(response.status) && attempt + 1 < limit) {
      await response.body?.cancel().catch(() => {});
      await delay(retryDelays[attempt] ?? retryDelays.at(-1) ?? 0, undefined, { signal: options.signal });
      continue;
    }
    let body;
    try { body = await response.json(); }
    catch (cause) {
      if (!response.ok) return { response, body: {} };
      if (!options.signal?.aborted && attempt + 1 < limit) {
        await delay(retryDelays[attempt] ?? retryDelays.at(-1) ?? 0, undefined, { signal: options.signal });
        continue;
      }
      throw new Error(`Queen service returned an unreadable JSON response at ${url}.`, { cause });
    }
    if (response.ok && validateBody && !validateBody(body)) {
      if (!options.signal?.aborted && attempt + 1 < limit) {
        await delay(retryDelays[attempt] ?? retryDelays.at(-1) ?? 0, undefined, { signal: options.signal });
        continue;
      }
      throw new Error(`Queen service returned an invalid receipt at ${url}; delivery is uncertain.`);
    }
    return { response, body };
  }
  throw new Error('No Queen service response received.');
}

export async function requestJson(url, options) {
  const { response, body } = await requestJsonResponse(url, options);
  if (!response.ok) throw new HttpError(response.status, body);
  return body;
}
