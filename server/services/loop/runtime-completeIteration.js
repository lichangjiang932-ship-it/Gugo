import { ARTIFACT_RECOVERY_PHASE_FORCE, MAX_ARTIFACT_DELIVERY_RETRIES, MAX_ARTIFACT_RECOVERY_DIAGNOSTIC_ROUNDS, MAX_DELIVERABLE_SELECTION_RETRIES } from './heuristics/constants.js'
import { hasSuccessfulDeliverableSelectionCall, mergeCompactionRecovery } from './runtimeState.js'
import { normalizeTurnLocale } from '../../../shared/turnLocale.js'
import { localizedTerminalModelText, budgetExceededCopy } from './incompleteTerminalPresentation.js'
import { absorbRefusedToolStop, finishToolStop } from './runtimeToolStop.js'
import { rethrowUnsettledSummaryFailure } from './steering.js'
import { existingHtmlOffer } from './existingHtmlDelivery.js'

const HAN_TEXT = /[\u3400-\u9fff]/u

function terminalCopy(locale) {
  if (normalizeTurnLocale(locale) === 'zh') {
    return {
      clarificationFallback: '需要你补充信息后才能继续。',
      noProgressPrompt: '工具循环因持续无进展而停止。请基于已有信息给出部分结论，不要再调用工具。',
      noProgressFallback: '（工具循环因持续无进展而停止。）',
      noProgressHint: '请停止重复调用，改用已有结果收尾或换一种方法。',
    }
  }
  return {
    clarificationFallback: 'More information is required before this task can continue.',
    noProgressPrompt: 'The tool loop stopped after making no progress. Use the available information to provide a partial conclusion in English. Do not call any tools.',
    noProgressFallback: '(The tool loop stopped after making no progress.)',
    noProgressHint: 'Stop repeating the same tool call. Use the available results to finish, or try a different approach.',
  }
}

function localizedNoProgressHint(locale, hint, fallback) {
  const value = String(hint || '').trim()
  if (!value) return ''
  return normalizeTurnLocale(locale) === 'zh'
    ? (HAN_TEXT.test(value) ? value : fallback)
    : (localizedTerminalModelText(locale, value) || fallback)
}

function updateArtifactRecovery(s) {
  const i = s.iteration

  i.artifactRecoveryExhausted = false
  i.completedArtifactCall = (toolName) => i.toolCalls.some((call) => (
    call.name === toolName
      && call.checkpointStatus === 'completed'
      && call.checkpointResult?.code !== 'tool_execution_superseded_by_steering'
  ))
  i.recoverableArtifactCall = (toolName) => i.toolCalls.some((call) => (
    call.name === toolName
      && call.checkpointStatus === 'completed'
      && call.checkpointResult?.code !== 'tool_execution_superseded_by_steering'
      && call.checkpointResult?.code !== 'artifact_replacement_not_authorized'
  ))
  i.recoveryTargetStillMissing = i.artifactRecoveryToolAtIterationStart
    && !s.deliveredArtifactTools.has(i.artifactRecoveryToolAtIterationStart)
  if (!i.batchSupersededBySteering
    && !s.hasRequiredArtifacts()
    && i.artifactRecoveryToolAtIterationStart
    && i.artifactRecoveryPhaseAtIterationStart
    && i.recoveryTargetStillMissing) {
    const targetAttempted = i.completedArtifactCall(i.artifactRecoveryToolAtIterationStart)
    if (i.artifactRecoveryPhaseAtIterationStart === ARTIFACT_RECOVERY_PHASE_FORCE
      || targetAttempted) {
      s.forcedArtifactAttemptPending = false
      s.artifactDeliveryRetries += 1
      const artifactRetryLimit = s.loopPolicyMode === 'light'
        ? Math.min(2, MAX_ARTIFACT_DELIVERY_RETRIES)
        : MAX_ARTIFACT_DELIVERY_RETRIES
      if (s.artifactDeliveryRetries >= artifactRetryLimit) {
        s.artifactRecoveryIterationLimit = 0
        i.artifactRecoveryExhausted = true
      } else {
        s.scheduleArtifactRecoveryDiagnosis(i.artifactRecoveryToolAtIterationStart)
        s.appendArtifactRecoveryDiagnosisPrompt(i.artifactRecoveryToolAtIterationStart)
      }
      i.noProgressReason = null
      i.noProgressCode = null
    } else {
      s.artifactRecoveryDiagnosticRounds += 1
      if (s.artifactRecoveryDiagnosticRounds >= MAX_ARTIFACT_RECOVERY_DIAGNOSTIC_ROUNDS) {
        s.appendForcedArtifactPrompt(i.artifactRecoveryToolAtIterationStart)
        s.scheduleForcedArtifactAttempt(i.artifactRecoveryToolAtIterationStart)
      } else {
        s.scheduleArtifactRecoveryDiagnosis(
          i.artifactRecoveryToolAtIterationStart,
          { resetRounds: false },
        )
      }
      i.noProgressReason = null
      i.noProgressCode = null
    }
  } else if (!i.batchSupersededBySteering
    && !s.hasRequiredArtifacts()
    && !s.artifactRecoveryActive()) {
    const failedExpectedToolName = s.missingArtifactTools().find(i.recoverableArtifactCall)
    if (failedExpectedToolName) {
      s.scheduleArtifactRecoveryDiagnosis(failedExpectedToolName)
      s.appendArtifactRecoveryDiagnosisPrompt(failedExpectedToolName)
      i.noProgressReason = null
      i.noProgressCode = null
    }
  }
}

