// A validated execution-bound CLI submission owns the report; native failures
// must be checked by the adapter before calling this helper.
export function resolveWorkerCompletion(candidate, getRecordedResult, completionMode) {
  const recorded = getRecordedResult?.();
  if (completionMode === 'control-only') {
    if (!recorded) {
      const error = new Error('Before-run execution ended without an explicit CLI decision.');
      error.code = 'before_run_decision_missing';
      throw error;
    }
    return recorded;
  }
  if (!recorded) return candidate;
  if (candidate?.status === 'blocked') return candidate;
  if (recorded.status === 'blocked') return recorded;
  if (candidate?.loop != null && candidate.loop.decision !== recorded.loop?.decision) {
    throw new Error('Worker returned conflicting loop decisions.');
  }
  return recorded;
}
