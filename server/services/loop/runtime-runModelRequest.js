import { DIRECTORY_REVIEW_GUARD_MARKER, toolNameFromSpec } from '../toolLoopHeuristics.js'
import { modelRequestSourceSchema } from '../../../shared/modelRequestSource.js'
import { readSessionToolDisclosures, unionDisclosedToolNames, writeSessionToolDisclosures } from '../sessionToolDisclosureStore.js'
import { normalizeOptionalUsageNumber } from '../../../shared/modelUsage.js'
import { emitContextPreparation } from './runtimeContextDiagnostics.js'
import { hostEditHandoffIssue, refreshRepairReadbackCue } from './hostPatchReadback.js'
import { HOST_EDIT_HANDOFF_REPLY_INVALID } from '../../../shared/finalAnswerAuditCodes.js'
import { contextUsageObservation, observeContextTextDeltas } from './runtimeContextDiagnostics.js'
import { localizedTerminalModelText, budgetExceededCopy, formatIncompleteTerminalText } from './incompleteTerminalPresentation.js'
import { modelAssistantHistoryMessage, mergeCompactionRecovery, sourceHandoffViolation } from './runtimeState.js'
import { MODEL_PROVIDER_STOP_REASON_ERROR_CODE } from '../../../shared/modelProviderStopDiagnostic.js'
import {
  MAX_LOCAL_READ_EVIDENCE_RETRIES,
  buildLocalReadEvidencePrompt,
  hasLocalReadEvidenceInConversation,
} from './localReadEvidenceGate.js'
import { isFileArtifactTool } from '../artifactIntent.js'
import { rethrowUnsettledSummaryFailure } from './steering.js'
import { hasSettledReasoningRunaway } from '../turnFailedRetryPolicy.js'
import { isExecutionShortStepStop } from '../../adapters/modelShortStepStop.js'
import { currentExecutionShortStepReservation, SCOPED_VISIBLE_EDIT_CUE, selectExecutionShortStep, setExecutionShortStepInstruction, shouldRefreshExecutionShortStep, stoppedExecutionShortStepOnRestore } from './executionShortStep.js'

export { HOST_EDIT_HANDOFF_MARKER, HOST_PATCH_READBACK_MARKER } from './hostPatchReadback.js'

const recordedDisclosuresByRuntime = new WeakMap()

/** Use the actual fenced physical route, including failover and restored responses. */
function modelRequestAttribution(state) {
  const invocation = state.modelInvocation
  const attempt = invocation?.providerAttempts?.at(-1)
  if (!attempt || !/^[A-Za-z0-9._:-]{1,200}$/u.test(invocation.id || '')) return {}
  const source = modelRequestSourceSchema.safeParse({
    version: 1, providerId: attempt.providerId,
    endpointFingerprint: attempt.endpointFingerprint, configFingerprint: attempt.configFingerprint,
  })
  return source.success ? { modelRequestId: invocation.id, physicalAttempt: attempt.sequence, modelSource: source.data } : {}
}

/** A cache hint for the schemas being offered, never an authorization receipt. */
function recordDisclosedDynamicTools(s) {
  const userId = s.job?.userId
  const sessionId = s.job?.sessionId
  if (!userId || !sessionId) return
  const names = [...(s.dynamicallyMountedToolNames || [])].map(String)
    .filter((name) => name && !isFileArtifactTool(name))
  const recorded = recordedDisclosuresByRuntime.get(s) || new Set()
  if (!names.some((name) => !recorded.has(name))) return
  const written = writeSessionToolDisclosures({
    userId,
    sessionId,
    names: unionDisclosedToolNames({
      disclosed: readSessionToolDisclosures({ userId, sessionId }), selected: names,
    }),
  })
  for (const name of written) recorded.add(name)
  recordedDisclosuresByRuntime.set(s, recorded)
}

