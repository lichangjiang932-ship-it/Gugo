import { resetMutationVerificationRecovery } from './loop/mutationVerificationRecovery.js'
import { normalizeModelInvocation } from './loop/modelInvocationCheckpoint.js'

export const MAX_FAILED_TURN_RETRIES = 1

export function isReasoningRunawayFailure(payload) {
  return payload?.code === 'REASONING_RUNAWAY'
    && payload.incompleteReason === 'reasoning_runaway'
    && payload.error?.code === payload.code
    && payload.error.incompleteReason === payload.incompleteReason
    && payload.error.retryable === false
    && payload.error.manualRetryable !== false
}

export function hasSettledReasoningRunaway({ modelInvocation, compactionCheckpoint, iterations, toolCalls } = {}) {
  const invocation = normalizeModelInvocation(modelInvocation)
  return invocation?.status === 'failed'
    && invocation.errorCode === 'REASONING_RUNAWAY'
    && invocation.iteration === iterations
    && !modelInvocation.reconciliation
    && !modelInvocation.modelRequestDiagnostics
    && compactionCheckpoint?.modelInvocation == null
    && Array.isArray(toolCalls) && toolCalls.length === 0
}

// Also recognizes the old terminal checkpoint, which had reasoningRunaway but
// did not advertise manualRetryable. An error code alone grants no permission.
export function canRetryReasoningRunawayCheckpoint(checkpoint, failureSequence) {
  const state = checkpoint?.state
  return Number.isInteger(checkpoint?.eventSequence)
    && checkpoint.eventSequence < failureSequence
    && state?.final?.incomplete === true
    && state.final.reasoningRunaway === true
    && state.final.code === 'REASONING_RUNAWAY'
    && state.final.reason === 'reasoning_runaway'
    && (state.completionGuards?.reasoningRunawayRetries ?? 0) === 0
    && Array.isArray(state.messages) && state.messages.length > 0
    && hasSettledReasoningRunaway(state)
}

export function failureSupportsFailedRetry(failurePayload) {
  const failure = failurePayload?.error
  if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false
  return failure.retryable === true || failure.manualRetryable === true
}

export function failureAllowsFailedRetry(failurePayload, attemptPayload) {
  const failure = failurePayload?.error
  if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false
  if (failure.code === 'REASONING_RUNAWAY') {
    // Historical eligibility is re-proved in the atomic retry transaction.
    return attemptPayload?.manualRetry === true && isReasoningRunawayFailure(failurePayload)
  }
  return attemptPayload?.manualRetry === true
    ? failure.manualRetryable === true
    : failure.retryable === true
}

export function resetManualRetryVerificationBudget(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state || null
  // A reasoning stop did not exhaust a tool or verification budget.
  if (state.completionGuards?.reasoningRunawayRetries > 0) return state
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
