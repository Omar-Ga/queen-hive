// Event-history visibility guard for the run timeline (Task 1).
//
// Never display another job's event history under the active job: while the
// next job's pages are still loading, when its fetch failed, or when a stale
// fetch resolves late, there is nothing safe to show — return null so the UI
// renders a loading state instead of false observability.
export function selectVisibleEvents(activeJobId, loaded) {
  if (!activeJobId || !loaded || typeof loaded !== 'object') return null;
  if (loaded.jobId !== activeJobId || !Array.isArray(loaded.events)) return null;
  return loaded.events;
}