function modelPhaseUsage(result) {
  const usage = result?.usage
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return usage || null
  const tokenUsage = { ...usage }
  delete tokenUsage.costUsd
  const costUsd = normalizeOptionalUsageNumber(result?.costUsd)
  return costUsd === null ? tokenUsage : { ...tokenUsage, costUsd }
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
    return { ...result, content: compatibilityCall.content, toolCalls: compatibilityCall.toolCalls }
  }
  const salvaged = salvageBareJsonToolCall(result?.content, { allowedToolNames })
  return salvaged.detected
    ? { ...result, content: salvaged.content, toolCalls: salvaged.toolCalls }
    : result
}

async function requireNativeRepresentativeRead(s, i, returnedToolCalls) {
  if (!(i.modelResult?.nativeContent || i.modelResult?.providerReplay)
    || !s.requiresRepresentativeRead || s.hasSuccessfulRepresentativeRead || returnedToolCalls.length > 0) return null
  if (i.modelResult.content) s.convo.push(modelAssistantHistoryMessage(i.modelResult.content, i.modelResult))
  s.modelInvocation = null
  s.restoredModelInvocation = null
  if (s.iter + 1 >= s.maxIters) {
    const result = await s.finishIncomplete({
      text: s.locale === 'zh' ? '项目审查尚未完成：还没有成功读取代表性文件。' : 'Project review is incomplete: representative files have not been read successfully.',
      reason: 'directory_review_evidence_missing', code: 'DIRECTORY_REVIEW_EVIDENCE_MISSING',
      missingRequirements: ['representative_file_read'], steeringLeaseId: i.steeringLeaseId,
    })
    return result.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: result }
  }
  s.representativeReadsInjected = true
  s.convo.push({ role: 'system', content: [
    DIRECTORY_REVIEW_GUARD_MARKER,
    'A directory listing is discovery evidence only; no representative file has been read successfully.',
    'Use a real native read_file function call before completing this review. Do not claim completion from the listing.',
    `Representative read arguments (data): ${JSON.stringify(s.representativeReadCalls.map((call) => call.function?.arguments || '{}'))}`,
  ].join(' ') })
  await s.persistTurn({ boundary: 'native-directory-review-evidence' })
  await s.steeringController.acknowledge(i.steeringLeaseId)
  i.steeringLeaseId = null
  return { kind: 'continue' }
}

async function enforceLocalReadEvidenceGate(s, i, returnedToolCalls) {
  if (!s.requiresLocalReadEvidence
    || returnedToolCalls.length > 0
    || hasLocalReadEvidenceInConversation(s.convo)) {
    return null
  }
  s.modelInvocation = null
  s.restoredModelInvocation = null
  const retries = Number(s.localReadEvidenceRetries || 0)
  if (s.iter + 1 >= s.maxIters || retries >= MAX_LOCAL_READ_EVIDENCE_RETRIES) {
    const result = await s.finishIncomplete({
      text: s.locale === 'en'
        ? 'Could not answer reliably: no referenced local file content was read.'
        : '尚未读取所提及的本地文件真实内容，已拒绝基于猜测作答。',
      reason: 'local_read_evidence_missing',
      code: 'LOCAL_READ_EVIDENCE_MISSING',
      missingRequirements: ['local_file_read'],
      steeringLeaseId: i.steeringLeaseId,
    })
    return result.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: result }
  }
  s.localReadEvidenceRetries = retries + 1
  s.convo.push({
    role: 'system',
    content: buildLocalReadEvidencePrompt(s.localReadEvidenceTargets, s.locale),
  })
  await s.persistTurn({ boundary: 'local-read-evidence-required' })
  await s.steeringController.acknowledge(i.steeringLeaseId)
  i.steeringLeaseId = null
  return { kind: 'continue' }
}