async function applyIterationCompletionGuards(s) {
  const i = s.iteration
  const { DELIVERABLE_SELECTION_FALLBACK_MARKER } = s.d
  if (s.taskWork?.exhausted()) {
    const incomplete = await s.finishIncomplete(s.taskWork.verificationStop(i.steeringLeaseId))
    return incomplete.deferredForSteering
      ? { kind: 'continue' }
      : { kind: 'return', value: incomplete }
  }
  if (i.artifactRecoveryExhausted) {
    const incomplete = await s.finishIncomplete(s.missingArtifactBlocker())
    return incomplete.deferredForSteering
      ? { kind: 'continue' }
      : { kind: 'return', value: incomplete }
  }
  let usedSafeDeliverableFallback = false
  if (s.needsDeliverableSelection()
    && s.deliverableSelectionRetries >= MAX_DELIVERABLE_SELECTION_RETRIES) {
    const fallback = s.applySafeDeliverableFallback()
    if (!fallback) {
      const incomplete = await s.finishIncomplete({
        reason: 'deliverable_selection_missing',
        steeringLeaseId: i.steeringLeaseId,
      })
      return incomplete.deferredForSteering
        ? { kind: 'continue' }
        : { kind: 'return', value: incomplete }
    }
    usedSafeDeliverableFallback = true
    s.convo.push({
      role: 'system',
      content: `${DELIVERABLE_SELECTION_FALLBACK_MARKER.wire} The runtime selected only the current turn's verified outputs that satisfy every required generator. Continue with one concise final answer and do not call set_deliverables again unless another artifact is created.`,
    })
  }
  const deliverableSelectionPending = s.needsDeliverableSelection()
  const completedDeliverableSelection = !deliverableSelectionPending
    && (usedSafeDeliverableFallback || hasSuccessfulDeliverableSelectionCall(i.toolCalls))
  if ((deliverableSelectionPending || completedDeliverableSelection)
    && s.iter + 1 >= s.maxIters) {
    s.maxIters = s.iter + 2
    if (completedDeliverableSelection) s.deliverableFinalAnswerIteration = s.iter + 1
  }
  // Save the host selection and its bounded answer window together.
  if (usedSafeDeliverableFallback) await s.persistTurn()
  if (!i.batchSupersededBySteering
    && s.iter + 1 >= s.maxIters
    && s.hasRequiredArtifacts()
    && s.hasRequiredExecutionEvidence()
    && !s.hasPendingMutationVerification()) {
    const boundaryHtmlFailure = await s.validateLocalHtmlDeliveries()
    if (boundaryHtmlFailure) {
      const recovery = await s.handleLocalHtmlDeliveryFailure({ failure: boundaryHtmlFailure })
      return recovery.result
        ? { kind: 'return', value: recovery.result }
        : { kind: 'continue' }
    }
    s.localHtmlDeliveryRetries = 0
  }
  return null
}

