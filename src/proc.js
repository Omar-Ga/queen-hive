// Process-tree termination helper (Task 2 durable execution control).
//
// Workers run with `detached: true` so each CLI owns a process group whose ID
// equals the direct child's PID. Terminating the negative PGID stops the CLI
// and any grandchildren it spawned (e.g. a provider that forks helpers).
// Falls back to direct `child.kill()` when group kill is unavailable.
//
// Escalation caveat: the direct child may exit promptly on SIGTERM while a
// descendant ignores SIGTERM and keeps running. A later SIGKILL must target
// the *original process group* even though the leader's ChildProcess object
// now reports exitCode/signalCode. killProcessTree() below refuses to signal
// via an exited child object, so escalation paths must capture the pgid at
// spawn time and use killProcessGroup() instead. Escalation is only ever
// sent within a short bounded grace window after the initial kill, which
// keeps the theoretical PID/group-ID reuse window negligible.

import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';

// Windows has no process groups or SIGTERM for other processes: `taskkill /T
// /F` ends the process and every descendant it can still find from it. Every
// stop there is therefore immediate, and descendants of an already-exited
// leader cannot be found.
const isWindows = process.platform === 'win32';
function taskkillTree(pid) {
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); return true; }
  catch { return false; }
}

export function killProcessTree(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode) return false;
  if (isWindows) return typeof child.pid === 'number' && child.pid > 0 && taskkillTree(child.pid);
  try {
    if (typeof child.pid === 'number' && child.pid > 0) {
      process.kill(-child.pid, signal);
      return true;
    }
  } catch {}
  try {
    child.kill(signal);
    return true;
  } catch {
    return false;
  }
}

// Signal a process group by ID, regardless of whether the group leader is
// still alive. Returns true when the signal was delivered to at least one
// group member, false when the group no longer exists (ESRCH) or the ID is
// invalid. Callers must only use pgids captured at spawn time and only
// within a short escalation window to avoid hitting a reused ID.
export function killProcessGroup(pgid, signal = 'SIGTERM') {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  if (isWindows) return taskkillTree(pgid);
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    return false;
  }
}

// Non-signaling existence probe for a process group: true while at least one
// member exists (EPERM counts as alive), false once the group is gone.
export function processGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(isWindows ? pgid : -pgid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'EPERM') return true;
    return false;
  }
}

const TIMEOUT_KILL_GRACE_MS = (() => {
  const value = Number(process.env.QUEEN_CANCEL_KILL_GRACE_MS);
  return Number.isFinite(value) && value >= 0 ? value : 5_000;
})();
const EXIT_DRAIN_GRACE_MS = 2_000;
const WORKER_IDLE_TIMEOUT_MS = (() => {
  const value = Number(process.env.QUEEN_WORKER_IDLE_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 0 ? value : 10 * 60_000;
})();
export const describeStop = (label, reason, timeoutLabel) => (reason === 'idle'
  ? `${label} produced no output for ${Math.round(WORKER_IDLE_TIMEOUT_MS / 1000)}s and was stopped as stalled.`
  : `${label} exceeded the ${timeoutLabel} time limit.`);
const MAX_STDERR_LOG_BYTES = 1_000_000;

// Shared worker supervision for every adapter.
//
// Time limit: signal the process group captured at spawn (not the child
// object, which refuses once the leader has exited) and escalate to SIGKILL
// after a bounded grace, so a SIGTERM-ignoring worker cannot pin the job.
//
// Exit drain: 'close' waits for every holder of the stdio pipes. A worker that
// exits while a background descendant keeps stdout open would otherwise never
// settle; shortly after the leader exits the pipes are released so the result
// already read is evaluated on its own merits.
//
// Stderr: content is untrusted and never forwarded, but a bounded private
// copy is kept on disk so a nonzero exit can be diagnosed afterwards.
export function superviseWorker(child, { timeoutMs, onTimeout, stderrPath = null } = {}) {
  const pgid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null;
  const signalTree = (signal) => {
    if (pgid && killProcessGroup(pgid, signal)) return;
    try { child.kill(signal); } catch {}
  };
  const releasePipes = () => { try { child.stdout?.destroy(); } catch {} try { child.stderr?.destroy(); } catch {} };
  let drainTimer = null;
  let stopped = false;
  const stop = (reason) => {
    if (stopped) return;
    stopped = true;
    onTimeout?.(reason);
    signalTree('SIGTERM');
    const killTimer = setTimeout(() => { signalTree('SIGKILL'); releasePipes(); }, TIMEOUT_KILL_GRACE_MS);
    killTimer.unref?.();
  };
  // Zero disables the wall-clock limit for externally monitored workers.
  const timeoutTimer = timeoutMs === 0 ? null : setTimeout(() => stop('limit'), timeoutMs);
  // Stall watchdog: a worker that emits nothing at all on stdout or stderr
  // for the idle window is stopped instead of holding the job until the
  // full time limit. QUEEN_WORKER_IDLE_TIMEOUT_MS=0 disables it.
  let idleTimer = null;
  const touch = () => {
    if (!WORKER_IDLE_TIMEOUT_MS || stopped) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stop('idle'), WORKER_IDLE_TIMEOUT_MS);
  };
  child.stdout?.on('data', touch);
  child.stderr?.on('data', touch);
  touch();
  child.once('exit', () => { drainTimer = setTimeout(releasePipes, EXIT_DRAIN_GRACE_MS); });

  let log = null;
  if (stderrPath && child.stderr) {
    let written = 0;
    try {
      log = createWriteStream(stderrPath, { mode: 0o600 });
      log.on('error', () => { log = null; });
      child.stderr.on('data', (chunk) => {
        if (!log || written >= MAX_STDERR_LOG_BYTES) return;
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        const slice = data.subarray(0, MAX_STDERR_LOG_BYTES - written);
        written += slice.length;
        log.write(slice);
      });
    } catch { log = null; }
  }
  const clear = () => {
    clearTimeout(timeoutTimer);
    clearTimeout(idleTimer);
    if (drainTimer) clearTimeout(drainTimer);
    try { log?.end(); } catch {}
  };
  child.once('close', clear);
  child.once('error', clear);
  return { clear };
}