async function applyReadEvidenceGuards(s, i, returnedToolCalls) {
  const representativeRead = await requireNativeRepresentativeRead(s, i, returnedToolCalls)
  if (representativeRead) return representativeRead
  const localReadGate = await enforceLocalReadEvidenceGate(s, i, returnedToolCalls)
  if (localReadGate) return localReadGate
  if (s.requiresRepresentativeRead
    && !s.hasSuccessfulRepresentativeRead
    && !s.representativeReadsInjected
    && returnedToolCalls.length === 0
    && s.iter + 1 < s.maxIters) {
    s.representativeReadsInjected = true
    s.convo.push({
      role: 'system',
      content: [
        DIRECTORY_REVIEW_GUARD_MARKER,
        'The previous answer tried to finish from a directory listing alone, so it was discarded.',
        'The runtime is now reading representative documentation, configuration, and entrypoint files through the authorized read_file tool.',
        'Base the next answer on the returned file contents and report any concrete read errors truthfully.',
      ].join(' '),
    })
    i.modelResult = { ...i.modelResult, content: '', toolCalls: s.representativeReadCalls }
  }
  return null
}

function prepareExecutionStepRequest(s, context, modelTools) {
  const offers = (name) => modelTools.some((spec) => toolNameFromSpec(spec) === name)
  const forcedTool = s.needsDeliverableSelection() && offers('set_deliverables') ? 'set_deliverables'
    : s.forcedArtifactRequestPending() && offers(s.forcedArtifactToolName) ? s.forcedArtifactToolName : null
  const reservation = currentExecutionShortStepReservation(s)
  const plan = forcedTool ? null : selectExecutionShortStep(s, modelTools)
  const mustReconcile = ['in_flight', 'completed'].includes(s.restoredModelInvocation?.status)
  if (reservation && reservation.tool !== plan?.tool && !mustReconcile) return null

  context.executionShortStep = plan
  // The definitively failed first request permits a fresh prompt, possibly
  // with new steering. In-flight and completed fingerprints must not change.
  if (shouldRefreshExecutionShortStep(s.restoredModelInvocation, reservation)) {
    setExecutionShortStepInstruction(s.convo, plan, { continuing: Boolean(reservation) })
    if (reservation) s.executionShortStepContinuation = {
      iteration: reservation.iteration, priorInvocationId: reservation.priorInvocationId, tool: reservation.tool,
      ...(plan?.scopedEditChoices?.length ? { editCue: SCOPED_VISIBLE_EDIT_CUE } : {}),
    }
  }
  return {
    ...(forcedTool ? { toolChoice: { type: 'function', function: { name: forcedTool } } } : {}),
    ...(plan ? { reasoningStepMaxChars: plan.chars } : {}),
    ...(reservation ? { singlePhysicalAttempt: true } : {}),
  }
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
  const modelTools = s.baseToolNames instanceof Set
    ? s.activeToolSpecs.map((spec) => {
      const name = toolNameFromSpec(spec)
      return name && s.baseToolNames.has(name) ? spec : { ...spec, __gugoDynamicTool: true }
    })
    : s.activeToolSpecs
  if (s.signal?.aborted) {
    throw s.signal.reason instanceof Error ? s.signal.reason
      : Object.assign(new Error('Turn cancelled'), { name: 'AbortError' })
  }
  const step = prepareExecutionStepRequest(s, context, modelTools)
  if (!step) return finishReasoningRunaway(s, new Error('The saved short execution step is no longer available.'))
  const hostAnswerOnly = Boolean(await refreshRepairReadbackCue(s, modelTools))
  i.hostAnswerOnly = hostAnswerOnly
  const requestTools = hostAnswerOnly ? [] : modelTools
  await emitContextPreparation(s, requestTools)
  const request = await s.callTrackedModel({
    messages: s.convo,
    tools: requestTools,
    ...step,
    ...(hostAnswerOnly ? { toolChoice: 'none', singlePhysicalAttempt: true } : {}),
    consumeBudget: (cost) => s.budget.consume(cost),
    onTextDelta: observeContextTextDeltas(s, async (text, metadata = {}) => {
      if (!text || hostAnswerOnly) return
      // After a tool call has started, later text in the same response is
      // narration too. Source-handoff protection still screens it as a whole,
      // so a turn under that protection streams no further text live.
      if (narrationLive) return s.requiresSourceHandoffProtection ? undefined : publishText(text, metadata)
      // Each of these keeps a not-yet-earned *answer* off the screen. Text in a
      // response that turns out to call a tool is narration instead, so it is
      // held rather than dropped and released when the call starts.
      const answerAllowed = !s.requiresSourceHandoffProtection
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
      await releaseNarration()
    },
    onReasoningDelta: async (text, metadata = {}) => {
      if (hostAnswerOnly || !text || typeof s.onReasoningDelta !== 'function') return
      await s.onReasoningDelta({ text, iteration: s.iter, modelName: metadata.modelName || null })
    },
  })
  s.convo.splice(0, s.convo.length, ...request.messages)
  s.recovery = mergeCompactionRecovery(s.recovery, request.recovery)
  i.modelResult = normalizeCompatibilityToolCalls(
    request.response,
    extractTextToolCalls,
    salvageBareJsonToolCall,
    compatibilityToolNameAllowlist(s),
  )
  const returnedToolCalls = Array.isArray(i.modelResult?.toolCalls) ? i.modelResult.toolCalls : []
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
      modelName: i.modelResult?.modelName || null,
      ...modelRequestAttribution(s),
      contextUsage: contextUsageObservation(s, { stage: 'completed', inputTokens: i.modelResult?.usage?.promptTokens,
        messages: [...s.convo, modelAssistantHistoryMessage(i.modelResult?.content || '', i.modelResult)],
      }),
    })
  }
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
  const terminal = await s.finishTerminalResult({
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
    finalMetadata: { code: 'REASONING_RUNAWAY', reasoningRunaway: true },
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
  if (i.hostAnswerOnly && error?.code === 'MODEL_BUDGET_EXCEEDED') {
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
  if (!context.executionShortStep || !isExecutionShortStepStop(error) || error.unsafeToReplay === true
    || s.signal?.aborted || s.iteration.steeringLeaseId || s.reasoningRunawayRetries !== 0
    || typeof s.saveCheckpoint !== 'function'
    || !hasSettledReasoningRunaway({
      modelInvocation: s.modelInvocation,
      compactionCheckpoint: s.compactionCheckpoint,
      iterations: s.iter,
      toolCalls: s.checkpointCalls || [],
    })) return false

  s.reasoningRunawayRetries = 1
  s.executionShortStepContinuation = {
    iteration: s.iter,
    priorInvocationId: s.modelInvocation.id,
    tool: context.executionShortStep.tool,
    ...(context.executionShortStep.scopedEditChoices?.length ? { editCue: SCOPED_VISIBLE_EDIT_CUE } : {}),
  }
  setExecutionShortStepInstruction(s.convo, context.executionShortStep, { continuing: true })
  // Persist the spent allowance and the changed prompt before making a new
  // physical request. Normal model-request leases still fence the actual send.
  await s.persistTurn({ boundary: 'execution-short-step-reserved' })
  if (s.signal?.aborted) throw s.signal.reason || error
  await s.onModelPhase?.({ phase: 'retrying', iteration: s.iter })
  return true
}

export async function runModelRequest(s) {
  const context = await prepareModelRequestIteration(s)
  if (stoppedExecutionShortStepOnRestore(s)) {
    return finishReasoningRunaway(s, new Error('The previous short execution step ended without an actionable response.'))
  }
  try {
    return await executeModelRequestRound(s, context) || { kind: 'next' }
  } catch (error) {
    if (!await reserveShortStepContinuation(s, context, error)) return handleModelRequestFailure(s, error, context)
  }
  try {
    return await executeModelRequestRound(s, context) || { kind: 'next' }
  } catch (error) {
    return handleModelRequestFailure(s, error, context)
  }
}
