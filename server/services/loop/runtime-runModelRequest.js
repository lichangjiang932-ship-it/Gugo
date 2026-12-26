import { toolNameFromSpec } from './heuristics/htmlArtifactInput.js'
import { modelRequestAttribution, modelPhaseUsage, emitContextPreparation, contextUsageObservation, observeContextTextDeltas } from './runtimeContextDiagnostics.js'
import { hostEditHandoffIssue, refreshRepairReadbackCue } from './hostPatchReadback.js'
import { HOST_EDIT_HANDOFF_REPLY_INVALID } from '../../../shared/finalAnswerAuditCodes.js'
import { reasoningStopDetail, localizedTerminalModelText, budgetExceededCopy, formatIncompleteTerminalText } from './incompleteTerminalPresentation.js'
import { modelAssistantHistoryMessage, mergeCompactionRecovery, sourceHandoffViolation } from './runtimeState.js'
import { MODEL_PROVIDER_STOP_REASON_ERROR_CODE } from '../../../shared/modelProviderStopDiagnostic.js'
import { applyReadEvidenceGuards, hasLocalReadEvidenceInConversation } from './localReadEvidenceGate.js'
import { recordDisclosedDynamicTools } from './toolDiscovery.js'
import { rethrowUnsettledSummaryFailure } from './steering.js'
import { canResumeDraftBudget, hasSettledReasoningRunaway } from '../turnFailedRetryPolicy.js'
import { refreshDeliveryCue, publicationHandoff, publicationTools } from './deliverySource.js'
import { canCorrectPlanResponse, coalescePlanningProposals, workCycle, cycleTools, matchesCycleScope, planningEligible } from './workCycle.js'
import { matchesPendingToolScope } from './compactionCheckpoint.js'
import { isExecutionShortStepStop } from '../../utils/modelShortStepStop.js'
import { grossEvaluation } from './step.js'
import { allowProgressContinuation, hasNewMilestone } from './workMilestones.js'
import { EXECUTION_SHORT_STEP_MARKER, configuredStepLimit, currentExecutionShortStepReservation, hasFirstActionRecoveryRoom, SCOPED_VISIBLE_EDIT_CUE, selectExecutionShortStep, setExecutionShortStepInstruction, shouldRefreshExecutionShortStep, stoppedExecutionShortStepOnRestore } from './executionShortStep.js'

export { HOST_EDIT_HANDOFF_MARKER, HOST_PATCH_READBACK_MARKER } from './hostPatchReadback.js'

// The current step's cue is checkpointed with the request and removed by
// setExecutionShortStepInstruction at the next step, including after restore.
const PLAN_CORRECTION = EXECUTION_SHORT_STEP_MARKER + ' No checklist call was received.'
  + ' Call manage_todos once with todos, update and next_tool.'
  + ' Mark one step in_progress and the rest pending. Use the user’s language.'

const PLAN_BATCH_CORRECTION = EXECUTION_SHORT_STEP_MARKER + ' The previous response proposed conflicting checklists.'
  + ' Discard those proposals: call manage_todos exactly once with one concise list, update and next_tool.'
  + ' Mark one item in_progress and the rest pending. Choose next_tool from the offered enum, or use auto.'
  + ' Do not call any other tool. Use the user’s language.'

async function rejectCycleResponse(s) {
  const result = await s.finishIncomplete({ reason: 'plan_response_invalid', code: 'PLAN_RESPONSE_INVALID',
    steeringLeaseId: s.iteration.steeringLeaseId })
  return result.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: result }
}

