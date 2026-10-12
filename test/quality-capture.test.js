import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeCapturedPrompt, normalizeSoloCodexUsage } from '../benchmarks/quality/runner.mjs';
import { priceUsage } from '../benchmarks/quality/accounting.js';

const capture = fileURLToPath(new URL('../benchmarks/quality/capture.mjs', import.meta.url));

test('AGY prompt decoding preserves a multiline immediate handoff and excludes prior history', () => {
  const handoff = 'Requirement A1: preserve "quoted" path C:\\tmp\\file\nSecond line stays exact.';
  const original = `Work order text\n\nImmediate handoff:\n${handoff}`;
  const rawWire = [
    JSON.stringify({ event: 'user', message: { content: original } }),
    JSON.stringify({ event: 'assistant', message: { content: 'Prior planner chain history must not be forwarded.' } }),
  ].join('\n');
  const decoded = decodeCapturedPrompt('agy', rawWire);
  assert.equal(decoded, original);
  assert.ok(decoded.includes(handoff));
  assert.ok(!decoded.includes('Prior planner chain history'));
  assert.equal(rawWire.includes('Prior planner chain history'), true);
  assert.equal(decodeCapturedPrompt('codex', original), original);
});

test('nonmeasured OpenCode export wrapper does not wait for stdin EOF', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quality-capture-test-'));
  try {
    const fake = path.join(root, 'fake-cli');
    await writeFile(fake, '#!/usr/bin/env node\nprocess.stdout.write("export complete\\n");\n');
    await chmod(fake, 0o755);
    const child = spawn(process.execPath, [capture, 'export', 'session-id'], {
      env: { ...process.env, QUALITY_REAL: fake, QUALITY_NAME: 'opencode' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk));
    child.stderr.resume();
    let timer;
    const result = await Promise.race([
      new Promise((resolve) => child.once('close', (code) => resolve({ code }))),
      new Promise((resolve) => { timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ timeout: true }); }, 2_000); }),
    ]);
    clearTimeout(timer);
    assert.deepEqual(result, { code: 0 });
    assert.equal(Buffer.concat(output).toString('utf8'), 'export complete\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('solo Codex usage aliases preserve exact cache-write cost and reasoning audit', () => {
  const summary = {
    type: 'turn.completed', turn_id: 'turn-final',
    usage: {
      input_tokens: 100,
      cache_read_tokens: 10,
      cache_write_input_tokens: 20,
      output_tokens: 40,
      reasoning_output_tokens: 8,
    },
  };
  const usage = normalizeSoloCodexUsage([
    { type: 'thread.started', thread_id: 'codex-session-1' },
    summary,
    summary,
  ]);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].session_id, 'codex-session-1');
  assert.equal(usage[0].scope, 'cumulative');
  assert.equal(usage[0].cache_write_tokens, 20);
  assert.equal(usage[0].reasoning_tokens, 8);
  const cost = priceUsage(usage);
  assert.equal(cost.status, 'complete');
  assert.equal(cost.models[0].cacheWriteTokens, 20);
  assert.equal(cost.models[0].reasoningTokens, 8);
  assert.ok(Math.abs(cost.standard_api_equivalent_usd.min - 0.000591) < 1e-15);
  assert.ok(Math.abs(cost.standard_api_equivalent_usd.max - 0.000591) < 1e-15);
});
