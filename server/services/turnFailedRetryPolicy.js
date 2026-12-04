import { resetMutationVerificationRecovery } from './loop/mutationVerificationRecovery.js'

export const MAX_FAILED_TURN_RETRIES = 1

export function failureSupportsFailedRetry(failurePayload) {
  const failure = failurePayload?.error
  if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false
  return failure.retryable === true || failure.manualRetryable === true
}

export function failureAllowsFailedRetry(failurePayload, attemptPayload) {
  const failure = failurePayload?.error
  if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false
  return attemptPayload?.manualRetry === true
    ? failure.manualRetryable === true
    : failure.retryable === true
}

export function resetManualRetryVerificationBudget(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state || null
  const repair = state.completionGuards?.taskVerificationRepair
  const resetFailures = (entries) => (Array.isArray(entries) ? entries.map((entry) => ({
    ...entry,
    failures: 0,
    lastFailureBatchId: '',
  })) : entries)
  const guard = state.loopGuard && typeof state.loopGuard === 'object' && !Array.isArray(state.loopGuard)
    ? state.loopGuard
    : null
  return {
    ...state,
    // A manual retry must start with a fresh stuck-loop budget; otherwise a turn
    // that failed on repeated calls re-fails on its first iteration.
    ...(guard ? { loopGuard: {
      ...guard,
      consecutiveErrors: 0,
      repeatedCallStreak: 0,
      failedTools: {},
    } } : {}),
    completionGuards: {
      ...state.completionGuards,
      mutationVerificationRetries: 0,
      mutationVerificationRecovery: resetMutationVerificationRecovery(state.completionGuards?.mutationVerificationRecovery),
      ...(repair && typeof repair === 'object' && !Array.isArray(repair) ? { taskVerificationRepair: {
        ...repair,
        pending: resetFailures(repair.pending),
        consecutiveFailures: 0,
        lastFailureBatchId: '',
      } } : {}),
    },
  }
}