async function prepareModelRequestIteration(s) {
  const i = s.iteration
  const { filterCurrentDynamicToolSpecs, getToolMetadata, snapshotDynamicToolSpecRegistrations } = s.d
  const claimed = await s.steeringController.claimFresh(s.appliedSteeringIds)
  if (claimed.messages.length > 0) {
    i.steeringLeaseId = claimed.leaseId
    s.appendSteeringMessages(claimed.messages)
  }
  s.completionDeferredForSteering = false
  i.modelResult = undefined
  i.responseTextPublished = false
  i.finalAnswerEvidenceReviewDigest = s.hasCurrentFinalAnswerEvidenceReview()
    ? s.currentFinalAnswerEvidenceDigest()
    : null
  const hasCurrentAnswerReview = () => !s.requiresFinalAnswerEvidenceReview()
    || s.hasCurrentFinalAnswerEvidenceReview(i.finalAnswerEvidenceReviewDigest)
  s.activeToolSpecs = filterCurrentDynamicToolSpecs(s.activeToolSpecs, {
    userId: s.job?.userId || null,
  })
  // Capture the base tool set once per turn. Later activations (skills, MCP,
  // search_tools) are marked dynamic for the request so they append to the
  // provider tool block instead of reordering it. See canonicalizeModelTools.
  if (!(s.baseToolNames instanceof Set)) {
    s.baseToolNames = new Set(
      s.activeToolSpecs.map((spec) => toolNameFromSpec(spec)).filter(Boolean),
    )
  }
  const modelMayRequestMutation = s.activeToolSpecs.some((spec) => {
    const name = toolNameFromSpec(spec)
    if (!name || name === 'set_deliverables') return false
    try {
      return getToolMetadata(name, { userId: s.job?.userId || null }).isReadOnly !== true
    } catch {
      return true
    }
  })
  i.dynamicToolRegistrations = snapshotDynamicToolSpecRegistrations(s.activeToolSpecs)
  recordDisclosedDynamicTools(s)
  return { hasCurrentAnswerReview, modelMayRequestMutation }
}

function compatibilityToolNameAllowlist(s) {
  const specs = Array.isArray(s.activeToolSpecs) ? s.activeToolSpecs : []
  const names = []
  for (const spec of specs) {
    const name = toolNameFromSpec(spec)
    if (name) names.push(name)
  }
  return names
}

function normalizeCompatibilityToolCalls(result, extractTextToolCalls, salvageBareJsonToolCall, allowedToolNames) {
  if (result?.nativeContent === true || result?.providerReplay) return result
  if (Array.isArray(result?.toolCalls) && result.toolCalls.length > 0) return result
  const compatibilityCall = extractTextToolCalls(result?.content)
  if (compatibilityCall.detected) {
    return { ...result, content: compatibilityCall.content, toolCalls: compatibilityCall.toolCalls,
      ...(compatibilityCall.incomplete ? { compatibilityToolCallIncomplete: true } : {}) }
  }
  const salvaged = salvageBareJsonToolCall(result?.content, { allowedToolNames })
  return salvaged.detected
    ? { ...result, content: salvaged.content, toolCalls: salvaged.toolCalls }
    : result
}

function prepareExecutionStepRequest(s, context, modelTools) {
  const offers = (name) => modelTools.some((spec) => toolNameFromSpec(spec) === name)
  context.publication = publicationHandoff(s)
  const forcedTool = context.publication ? 'create_html_app' : s.needsDeliverableSelection() && offers('set_deliverables') ? 'set_deliverables'
    : s.forcedArtifactRequestPending() && offers(s.forcedArtifactToolName) ? s.forcedArtifactToolName : null
  const reservation = currentExecutionShortStepReservation(s)
  const cycle = forcedTool ? null : workCycle(s, modelTools, tools => matchesPendingToolScope(s, tools))
  const plan = forcedTool ? null : selectExecutionShortStep(s, modelTools, undefined, cycle)
  context.cycle = cycle
  const choice = cycle?.mode === 'plan' ? 'manage_todos' : forcedTool || cycle?.focus
  const mustReconcile = ['in_flight', 'completed'].includes(s.restoredModelInvocation?.status)
  if (reservation && reservation.tool !== plan?.tool && !mustReconcile) return null

  context.executionShortStep = plan
  // The definitively failed first request permits a fresh prompt, possibly
  // with new steering. In-flight and completed fingerprints must not change.
  if (!context.correctingPlan && shouldRefreshExecutionShortStep(s.restoredModelInvocation, reservation)) {
    refreshDeliveryCue(s)
    setExecutionShortStepInstruction(s.convo, plan, {
      continuing: Boolean(reservation), repetition: reservation?.repetition,
      suggestPlanning: s.iter === 0 && !forcedTool && !cycle && planningEligible(s) && offers('manage_todos'),
    })
    if (reservation) s.executionShortStepContinuation = {
      iteration: reservation.iteration, priorInvocationId: reservation.priorInvocationId, tool: reservation.tool,
      ...(Number.isSafeInteger(reservation.progressMark) ? {progressMark:reservation.progressMark} : {}),
      ...(reservation.afterMilestone ? {afterMilestone:true} : {}),
      ...(reservation.repetition ? { repetition: true } : {}),
      ...(plan?.scopedEditChoices?.length ? { editCue: SCOPED_VISIBLE_EDIT_CUE } : {}),
    }
  }
  return {
    ...((cycle?.mode === 'plan' || cycle?.active || plan?.firstAction || reservation) && s.job?.actionProfile
      ? { actionProfile: s.job.actionProfile } : {}),
    ...(choice && !context.correctingPlan ? { toolChoice: { type: 'function', function: { name: choice } } } : {}),
    reasoningStepMaxChars: configuredStepLimit(s, plan, reservation || s.executionShortStepContinuation),
    ...(reservation || context.correctingPlan ? { singlePhysicalAttempt: true } : {}),
  }
}

