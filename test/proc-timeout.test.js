import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { superviseWorker } from '../src/proc.js';

test('zero worker timeout allows normal completion instead of immediate termination', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 150)'], { detached: true });
  let reason;
  const supervisor = superviseWorker(child, { timeoutMs: 0, onTimeout: value => { reason = value; } });
  const [code, signal] = await once(child, 'close');
  supervisor.clear();
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.equal(reason, undefined);
});

test('positive worker timeout still stops an overlong worker', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true });
  let reason;
  const supervisor = superviseWorker(child, { timeoutMs: 100, onTimeout: value => { reason = value; } });
  await once(child, 'close');
  supervisor.clear();
  assert.equal(reason, 'limit');
});
