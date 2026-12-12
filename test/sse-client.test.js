import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { MAX_SSE_QUEUED_BYTES, createSseSink } from '../src/sse-client.js';

function fakeRes(writeBehavior = true) {
  const emitter = new EventEmitter();
  const res = {
    writableEnded: false,
    destroyed: false,
    writes: [],
    destroyCalls: 0,
    writeBehavior,
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emitDrain: () => emitter.emit('drain'),
    emitClose: () => emitter.emit('close'),
    write(frame) {
      this.writes.push(frame);
      return typeof this.writeBehavior === 'function' ? this.writeBehavior(frame) : this.writeBehavior;
    },
    destroy() {
      this.destroyCalls += 1;
      this.destroyed = true;
      emitter.emit('close');
    },
  };
  return res;
}

test('sse sink: healthy client accepts frames without queue growth', () => {
  const res = fakeRes(true);
  const sink = createSseSink(res);
  for (let i = 0; i < 100; i += 1) {
    assert.equal(sink.write(`event: job-updated\ndata: {"n":${i}}\n\n`), true);
  }
  assert.equal(sink.queuedBytes(), 0);
  assert.equal(sink.isClosed(), false);
  assert.equal(res.destroyCalls, 0);
});

test('sse sink: persistently slow client is dropped at the cap', () => {
  const res = fakeRes(false);
  const sink = createSseSink(res, { maxQueuedBytes: 1000 });
  const frame = `event: job-updated\ndata: {"pad":"${'x'.repeat(400)}"}\n\n`;
  assert.ok(Buffer.byteLength(frame) > 400 && Buffer.byteLength(frame) < 1000);
  assert.equal(sink.write(frame), true);
  assert.equal(sink.write(frame), true);
  assert.ok(sink.queuedBytes() > 0);
  assert.equal(sink.write(frame), false, 'expected the backlog cap to drop the slow client');
  assert.equal(res.destroyCalls, 1);
  assert.equal(sink.isClosed(), true);
  assert.equal(sink.write(frame), false, 'expected no further writes after the drop');
});

test('sse sink: drain resets the backlog for a recovered client', () => {
  const res = fakeRes(false);
  const sink = createSseSink(res, { maxQueuedBytes: 1000 });
  const frame = `event: job-updated\ndata: {"pad":"${'y'.repeat(400)}"}\n\n`;
  assert.equal(sink.write(frame), true);
  assert.ok(sink.queuedBytes() > 0);
  res.emitDrain();
  assert.equal(sink.queuedBytes(), 0);
  res.writeBehavior = true;
  assert.equal(sink.write(frame), true);
  assert.equal(res.destroyCalls, 0);
});

test('sse sink: closed responses are never written to', () => {
  const res = fakeRes(true);
  res.writableEnded = true;
  const sink = createSseSink(res);
  assert.equal(sink.write('event: x\ndata: {}\n\n'), false);
  assert.equal(res.writes.length, 0);

  const res2 = fakeRes(true);
  const sink2 = createSseSink(res2);
  assert.equal(sink2.write('event: x\ndata: {}\n\n'), true);
  res2.emitClose();
  assert.equal(sink2.isClosed(), true);
  assert.equal(sink2.write('event: x\ndata: {}\n\n'), false);
});

test('sse sink: heartbeat-sized frames are bounded by the same cap', () => {
  const res = fakeRes(false);
  const sink = createSseSink(res, { maxQueuedBytes: 100 });
  assert.equal(sink.write(': ping\n\n'), true);
  assert.ok(sink.queuedBytes() > 0);
  let dropped = false;
  for (let i = 0; i < 30 && !dropped; i += 1) {
    dropped = !sink.write(': ping\n\n');
  }
  assert.equal(dropped, true, 'expected heartbeats alone to reach the backlog cap');
  assert.equal(res.destroyCalls, 1);
});

test('sse sink: default cap is generous but bounded', () => {
  assert.ok(MAX_SSE_QUEUED_BYTES >= 64 * 1024, 'expected a usable cap for healthy clients');
  assert.ok(MAX_SSE_QUEUED_BYTES <= 4 * 1024 * 1024, 'expected a real upper bound, not infinity');
});