function availableRequestTools(s) {
  if (s.needsDeliverableSelection()
    && !s.activeToolSpecs.some((spec) => toolNameFromSpec(spec) === 'set_deliverables')) {
    const deliverableSpec = Array.isArray(s.eligibleFallbackToolSpecs)
      ? s.eligibleFallbackToolSpecs.find((spec) => toolNameFromSpec(spec) === 'set_deliverables')
      : null
    if (deliverableSpec) {
      s.activeToolSpecs = [...s.activeToolSpecs, deliverableSpec]
      s.dynamicallyMountedToolNames?.add?.('set_deliverables')
    }
  }
  // Base tools keep their stable name order; tools activated after turn start
  // are appended so an append does not reorder the cached prefix.
  return s.baseToolNames instanceof Set
    ? s.activeToolSpecs.map((spec) => {
      const name = toolNameFromSpec(spec)
      return name && s.baseToolNames.has(name) ? spec : { ...spec, __gugoDynamicTool: true }
    })
    : s.activeToolSpecs
}

async function executeModelRequestRound(s, context) {
  const i = s.iteration
  const { extractTextToolCalls, salvageBareJsonToolCall } = s.d
  let streamedText = false
  // Text written before a tool call is narration ("checking the sources, then
  // building the deck"), not an answer, but a response that may still call a
  // mutating tool is buffered: it might yet be a premature "done". Once the model
  // starts a tool call, the buffered text is proven to be narration and goes out,
  // and later text in the same response streams live.
  let heldNarration = []
  let narrationLive = false
  const publishText = async (text, metadata = {}) => {
    streamedText = true
    i.responseTextPublished = true
    if (typeof s.onModelDelta === 'function') {
      await s.onModelDelta({ text, iteration: s.iter, modelName: metadata.modelName || null })
    }
  }
  const releaseNarration = async () => {
    if (narrationLive) return
    // Narration is released only when it carries none of what source-handoff
    // protection exists to keep off the screen (pasted source, "save this as").
    const held = heldNarration
    if (s.requiresSourceHandoffProtection
      && sourceHandoffViolation(held.map((entry) => entry.text).join(''))) return
    narrationLive = true
    heldNarration = []
    for (const entry of held) await publishText(entry.text, entry.metadata)
  }
  const modelTools = availableRequestTools(s)
  if (s.signal?.aborted) {
    throw s.signal.reason instanceof Error ? s.signal.reason
      : Object.assign(new Error('Turn cancelled'), { name: 'AbortError' })
  }
  const step = prepareExecutionStepRequest(s, context, modelTools)
  if (!step) return finishReasoningRunaway(s, new Error('The saved short execution step is no longer available.'))
  const hostAnswerOnly = Boolean(await refreshRepairReadbackCue(s, modelTools))
  i.hostAnswerOnly = hostAnswerOnly
  i.publication = hostAnswerOnly ? null : context.publication
  const requestTools = hostAnswerOnly ? [] : publicationTools(cycleTools(modelTools, context.cycle),i.publication)
  if (s.iter === 0 && planningEligible(s)) {
    s.taskWork.recordPlanning(!hostAnswerOnly && context.cycle?.mode === 'plan')
  }
  // The model runner consumes one-shot media. Keep a live, same-iteration
  // reference only for a certified pre-action retry, never in the checkpoint.
  context.pendingMedia = s.pendingEphemeralToolMessages?.slice()
  await emitContextPreparation(s, requestTools)
  const restoring = Boolean(s.restoredModelInvocation)
  if (context.correctingPlan && !restoring && (context.cycle?.mode !== 'plan'
    || requestTools.length !== 1 || toolNameFromSpec(requestTools[0]) !== 'manage_todos')) return rejectCycleResponse(s)
  const request = await s.callTrackedModel({
    messages: s.convo,
    tools: requestTools,
    ...step,
    resetGeneration: () => {
      heldNarration = []
      narrationLive = false
      streamedText = false
      i.responseTextPublished = false
    },
    ...(hostAnswerOnly ? { toolChoice: 'none', singlePhysicalAttempt: true } : {}),
    consumeBudget: (cost) => s.budget.consume(cost),
    onTextDelta: observeContextTextDeltas(s, async (text, metadata = {}) => {
      if (!text || hostAnswerOnly) return
      // The checklist itself supplies the progress note. Do not stream an
      // invalid planning proposal or release narration before scope validation.
      if (context.cycle?.mode === 'plan') return
      // After a tool call has started, later text in the same response is
      // narration too. Source-handoff protection still screens it as a whole,
      // so a turn under that protection streams no further text live.
      if (narrationLive) return s.requiresSourceHandoffProtection ? undefined : publishText(text, metadata)
      // Each of these keeps a not-yet-earned *answer* off the screen. Text in a
      // response that turns out to call a tool is narration instead, so it is
      // held rather than dropped and released when the call starts.
      const answerAllowed = !s.requiresSourceHandoffProtection
        && !s.taskWork?.acceptance?.reviewPending()
        && !s.taskWork?.pending()
        && !(s.requiresRepresentativeRead && !s.hasSuccessfulRepresentativeRead)
        && !(s.requiresLocalReadEvidence && !hasLocalReadEvidenceInConversation(s.convo))
        && (s.hasRequiredArtifacts() || s.codeSnippetRequested)
        && !(s.requiresExecutionEvidence && !s.hasRequiredExecutionEvidence())
        && (!context.modelMayRequestMutation || (s.loopPolicyMode === 'light' && !s.mutationExecutionRequested))
        && context.hasCurrentAnswerReview()
      if (answerAllowed) return publishText(text, metadata)
      heldNarration.push({ text, metadata })
    }),
    onToolCallStarted: async () => {
      if (context.cycle?.mode !== 'plan') await releaseNarration()
    },
    onReasoningDelta: async (text, metadata = {}) => {
      if (hostAnswerOnly || !text || typeof s.onReasoningDelta !== 'function') return
      await s.onReasoningDelta({ text, iteration: s.iter, modelName: metadata.modelName || null })
    },
  })
  s.convo.splice(0, s.convo.length, ...request.messages)
  s.recovery = mergeCompactionRecovery(s.recovery, request.recovery)
  i.modelResult = coalescePlanningProposals(normalizeCompatibilityToolCalls(
    request.response,
    extractTextToolCalls,
    salvageBareJsonToolCall,
    compatibilityToolNameAllowlist(s),
  ), context.cycle, requestTools)
  const returnedToolCalls = Array.isArray(i.modelResult?.toolCalls) ? i.modelResult.toolCalls : []
  // A provider can ignore tool_choice. A planning-only request must never
  // dispatch a write, including one mixed into a batch of valid proposals.
  if (context.cycle?.mode === 'plan' && i.modelResult?.compatibilityToolCallIncomplete) return rejectCycleResponse(s)
  if (!matchesCycleScope(context.cycle,returnedToolCalls)) {
    if (!restoring && !context.correctingPlan && !hostAnswerOnly && !context.pendingMedia?.length
      && !narrationLive && !streamedText && canCorrectPlanResponse(s, context.cycle, i.modelResult, requestTools)) {
      return { kind: 'correct-plan', multiple: returnedToolCalls.length > 1 }
    }
    return rejectCycleResponse(s)
  }
  const handoffIssue = hostAnswerOnly ? hostEditHandoffIssue(i.modelResult) : null
  if (handoffIssue) {
    const result = await s.finishIncomplete({
      text: s.locale === 'zh' ? '模型没有提供有效的无工具交接答复，未确认交付完成。' : 'The model did not provide a valid answer-only handoff. Completion was not confirmed.',
      reason: 'turn_incomplete', code: HOST_EDIT_HANDOFF_REPLY_INVALID, hostHandoffIssue: handoffIssue,
      retryable: false, steeringLeaseId: i.steeringLeaseId,
    })
    return result.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: result }
  }
  const readEvidenceResult = await applyReadEvidenceGuards(s, i, returnedToolCalls)
  if (readEvidenceResult) return readEvidenceResult
  if (typeof s.onModelPhase === 'function') {
    await s.onModelPhase({
      phase: 'completed',
      iteration: s.iter,
      content: hostAnswerOnly || returnedToolCalls.length > 0
        || !context.hasCurrentAnswerReview()
        || (s.requiresSourceHandoffProtection && sourceHandoffViolation(i.modelResult?.content))
        ? ''
        : i.modelResult?.content || '',
      toolCalls: i.modelResult?.toolCalls || [],
      usage: modelPhaseUsage(i.modelResult),
      ...(i.modelResult?.reportedModel ? { reportedModel: i.modelResult.reportedModel } : {}),
      modelName: i.modelResult?.modelName || null,
      ...modelRequestAttribution(s),
      contextUsage: contextUsageObservation(s, { stage: 'completed', inputTokens: i.modelResult?.usage?.promptTokens,
        messages: [...s.convo, modelAssistantHistoryMessage(i.modelResult?.content || '', i.modelResult)],
      }),
    })
  }
  await publishBufferedAnswer(s, context, returnedToolCalls, streamedText, hostAnswerOnly)
}

