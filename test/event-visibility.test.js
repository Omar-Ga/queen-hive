import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectVisibleEvents } from '../ui/src/state/eventVisibility.js';

const jobA = [{ seq: 1 }, { seq: 2 }];
const jobB = [{ seq: 1 }];

test('event visibility: matching job history is shown', () => {
  assert.deepEqual(selectVisibleEvents('job-a', { jobId: 'job-a', events: jobA }), jobA);
});

test('event visibility: previous job history is never shown under a new job', () => {
  assert.equal(selectVisibleEvents('job-b', { jobId: 'job-a', events: jobA }), null);
  assert.equal(selectVisibleEvents('job-a', { jobId: 'job-b', events: jobB }), null);
});

test('event visibility: loading, failed, and empty states show nothing', () => {
  assert.equal(selectVisibleEvents('job-a', null), null);
  assert.equal(selectVisibleEvents('job-a', { jobId: 'job-a', events: null }), null);
  assert.equal(selectVisibleEvents('job-a', { jobId: 'job-a' }), null);
  assert.equal(selectVisibleEvents(null, { jobId: 'job-a', events: jobA }), null);
  assert.equal(selectVisibleEvents(null, null), null);
});

test('event visibility: empty history for the right job is shown as empty', () => {
  assert.deepEqual(selectVisibleEvents('job-a', { jobId: 'job-a', events: [] }), []);
});
