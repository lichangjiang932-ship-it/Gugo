import { setExecutionShortStepInstruction } from './loop/executionShortStep.js'
import { isDraftBudgetFailure, isReasoningRunawayFailure, resetManualRetryVerificationBudget } from './turnFailedRetryPolicy.js'
import { prepareRecoveredCheckpointForStreamRetry } from './turnStreamTimeoutRecovery.js'

function nextAttemptBudget(value) {
  // A manual retry opens a new enforcement window. Carry previous consumption
  // separately so it neither disappears nor immediately exhausts that window.
  const previous = value.priorUsage
  const priorUsage = {}
  for (const key of ['used', 'elapsed', 'modelMs', 'modelCalls', 'modelTokens', 'costUsd']) {
    priorUsage[key] = (Number(previous?.[key]) || 0) + (Number(value[key]) || 0)
  }
  priorUsage.costEvidenceComplete = previous?.costEvidenceComplete !== false && value.costEvidenceComplete !== false
    && (Number.isFinite(value.costUsd) || !(value.modelCalls || value.modelTokens))
  if (!priorUsage.costEvidenceComplete) priorUsage.costUsd = null
  return {
    ...value,
    priorUsage,
    used: 0,
    elapsed: 0,
    modelMs: 0,
    modelCalls: 0,
    modelTokens: 0,
    costUsd: 0,
    costEvidenceComplete: true,
  }
}

export function failedRetryCheckpointState(state, attemptPayload, failure) {
  const reasoningRunaway = isReasoningRunawayFailure(failure)
  const retryState = reasoningRunaway
    ? prepareRecoveredCheckpointForStreamRetry({ checkpointState: state, error: failure.error }).restoredCheckpointState
    : attemptPayload?.manualRetry === true ? resetManualRetryVerificationBudget(state) : state
  // The caller has re-proved the old failed invocation and the user's manual
  // retry. Retire the earlier short-step cue rather than treating this explicit
  // retry as a crash during an automatic continuation.
  if (reasoningRunaway && Array.isArray(retryState.messages)) setExecutionShortStepInstruction(retryState.messages, null)
  const iterations = Math.max(0, Number(retryState?.iterations) || 0)
  const checkpoint = {
    ...retryState,
    final: null,
    ...(reasoningRunaway ? { completionGuards: { ...retryState.completionGuards, reasoningRunawayRetries: 1 } } : {}),
    iterationWindowStart: iterations,
    retryAssistantText: String(attemptPayload?.assistantText || ''),
    retryReasoningText: String(attemptPayload?.reasoningText || ''),
    ...(state?.budget && typeof state.budget === 'object' && !Array.isArray(state.budget)
      ? { budget: nextAttemptBudget(state.budget) }
      : {}),
  }
  if (attemptPayload?.manualRetry === true && isDraftBudgetFailure(failure)) {
    delete checkpoint.modelInvocation
    delete checkpoint.compactionCheckpoint
    delete checkpoint.completionGuards.executionShortStepContinuation
    checkpoint.completionGuards.resumeDraft = true
    checkpoint.messages = [...checkpoint.messages]
    setExecutionShortStepInstruction(checkpoint.messages, null)
    checkpoint.messages.push({ role: 'system', content: 'The user resumed the interrupted page. Continue from the first missing part. Reuse saved draft keys and do not repeat completed work.' })
  }
  // Older incomplete checkpoints marked a withheld delivery as an explicit
  // empty selection. Only a required file makes that selection impossible.
  const guards = state?.completionGuards
  const required = guards?.requiredArtifactTools ?? guards?.activeArtifactTools
  if (state?.final?.incomplete && state.artifactIds?.length
    && Array.isArray(state.deliveryArtifactIds) && state.deliveryArtifactIds.length === 0) {
    if (required?.length) delete checkpoint.deliveryArtifactIds
    else if (reasoningRunaway) checkpoint.deliveryArtifactIds = []
  }
  return checkpoint
}
