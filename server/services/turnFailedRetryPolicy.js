import { isLegacyReasoningBudgetStop } from '../../shared/turnFailureCodes.js'
import { resetMutationVerificationRecovery } from './loop/mutationVerificationRecovery.js'
import { normalizeModelInvocation } from './loop/modelInvocationCheckpoint.js'
import { createDraftLedger } from './loop/textDraft.js'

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

// Older builds reported a length stop with no output as model_output_truncated.
// The event only nominates a retry. The transaction verifies the actual
// response and the owner-bound draft again before retiring that request.
export function isDraftBudgetFailure(payload) {
  const failure = payload?.error
  if (payload?.code !== 'AGENT_BUDGET_EXHAUSTED' || failure?.code !== payload.code
    || failure.retryable !== false || failure.incompleteReason !== payload.incompleteReason) return false
  return (failure.incompleteReason === 'reasoning_exhausted' && failure.manualRetryable === true)
    || (failure.incompleteReason === 'model_output_truncated'
      && isLegacyReasoningBudgetStop(payload.partialText))
}

export function canResumeDraftBudget(state, scope) {
  const invocation = normalizeModelInvocation(state?.modelInvocation)
  const response = invocation?.response
  if (invocation?.status !== 'completed' || invocation.iteration !== state.iterations
    || state.modelInvocation.reconciliation || state.modelInvocation.modelRequestDiagnostics
    || state.compactionCheckpoint?.modelInvocation || state.appliedSteeringIds?.length
    || !Array.isArray(state.toolCalls) || state.toolCalls.length || state.artifactIds?.length
    || response?.finishReason !== 'length' || response.content.trim() || response.toolCalls.length
    || response.budgetFailure?.kind !== 'reasoning_exhausted'
    || !state.completionGuards?.requiredArtifactTools?.includes('create_html_app')) return false
  const job = { origin: 'chat', userId: scope.userId, sessionId: scope.sessionId, id: scope.turnId }
  const ledger = state.completionGuards.draftLedger
  const parts = createDraftLedger(job, ledger).read(job)
  return Boolean(parts?.size && parts.size === ledger.parts.length && !parts.has('page_end')
    && /<body\b[^>]*>\s*$/iu.test(parts.get('page_head') || ''))
}

// A user-initiated draft migration carries only text, never executable
// proposals. Re-prove the complete tool history against the saved ledger.
export function hasOnlyPrivateDraftWork(state, events, scope) {
  const guards = state?.completionGuards
  if (!guards?.resumeDraft || state.modelInvocation || state.compactionCheckpoint || state.toolCalls?.length
    || state.artifactIds?.length || guards.mutationExecutionObserved || guards.pendingMutationVerification
    || state.progress?.changedFiles?.length || state.appliedSteeringIds?.length) return false
  const job = { origin: 'chat', userId: scope.userId, sessionId: scope.sessionId, id: scope.turnId }
  const ledger = guards.draftLedger
  const parts = createDraftLedger(job, ledger).read(job)
  if (!parts?.size || parts.size !== ledger.parts.length) return false
  if (!Array.isArray(state.progress?.observedCallIds) || !state.progress.observedCallIds.length) return false
  const pending = new Set(state.progress.observedCallIds)
  const drafts = new Map(ledger.parts.map(part => [part.key, part.digest]))
  for (const { type, payload } of events) {
    if (type === 'turn.blocked' || type === 'turn.cancelled') return false
    if (!type.startsWith('tool.')) continue
    if (!['manage_todos', 'draft_text'].includes(payload?.name) || !pending.has(payload.toolCallId)) return false
    if (type !== 'tool.completed') continue
    const result = payload.result
    if (result?.ok !== true || result.executed === false || result.requiresUserVerification || result.denied
      || result.cancelled || result.interrupted || result.dryRun || result.dry_run) return false
    pending.delete(payload.toolCallId)
    if (payload.name === 'draft_text') {
      if (result.published !== false || drafts.get(result.key) !== result.digest) return false
      drafts.delete(result.key)
    }
  }
  return !pending.size && !drafts.size
}

export function validDraftBudgetCheckpoint(checkpoint, failureSequence, scope) {
  const state = checkpoint?.state
  return Number.isInteger(checkpoint?.eventSequence) && checkpoint.eventSequence < failureSequence
    && state?.final?.incomplete === true && state.final.code === 'AGENT_BUDGET_EXHAUSTED'
    && ['reasoning_exhausted', 'model_output_truncated'].includes(state.final.reason)
    && canResumeDraftBudget(state, scope)
}

export function failureSupportsFailedRetry(failurePayload) {
  const failure = failurePayload?.error
  if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false
  return failure.retryable === true || failure.manualRetryable === true || isDraftBudgetFailure(failurePayload)
}

export function failureAllowsFailedRetry(failurePayload, attemptPayload) {
  const failure = failurePayload?.error
  if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false
  if (failure.code === 'REASONING_RUNAWAY') {
    // Historical eligibility is re-proved in the atomic retry transaction.
    return attemptPayload?.manualRetry === true && isReasoningRunawayFailure(failurePayload)
  }
  if (failure.code === 'AGENT_BUDGET_EXHAUSTED') {
    return attemptPayload?.manualRetry === true && isDraftBudgetFailure(failurePayload)
  }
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
      consecutiveAuthoringErrors: 0,
      repeatedCallStreak: 0,
      lastSignature: null,
      recentSignatures: [],
      recentObservationSignatures: [],
      recentObservationTargets: [],
      failedTools: {},
      firedToolAdvisoryThresholds: {},
      pendingToolAdvisoryThresholds: {},
      scopedFailureEpisodes: [],
    } } : {}),
    completionGuards: {
      ...state.completionGuards,
      mutationVerificationRetries: 0,
      finalAnswerClaimAuditRetries: 0,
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