async function publishBufferedAnswer(s, context, returnedToolCalls, streamedText, hostAnswerOnly) {
  const i = s.iteration
  const bufferedTextIsSafe = !s.requiresSourceHandoffProtection
    || !sourceHandoffViolation(i.modelResult?.content)
  const protectedTextHasEvidence = s.requiresPersistedArtifact
    ? s.hasRequiredArtifacts()
    : s.hasRequiredExecutionEvidence()
  if (!hostAnswerOnly && !streamedText
    && i.modelResult?.content
    && returnedToolCalls.length === 0
    && bufferedTextIsSafe
    && (s.requiresSourceHandoffProtection ? protectedTextHasEvidence : s.hasRequiredArtifacts())
    && (!s.requiresExecutionEvidence || s.hasRequiredExecutionEvidence())
    && context.hasCurrentAnswerReview()
    && typeof s.onModelDelta === 'function') {
    await s.onModelDelta({
      text: i.modelResult.content,
      iteration: s.iter,
      modelName: i.modelResult?.modelName || null,
    })
    i.responseTextPublished = true
  }
}

async function finishModelBudgetFailure(s, error) {
  const i = s.iteration

  const budgetCopy = budgetExceededCopy(s.locale, error.message)
  let wrapUpText = ''
  try {
    const wrapUpRequest = await s.callTrackedModel({
      messages: [...s.convo, { role: 'system', content: budgetCopy.wrapUpPrompt }],
      tools: [],
      allowOverBudget: true,
      toolChoice: 'none',
    })
    s.recovery = mergeCompactionRecovery(s.recovery, wrapUpRequest.recovery)
    wrapUpText = localizedTerminalModelText(
      s.locale,
      wrapUpRequest.response?.content,
      { strictLocale: true },
    )
  } catch (wrapUpError) {
    await rethrowUnsettledSummaryFailure(s, wrapUpError)
  }
  const terminal = await s.finishTerminalResult({
    text: !s.hasRequiredArtifacts() ? '' : wrapUpText || budgetCopy.fallbackText,
    ...(wrapUpText ? { partialText: wrapUpText } : {}),
    artifactIds: s.artifactIds,
    iterations: s.iter + 1,
    incomplete: true,
    budgetExceeded: true,
    reason: error.message,
    recovery: s.recovery,
  }, { steeringLeaseId: i.steeringLeaseId, finalMetadata: { budgetExceeded: true } })
  return terminal ? { kind: 'return', value: terminal } : { kind: 'continue' }
}

