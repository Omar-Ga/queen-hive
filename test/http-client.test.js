import test from 'node:test';
import assert from 'node:assert/strict';
import { requestJson, HttpError } from '../src/http-client.js';

test('HTTP reads retry transient network/status failures with bounded attempts', async () => {
  let calls = 0;
  const result = await requestJson('http://queen.test/status', {
    retryDelays: [0],
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return calls === 2 ? new Response('{}', { status: 503 }) : Response.json({ status: 'running' });
    },
  });
  assert.deepEqual(result, { status: 'running' });
  assert.equal(calls, 3);
});

test('idempotent POST retries preserve exact serialized bytes and headers', async () => {
  const observed = [];
  const body = JSON.stringify({ submission_id: 'stable-id', work_order: 'line one\nline two' });
  await requestJson('http://queen.test/submit', {
    method: 'POST', idempotent: true, body, headers: { 'content-type': 'application/json' }, retryDelays: [0],
    fetchImpl: async (_url, options) => {
      observed.push({ body: options.body, headers: options.headers });
      if (observed.length === 1) throw new TypeError('response dropped after acceptance');
      return Response.json({ job_id: 'job-1' });
    },
  });
  assert.equal(observed.length, 2);
  assert.deepEqual(observed[0], observed[1]);
  assert.equal(observed[1].body, body);
});

test('writes without idempotency and permanent errors never retry', async () => {
  for (const [method, idempotent, status] of [['POST', false, 503], ['PUT', false, 503], ['GET', false, 401], ['POST', true, 409]]) {
    let calls = 0;
    await assert.rejects(requestJson('http://queen.test/request', {
      method, idempotent, retryDelays: [0],
      fetchImpl: async () => { calls += 1; return Response.json({ error: 'rejected' }, { status }); },
    }), (error) => error instanceof HttpError && error.status === status);
    assert.equal(calls, 1);
  }
});

test('unreadable accepted response retries safely and exhaustion remains an error', async () => {
  let calls = 0;
  await assert.rejects(requestJson('http://queen.test/submit', {
    method: 'POST', idempotent: true, attempts: 2, retryDelays: [0],
    fetchImpl: async () => { calls += 1; return new Response('{'); },
  }), /unreadable JSON/);
  assert.equal(calls, 2);
});

test('caller cancellation stops retries immediately', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(requestJson('http://queen.test/status', {
    signal: controller.signal, retryDelays: [0],
    fetchImpl: async () => { calls += 1; controller.abort(); throw new Error('aborted'); },
  }), /Cannot reach Queen/);
  assert.equal(calls, 1);
});
