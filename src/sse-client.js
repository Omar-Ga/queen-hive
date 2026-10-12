// Bounded SSE client sink (Task 1 run observability).
//
// Throttling lowers write frequency, but a persistently slow client would
// still let the service accumulate unbounded queued output for it. This sink
// accounts bytes queued behind kernel backpressure (res.write() === false)
// and drops the client once its personal backlog exceeds the cap instead of
// growing without bound. Dropped clients miss live frames and recover the
// full timeline through the persisted, paginated job-events endpoint on
// reconnect. Numbers only — no frame content is ever inspected or stored.

// Generous vs the throttled live rate (one small frame per job per 500 ms
// plus immediate transitions): a healthy loopback client never approaches it.
export const MAX_SSE_QUEUED_BYTES = 256 * 1024;

export function createSseSink(res, { maxQueuedBytes = MAX_SSE_QUEUED_BYTES } = {}) {
  let queued = 0;
  let closed = false;
  const onDrain = () => { queued = 0; };
  const onClose = () => {
    closed = true;
    try { res.off?.('drain', onDrain); } catch {}
    try { res.off?.('close', onClose); } catch {}
  };
  try { res.on?.('drain', onDrain); } catch {}
  try { res.on?.('close', onClose); } catch {}

  return {
    queuedBytes: () => queued,
    isClosed: () => closed || res.writableEnded || res.destroyed,
    write(frame) {
      if (closed || res.writableEnded || res.destroyed) return false;
      let bytes = 0;
      try {
        bytes = Buffer.byteLength(frame);
      } catch {
        return false;
      }
      if (queued + bytes > maxQueuedBytes) {
        try { res.destroy(); } catch {}
        closed = true;
        return false;
      }
      let ok = false;
      try {
        ok = res.write(frame);
      } catch {
        return false;
      }
      if (!ok) queued += bytes;
      return true;
    },
  };
}