async function finishReasoningRunaway(s, error) {
  const i = s.iteration
  if (i.steeringLeaseId) await s.steeringController.release(i.steeringLeaseId)
  const manualRetryable = s.job?.origin === 'chat' && s.reasoningRunawayRetries === 0 && hasSettledReasoningRunaway({
    modelInvocation: s.modelInvocation,
    compactionCheckpoint: s.compactionCheckpoint,
    iterations: s.iter,
    toolCalls: s.checkpointCalls || [],
  })
  const diagnostic = error?.reasoningLoopDetected ? 'reasoning_repetition'
    : isExecutionShortStepStop(error) ? 'reasoning_step_budget'
    : error?.reasoningHardLimit === true ? 'reasoning_hard_budget' : null
  const detail = reasoningStopDetail(error, diagnostic, s.locale)
  const terminal = await s.finishTerminalResult({
    ...(detail ? { partialText: detail } : {}),
    ...(diagnostic ? { missingRequirements: ['bounded_model_response', diagnostic,
      ...(s.reasoningRunawayRetries > 0 ? ['reasoning_recovery_spent'] : [])] } : {}),
    text: formatIncompleteTerminalText('reasoning_runaway', { locale: s.locale }),
    artifactIds: s.artifactIds,
    iterations: s.iter + 1,
    incomplete: true,
    code: 'REASONING_RUNAWAY',
    reason: error?.message || 'reasoning exceeded the safe limit',
    retryable: false,
    manualRetryable,
    recovery: s.recovery,
  }, {
    finalMetadata: { code: 'REASONING_RUNAWAY', reasoningRunaway: true, ...(detail ? { partialText: detail } : {}) },
    appendTextToConversation: false,
    deferForSteering: false,
  })
  return terminal ? { kind: 'return', value: terminal } : { kind: 'continue' }
}