async function finishBudgetExceeded(s) {
  const i = s.iteration
  const { writeToolAudit } = s.d
  const budgetCopy = budgetExceededCopy(s.locale, i.budgetExceeded)
  if (s.job?.userId) {
    writeToolAudit({
      userId: s.job.userId,
      origin: 'budget',
      toolName: 'job_budget',
      args: { jobId: s.job.id, stepId: s.step?.id, snapshot: s.budget.snapshot?.() },
      status: 'denied',
      durationMs: 0,
    })
  }
  if (!s.finalText && i.budgetExceededByCompletedModelResponse) {
    s.finalText = budgetCopy.completedModelResponse
  }
  if (!s.finalText) {
    try {
      const wrapUpRequest = await s.callTrackedModel({
        messages: [...s.convo, { role: 'system', content: budgetCopy.wrapUpPrompt }],
        tools: [],
        allowOverBudget: true,
        toolChoice: 'none',
      })
      s.recovery = mergeCompactionRecovery(s.recovery, wrapUpRequest.recovery)
      s.finalText = localizedTerminalModelText(
        s.locale,
        wrapUpRequest.response?.content,
        { strictLocale: true },
      )
    } catch (error) {
      await rethrowUnsettledSummaryFailure(s, error)
      writeToolAudit?.({
        userId: s.job?.userId,
        origin: 'budget',
        toolName: 'wrap_up',
        args: { jobId: s.job?.id, stepId: s.step?.id },
        status: 'error',
        durationMs: 0,
      })
      s.finalText = ''
    }
  }
  const terminal = await s.finishTerminalResult({
    text: !s.hasRequiredArtifacts() ? '' : s.finalText || budgetCopy.fallbackText,
    artifactIds: s.artifactIds,
    iterations: s.iter + 1,
    incomplete: true,
    budgetExceeded: true,
    reason: i.budgetExceeded,
    recovery: s.recovery,
  }, { steeringLeaseId: i.steeringLeaseId, finalMetadata: { budgetExceeded: true } })
  return terminal ? { kind: 'return', value: terminal } : { kind: 'continue' }
}

export async function finishClarification(s, question = null, offer = null) {
  const i = s.iteration
  const clarification = s.protectClarification(question ? { question } : i.pausedByClarification)
  const copy = terminalCopy(s.locale)
  const terminal = await s.finishTerminalResult({
    text: (!question && s.finalText) || String(
      clarification.question || clarification.message || copy.clarificationFallback,
    ),
    artifactIds: s.artifactIds,
    iterations: s.iter + 1,
    paused: true,
    clarification,
    recovery: s.recovery,
  }, {
    steeringLeaseId: i.steeringLeaseId,
    finalMetadata: { paused: true, clarification, ...(offer ? { existingHtmlOffer: offer } : {}) },
  })
  return terminal ? { kind: 'return', value: terminal } : { kind: 'continue' }
}

