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

export function killProcessTree(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode) return false;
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
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'EPERM') return true;
    return false;
  }
}