async function finishShortStepRequestFailure(s, error) {
  const budgetExceeded = error?.code === 'MODEL_BUDGET_EXCEEDED'
  const reason = budgetExceeded ? 'execution_budget_exhausted' : 'turn_incomplete'
  const code = String(error?.code || '').toUpperCase()
  const terminal = await s.finishTerminalResult({
    text: formatIncompleteTerminalText(reason, { locale: s.locale }),
    artifactIds: s.artifactIds, iterations: s.iter + 1, recovery: s.recovery,
    incomplete: true, reason, code: /^[A-Z0-9_]{2,96}$/.test(code) ? code : 'MODEL_CALL_INTERRUPTED',
    budgetExceeded, retryable: false, manualRetryable: false,
  }, {
    steeringLeaseId: s.iteration.steeringLeaseId,
    appendTextToConversation: false, deferForSteering: false,
  })
  return { kind: 'return', value: terminal }
}

async function handleModelRequestFailure(s, error, context) {
  const i = s.iteration
  if ((i.hostAnswerOnly || grossEvaluation()) && error?.code === 'MODEL_BUDGET_EXCEEDED') {
    // The usual budget path recovers partial tool calls or asks for a second
    // wrap-up. Neither is allowed in an answer-only execution step.
    if (s.signal?.aborted || error.unsafeToReplay === true) throw s.signal?.reason instanceof Error ? s.signal.reason : error
    await s.onModelPhase?.({ phase: 'failed', iteration: s.iter, error: 'MODEL_BUDGET_EXCEEDED' })
    const result = await s.finishIncomplete({ reason: 'execution_budget_exhausted', code: 'MODEL_BUDGET_EXCEEDED',
      retryable: false, steeringLeaseId: i.steeringLeaseId })
    return result.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: result }
  }
  const { extractTextToolCalls, salvageBareJsonToolCall } = s.d
  const recoverableModelResult = normalizeCompatibilityToolCalls(
    error?.partialModelResult,
    extractTextToolCalls,
    salvageBareJsonToolCall,
    compatibilityToolNameAllowlist(s),
  )
  const recoverableToolCalls = Array.isArray(recoverableModelResult?.toolCalls)
    ? recoverableModelResult.toolCalls
    : []
  if (error?.code === 'MODEL_BUDGET_EXCEEDED' && recoverableToolCalls.length > 0) {
    if (context.cycle?.mode === 'plan' && recoverableModelResult?.compatibilityToolCallIncomplete
      || !matchesCycleScope(context.cycle, recoverableToolCalls)) return rejectCycleResponse(s)
    i.modelResult = recoverableModelResult
    s.modelBudgetExceededAfterResponse = error?.message || 'model budget exceeded'
    if (typeof s.onModelPhase === 'function') {
      await s.onModelPhase({
        phase: 'completed',
        iteration: s.iter,
        content: recoverableToolCalls.length > 0
          || !context.hasCurrentAnswerReview()
          || (s.requiresSourceHandoffProtection
            && sourceHandoffViolation(i.modelResult?.content))
          ? ''
          : i.modelResult?.content || '',
        toolCalls: i.modelResult?.toolCalls || [],
        usage: modelPhaseUsage(i.modelResult),
        modelName: i.modelResult?.modelName || null,
        ...modelRequestAttribution(s),
        budgetExceeded: true,
        budgetReason: error?.message || String(error),
      })
    }
    return { kind: 'next' }
  }
  if (typeof s.onModelPhase === 'function') {
    await s.onModelPhase({ phase: 'failed', iteration: s.iter, error: error?.message || String(error) })
  }
  const reservation = currentExecutionShortStepReservation(s)
  if (error?.code === 'AGENT_BUDGET_EXHAUSTED' && !s.signal?.aborted) {
    const manualRetryable = error.kind === 'reasoning_exhausted' && s.job?.origin === 'chat' && !s.restoredState?.budget?.priorUsage
      && !s.iteration.steeringLeaseId && canResumeDraftBudget(s.buildCheckpointState(), {
        userId: s.job.userId, sessionId: s.job.sessionId, turnId: s.job.id,
      })
    const resumeHint = s.locale === 'en' ? ' The saved draft can be resumed with Retry task.' : ' 已保存草稿，点击「重试任务」可继续下一段。'
    const detail = manualRetryable ? error.message + resumeHint : error.message
    const terminal = await s.finishTerminalResult({
      text: detail, partialText: detail,
      artifactIds: s.artifactIds, iterations: s.iter + 1, recovery: s.recovery,
      incomplete: true, reason: error.kind === 'reasoning_exhausted' ? 'reasoning_exhausted' : 'model_output_truncated',
      code: error.code, retryable: false, manualRetryable,
    }, {
      steeringLeaseId: i.steeringLeaseId, appendTextToConversation: false,
      finalMetadata: { code: error.code, partialText: detail },
    })
    return terminal ? { kind: 'return', value: terminal } : { kind: 'continue' }
  }
  if (reservation && !s.signal?.aborted
    && error?.code !== 'REASONING_RUNAWAY' && error?.code !== 'MODEL_REQUEST_OUTCOME_UNKNOWN'
    && error?.name !== 'AbortError' && error?.unsafeToReplay !== true) {
    return finishShortStepRequestFailure(s, error)
  }
  if (error?.code === 'MODEL_BUDGET_EXCEEDED') return finishModelBudgetFailure(s, error)
  if (error?.code === 'REASONING_RUNAWAY') {
    if (s.signal?.aborted) throw s.signal.reason || error
    if (error.unsafeToReplay !== true) return finishReasoningRunaway(s, error)
  }
  if (i.steeringLeaseId) {
    if (typeof s.releaseSteering === 'function') await s.releaseSteering(i.steeringLeaseId)
    i.steeringLeaseId = null
  }
  if (error?.name === 'AbortError' || s.iter === 0 || error?.code === MODEL_PROVIDER_STOP_REASON_ERROR_CODE
    || error?.unsafeToReplay === true || error?.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN') throw error
  const terminal = await s.finishTerminalResult(s.partialResultFallback.apply({
    text: '',
    artifactIds: s.artifactIds,
    iterations: s.iter + 1,
    interrupted: true,
    ...(reservation ? { retryable: false } : {}),
    code: error?.code || 'MODEL_CALL_INTERRUPTED',
    reason: error?.message || String(error),
    recovery: s.recovery,
    ...(error.modelRequestDiagnostics ? { modelRequestDiagnostics: error.modelRequestDiagnostics } : {}),
  }), {
    steeringLeaseId: i.steeringLeaseId,
    appendTextToConversation: false,
    finalMetadata: { interrupted: true, code: error?.code || 'MODEL_CALL_INTERRUPTED' },
  })
  return terminal ? { kind: 'return', value: terminal } : { kind: 'continue' }
}