async function finishNoProgress(s) {
  const i = s.iteration

  const copy = terminalCopy(s.locale)
  const noProgressHint = localizedNoProgressHint(
    s.locale,
    i.noProgressFailure?.hint,
    copy.noProgressHint,
  )
  try {
    const wrapUpRequest = await s.callTrackedModel({
      messages: [...s.convo, { role: 'system', content: copy.noProgressPrompt }],
      tools: [],
      allowOverBudget: true,
      consumeBudget: (cost) => s.budget.consume(cost),
      toolChoice: 'none',
    })
    s.recovery = mergeCompactionRecovery(s.recovery, wrapUpRequest.recovery)
    s.finalText = localizedTerminalModelText(
      s.locale,
      wrapUpRequest.response?.content,
      { strictLocale: true },
    )
  } catch (error) {
    await rethrowUnsettledSummaryFailure(s, error)
    s.finalText = ''
  }
  const terminal = await s.finishTerminalResult({
    text: !s.hasRequiredArtifacts() ? '' : s.finalText || copy.noProgressFallback,
    artifactIds: s.artifactIds,
    iterations: s.iter + 1,
    incomplete: true,
    noProgress: true,
    code: i.noProgressCode || 'tool_no_progress',
    retryable: i.noProgressFailure?.retryable === true,
    ...(noProgressHint ? { hint: noProgressHint } : {}),
    // A specific reason outranks the generic one it is carried alongside, so a
    // stop that knows why it happened says so instead of "no progress".
    ...(i.incompleteReason ? { incompleteReason: i.incompleteReason } : {}),
    reason: i.noProgressReason,
    recovery: s.recovery,
  }, {
    steeringLeaseId: i.steeringLeaseId,
    finalMetadata: {
      noProgress: true,
      code: i.noProgressCode || 'tool_no_progress',
      retryable: i.noProgressFailure?.retryable === true,
      ...(noProgressHint ? { hint: noProgressHint } : {}),
      ...(i.incompleteReason ? { incompleteReason: i.incompleteReason } : {}),
    },
  })
  return terminal ? { kind: 'return', value: terminal } : { kind: 'continue' }
}

export async function completeIteration(s) {
  const i = s.iteration
  // A refused round is not a stop: the refusal is already in the transcript as
  // each call's tool result, and the model reads it on the next round.
  const refusedRound = absorbRefusedToolStop(s)
  if (i.toolStop) return finishToolStop(s)
  if (!refusedRound && i.toolCalls?.length > 0) s.consecutiveRefusedRounds = 0
  if (i.goalPlanBlocked && !i.batchSupersededBySteering) {
    s.checkpointCalls = null
    const result = i.goalPlanBlocked
    const terminal = await s.finishIncomplete({
      text: result.error, reason: String(result.code || 'GOAL_PLAN_STATE_UNAVAILABLE').toLowerCase(),
      code: result.code, retryable: false, manualRetryable: true,
      missingRequirements: result.requiresUserVerification
        ? ['side_effect_outcome_verification', 'goal_plan_approval'] : ['goal_plan_approval'],
      steeringLeaseId: i.steeringLeaseId,
    })
    return terminal?.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: terminal }
  }
  // A verified existing source is a user decision, not a failed generator
  // attempt. Keep all budget and retry counters, and never replay this batch.
  const offer = !i.batchSupersededBySteering && !i.budgetExceeded && !i.pausedByClarification
    && !i.incompleteReason && !i.noProgressReason && !s.taskWork?.exhausted()
    && existingHtmlOffer(s, { calls: i.toolCalls })
  if (offer) s.clearArtifactRecovery()
  else updateArtifactRecovery(s)
  s.checkpointCalls = null
  await s.persistTurn()
  await s.emitToolProgress('batch_completed')
  if (i.batchSupersededBySteering) return { kind: 'continue' }
  const guardOutcome = await applyIterationCompletionGuards(s)
  if (guardOutcome) return guardOutcome
  if (i.budgetExceeded) return finishBudgetExceeded(s)
  if (i.pausedByClarification) return finishClarification(s)
  if (offer) return finishClarification(s, offer.question, offer)
  // `incompleteReason` is the narrower stop: a specific, already-understood
  // reason to finish early that is not the generic no-progress one.
  if (i.noProgressReason || i.incompleteReason) return finishNoProgress(s)
  return { kind: 'next' }
}