async function reserveShortStepContinuation(s, context, error) {
  if (!context.executionShortStep || (context.executionShortStep.firstAction && !context.executionShortStep.recoverableFirstAction)
    || !isExecutionShortStepStop(error) || error.unsafeToReplay === true
    || ((context.executionShortStep.recoverableFirstAction
      || context.executionShortStep.cycle?.mode === 'plan' && context.executionShortStep.cycle?.complexExecution)
      && !hasFirstActionRecoveryRoom(s, { afterStop: true }))
    || s.modelInvocation?.budgetRetry?.attempt >= 2
    || s.signal?.aborted || s.iteration.steeringLeaseId
    || (s.reasoningRunawayRetries !== 0 && !allowProgressContinuation(s,context.executionShortStep,error))
    || typeof s.saveCheckpoint !== 'function'
    || !hasSettledReasoningRunaway({
      modelInvocation: s.modelInvocation,
      compactionCheckpoint: s.compactionCheckpoint,
      iterations: s.iter,
      toolCalls: s.checkpointCalls || [],
    })) return false

  const afterMilestone = hasNewMilestone(s,context.executionShortStep)
  s.reasoningRunawayRetries += 1
  s.executionShortStepContinuation = {
    ...(context.executionShortStep.cycle && context.executionShortStep.tool === 'checkpoint_progress'
      ? { progressMark:s.taskWork.progressMark() } : {}),
    ...(afterMilestone ? {afterMilestone:true} : {}),
    iteration: s.iter,
    priorInvocationId: s.modelInvocation.id,
    tool: context.executionShortStep.tool,
    ...(error.reasoningLoopDetected === true ? { repetition: true } : {}),
    ...(context.executionShortStep.scopedEditChoices?.length ? { editCue: SCOPED_VISIBLE_EDIT_CUE } : {}),
  }
  setExecutionShortStepInstruction(s.convo, context.executionShortStep, { continuing: true, repetition: s.executionShortStepContinuation.repetition })
  // Persist the spent allowance and the changed prompt before making a new
  // physical request. Normal model-request leases still fence the actual send.
  await s.persistTurn({ boundary: 'execution-short-step-reserved' })
  if (s.signal?.aborted) throw s.signal.reason || error
  if (context.pendingMedia?.length && !s.pendingEphemeralToolMessages.length) s.pendingEphemeralToolMessages.push(...context.pendingMedia)
  await s.onModelPhase?.({ phase: 'retrying', iteration: s.iter })
  return true
}

export async function runModelRequest(s) {
  const context = await prepareModelRequestIteration(s)
  if (stoppedExecutionShortStepOnRestore(s)) {
    return finishReasoningRunaway(s, new Error('The previous short execution step ended without an actionable response.'))
  }
  context.correctingPlan = s.iter === 0 && s.restoredModelInvocation?.iteration === s.iter
    && s.convo.some(m => m.role === 'system' && [PLAN_CORRECTION, PLAN_BATCH_CORRECTION].includes(m.content))
  if (context.correctingPlan && s.restoredModelInvocation?.status === 'failed') return rejectCycleResponse(s)
  try {
    const outcome = await executeModelRequestRound(s, context)
    if (outcome?.kind !== 'correct-plan') return outcome || { kind: 'next' }
    context.correctingPlan = true
    setExecutionShortStepInstruction(s.convo, null)
    s.convo.push({ role: 'system', content: outcome.multiple ? PLAN_BATCH_CORRECTION : PLAN_CORRECTION })
    await s.onModelPhase?.({ phase: 'retrying', iteration: s.iter })
  } catch (error) {
    if (context.correctingPlan || !await reserveShortStepContinuation(s, context, error)) {
      return handleModelRequestFailure(s, error, context)
    }
  }
  try {
    return await executeModelRequestRound(s, context) || { kind: 'next' }
  } catch (error) {
    return handleModelRequestFailure(s, error, context)
  }
}
