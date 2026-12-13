import { observeLoopEvent } from './events.js'
import { emitWirePreparation } from './runtimeContextDiagnostics.js'
import { contextUsageObservation, publishContextUsage } from './runtimeContextDiagnostics.js'
import {
  appendModelProviderAttempt,
  createModelInvocation,
  fingerprintModelRequest,
  reconcileRecoveredModelInvocation,
  snapshotModelResponse,
} from './modelInvocationCheckpoint.js'
import { installArtifactSteeringContract } from './runtime-initializeArtifactSteering.js'
import { installTerminalCompletion } from './runtime-initializeTerminalCompletion.js'
import {
  applyResumeSteering,
  initializeExecutionBudget,
  installConvergenceRuntime,
  installSteeringMessageRuntime,
} from './steering.js'
import { assertContextRecoveryActive } from '../contextCompactionState.js'
import { publicModelRequestDiagnostics, snapshotInterruptedModelRequest } from './modelGenerationRecovery.js'
import { SEMANTIC_SUMMARY_CACHE_HIT, semanticSummaryError } from '../contextSemanticSummaryPolicy.js'
import { normalizeModelUsage } from '../../../shared/modelUsage.js'
import { isContextOverflowWithoutGeneration } from '../../adapters/modelContextOverflow.js'
import { assertCompactionRequestSettled, assertMainRequestSettled, cachedCompactionResponse, cacheCompactionResponse, compactionInvocationState, createCompactionRecoveryCheckpoint, restoreCompactionCheckpoint } from './compactionCheckpoint.js'
import { buildStreamTimeoutRecoveryGuidance, MODEL_STREAM_TIMEOUT_RECOVERY_MARKER } from '../turnStreamTimeoutRecovery.js'
import { getTodoStatuses } from '../todoTracker.js'
import { isContextLengthError } from '../../adapters/modelProxy.js'
import { recordRecoveredModelResult, runWithModelBudget } from '../../utils/jobBudget.js'
import { stripEphemeralToolMediaMessages } from '../../utils/toolCallHarness.js'
import { callModelWithContextRecovery } from '../contextCompactionRuntime.js'
import { createModelPhaseHeartbeat } from '../modelPhaseHeartbeat.js'
import { isForcedToolChoiceCompatibilityError } from './runtimeState.js'
import { runModelStep } from './step.js'
import { currentExecutionShortStepReservation, projectScopedEditInstruction, SCOPED_VISIBLE_EDIT_CUE } from './executionShortStep.js'

function snapshotActiveCompactionState(s) {
  const pendingMutations = s?.pendingMutationTargets instanceof Set ? [...s.pendingMutationTargets] : []
  const pendingDeletions = s?.pendingDeletionTargets instanceof Set ? [...s.pendingDeletionTargets] : []
  const repairRequired = s.taskWork?.pending() ? s.taskWork.blocker() : ''
  let todos = s.taskWork?.todos()
  if (todos == null && s.recoverySessionId) {
    const statuses = getTodoStatuses(s.recoverySessionId)
    if (statuses.size) todos = [...statuses].map(([content, status]) => ({ content, status }))
  }
  // Old in-flight requests predate this projection. Rebuilding them with an
  // extra message would change the fingerprint before reconciliation.
  const legacyRequest = s.restoredModelInvocation && !s.restoredState?.completionGuards?.taskProgress
  const work = legacyRequest ? null : s.taskWork?.project({
    missing: s.requestedMutationContract?.missing() || [],
    unverified: [...pendingMutations, ...pendingDeletions],
    changed: s.progressState?.changedFiles,
    count: s.progressState?.completedCallIds.size || 0,
  })
  if (!pendingMutations.length && !pendingDeletions.length && !repairRequired && !todos && !work?.toolResults) return null
  return { pendingMutations, pendingDeletions, repairRequired, todos, work }
}

export function resolveExecutionBudgetOptions(job, restoredBudget) {
  if (!restoredBudget || typeof restoredBudget !== 'object') return restoredBudget
  const executionBudget = { ...restoredBudget }
  delete executionBudget.maxCostUsd
  return executionBudget
}

function applyTimeoutRecoveryHintToRequest(s, request, fingerprint, resolution, previousDiagnostics) {
  const recoveredFromTimeout = resolution.kind === 'retry'
    && previousDiagnostics
    && (
      previousDiagnostics.upstreamCode === 'MODEL_TIMEOUT'
      || ['idle', 'first_token'].includes(String(previousDiagnostics.timeoutPhase || '').toLowerCase())
    )
  if (!recoveredFromTimeout || !Array.isArray(request.messages)) {
    return { request, fingerprint }
  }
  const hasRecoveryHint = request.messages.some((message) => (
    message?.role === 'system'
    && typeof message.content === 'string'
    && message.content.trim().startsWith(MODEL_STREAM_TIMEOUT_RECOVERY_MARKER)
  ))
  if (hasRecoveryHint) return { request, fingerprint }
  const nextRequest = {
    ...request,
    messages: [
      ...request.messages,
      { role: 'system', content: buildStreamTimeoutRecoveryGuidance(previousDiagnostics) },
    ],
  }
  const nextFingerprint = fingerprintModelRequest(nextRequest, {
    jobId: s.job?.id,
    stepId: s.step?.id,
    iteration: s.iter,
    modelName: s.job?.modelName,
    modelProviderId: s.job?.modelProviderId,
    modelConfigRevision: s.job?.modelConfigRevision,
    attachmentIds: Array.isArray(s.job?.managedAttachments)
      ? s.job.managedAttachments.map((attachment) => attachment?.id)
      : [],
  })
  return { request: nextRequest, fingerprint: nextFingerprint }
}

async function prepareTrackedInvocation(s, context, preparedRequest, attempt) {
  context.assertActive()
  if (context.singlePhysicalAttempt && context.providerInvoked) {
    throw Object.assign(new Error('The one short-step continuation has already been sent.'), {
      code: 'REASONING_RUNAWAY', retryable: false,
    })
  }
  const requestFingerprint = fingerprintModelRequest(preparedRequest, {
    jobId: s.job?.id,
    stepId: s.step?.id,
    iteration: s.iter,
    modelName: s.job?.modelName,
    modelProviderId: s.job?.modelProviderId,
    modelConfigRevision: s.job?.modelConfigRevision,
    attachmentIds: Array.isArray(s.job?.managedAttachments)
      ? s.job.managedAttachments.map((attachment) => attachment?.id)
      : [],
  })
  let effectiveRequest = preparedRequest
  let effectiveFingerprint = requestFingerprint
  let recoveredNextAttempt = null
  if (s.restoredModelInvocation) {
    const previousDiagnostics = s.restoredModelInvocation.modelRequestDiagnostics || null
    const resolution = await reconcileRecoveredModelInvocation(s.restoredModelInvocation, {
      fingerprint: requestFingerprint,
      iteration: s.iter,
      modelName: s.job?.modelName,
      modelProviderId: s.job?.modelProviderId,
      modelConfigRevision: s.job?.modelConfigRevision,
      reconcileRequest: s.reconcileModelRequest,
    })
    context.assertActive()
    s.restoredModelInvocation = null
    s.modelInvocation = resolution.invocation || null
    let recoveredBudgetError = null
    if (resolution.kind === 'replay' && resolution.invocation?.usageApplied === false) {
      try { recordRecoveredModelResult(s.budget, resolution.response, { ...context.budgetOptions, modelCallAlreadyCounted: resolution.invocation.callBudgetApplied === true }) }
      catch (error) { recoveredBudgetError = error }
      s.modelInvocation = { ...resolution.invocation, usageApplied: true }
    }
    if (resolution.checkpointRequired) {
      context.assertActive()
      await s.checkpointBarrier.flush({
        meta: {
          boundary: 'model-request-reconciled',
          iteration: s.iter,
          attempt: resolution.invocation.attempt,
          modelRequestId: resolution.invocation.id,
          outcome: resolution.invocation.status,
        },
      })
      context.assertActive()
    }
    if (resolution.kind === 'replay') {
      context.preparedInvocation = {
        cached: true,
        ...resolution,
        ...(recoveredBudgetError ? { budgetError: recoveredBudgetError } : {}),
      }
      return { ...effectiveRequest, modelRequestId: resolution.invocation.id }
    }
    recoveredNextAttempt = resolution.nextAttempt || null
    const hinted = applyTimeoutRecoveryHintToRequest(
      s,
      effectiveRequest,
      effectiveFingerprint,
      resolution,
      previousDiagnostics,
    )
    effectiveRequest = hinted.request
    effectiveFingerprint = hinted.fingerprint
  }
  context.assertActive()
  const invocation = createModelInvocation({
    fingerprint: effectiveFingerprint,
    jobId: s.job?.id,
    stepId: s.step?.id,
    iteration: s.iter,
    attempt: recoveredNextAttempt || attempt,
    modelName: s.job?.modelName,
    modelProviderId: s.job?.modelProviderId,
    modelConfigRevision: s.job?.modelConfigRevision,
  })
  s.modelInvocation = invocation
  context.preparedInvocation = { cached: false, invocation }
  context.assertActive()
  await s.checkpointBarrier.beforeSideEffect({
    meta: {
      boundary: 'model-request',
      iteration: s.iter,
      attempt,
      modelRequestId: invocation.id,
    },
  })
  context.assertActive()
  return {
    ...effectiveRequest,
    modelRequestId: invocation.id,
    onProviderAttempt: async (providerAttempt) => {
      context.assertActive()
      if (s.modelInvocation?.id !== invocation.id || s.modelInvocation?.status !== 'in_flight') {
        const error = new Error('physical Provider attempt lost its model invocation fence')
        error.code = 'MODEL_PROVIDER_ATTEMPT_CONFLICT'
        error.retryable = false
        error.unsafeToReplay = true
        throw error
      }
      s.modelInvocation = appendModelProviderAttempt(s.modelInvocation, providerAttempt)
      context.assertActive()
      await s.checkpointBarrier.beforeSideEffect({
        meta: {
          boundary: 'model-provider-attempt',
          iteration: s.iter,
          attempt: invocation.attempt,
          modelRequestId: invocation.id,
          physicalAttempt: providerAttempt.sequence,
          providerAttempt: providerAttempt.providerAttempt,
          failoverIndex: providerAttempt.failoverIndex,
          providerId: providerAttempt.providerId,
          modelName: providerAttempt.modelName,
        },
      })
      context.assertActive()
      if (providerAttempt.wireDiagnostics) {
        await emitWirePreparation(s, { wireDiagnostics: providerAttempt.wireDiagnostics,
          modelRequestId: invocation.id, physicalAttempt: providerAttempt.sequence, configRevision: invocation.configRevision,
          contextUsage: contextUsageObservation(s, { stage: 'prepared', messages: preparedRequest.messages, tools: preparedRequest.tools }) })
      } else await publishContextUsage(s, { stage: 'prepared', messages: preparedRequest.messages, tools: preparedRequest.tools })
      context.assertActive()
    },
  }
}

async function executeTrackedInvocation(s, context, preparedRequest) {
  context.assertActive()
  if (context.preparedInvocation?.cached) {
    if (context.preparedInvocation.budgetError) throw context.preparedInvocation.budgetError
    return context.preparedInvocation.response
  }
  const invocation = context.preparedInvocation?.invocation
  try {
    const summaryBudget = context.consumeSummaryBudget?.(1)
    if (summaryBudget?.ok === false) {
      throw Object.assign(semanticSummaryError('SUMMARY_BUDGET_EXCEEDED', summaryBudget.reason || 'Semantic summary budget exceeded'), { modelRequestOutcome: 'not_sent' })
    }
    const response = await runWithModelBudget(
      s.budget,
      () => {
        context.assertActive()
        context.providerInvoked = true
        s.modelInvocation = { ...s.modelInvocation, callBudgetApplied: true }
        return s.runModel({
          ...preparedRequest,
          ...(context.reasoningStepMaxChars ? { reasoningStepMaxChars: context.reasoningStepMaxChars } : {}),
          ...(context.singlePhysicalAttempt ? { singlePhysicalAttempt: true } : {}),
          onBufferedReasoningProgress: context.heartbeat.recordDelta && (async () => {
            context.assertActive()
            await context.heartbeat.recordDelta()
          }),
          onToolCallProgress: async (progress) => {
            context.assertActive()
            await context.heartbeat.recordToolProgress?.(progress)
            await context.onToolCallStarted?.(progress)
          },
        })
      },
      context.budgetOptions,
    )
    context.assertActive()
    const checkpointed = s.modelInvocation?.id === invocation.id ? s.modelInvocation : invocation
    s.modelInvocation = {
      ...checkpointed,
      status: 'completed',
      response: snapshotModelResponse(response),
      usageApplied: true,
    }
    context.assertActive()
    await s.checkpointBarrier.flush({
      meta: {
        boundary: 'model-response', iteration: s.iter,
        attempt: invocation.attempt, modelRequestId: invocation.id,
      },
    })
    context.assertActive()
    return response
  } catch (error) {
    if (context.requestFenceFailures.has(error)) throw error
    context.assertActive()
    const checkpointed = s.modelInvocation?.id === invocation.id ? s.modelInvocation : invocation
    if (String(s.signal?.reason?.code || '').trim().toUpperCase() === 'TURN_PAUSE_REQUESTED') {
      if (checkpointed?.status === 'in_flight') {
        s.modelInvocation = { ...checkpointed, status: 'failed', errorCode: 'TURN_PAUSE_REQUESTED' }
        try {
          await s.checkpointBarrier.flush({
            meta: {
              boundary: 'model-request-paused', iteration: s.iter,
              attempt: invocation.attempt, modelRequestId: invocation.id,
            },
          })
        } catch { /* pause settles cleanly even if checkpoint flush is fenced */ }
      }
      throw s.signal.reason instanceof Error ? s.signal.reason : error
    }
    if (error?.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN') {
      // Diagnostics are not a response or proof of non-execution. Keep the
      // invocation unknown/in-flight and all existing reconciliation fences.
      if (s.signal?.aborted || preparedRequest.signal?.aborted) throw error
      const diagnostics = checkpointed.status === 'in_flight' ? snapshotInterruptedModelRequest(checkpointed, error) : null
      if (diagnostics) {
        context.assertActive()
        s.modelInvocation = { ...checkpointed, modelRequestDiagnostics: diagnostics }
        await s.checkpointBarrier.flush({ meta: {
          boundary: 'model-request-diagnostics', iteration: s.iter,
          attempt: invocation.attempt, modelRequestId: invocation.id,
        } })
        context.assertActive()
        try { error.modelRequestDiagnostics = publicModelRequestDiagnostics(diagnostics) } catch { /* retain frozen primary error */ }
      }
      throw error
    }
    if (error?.partialModelResult) {
      s.modelInvocation = {
        ...checkpointed,
        status: 'completed',
        response: snapshotModelResponse(error.partialModelResult),
        usageApplied: true,
      }
      context.assertActive()
      await s.checkpointBarrier.flush({
        meta: {
          boundary: 'model-response', iteration: s.iter,
          attempt: invocation.attempt, modelRequestId: invocation.id,
        },
      })
      context.assertActive()
      throw error
    }
    if (error?.code === 'CHECKPOINT_FLUSH_FAILED') {
      error.unsafeToReplay = true
      throw error
    }
    if (error?.modelRequestOutcome === 'not_sent') {
      s.modelInvocation = { ...checkpointed, status: 'not_sent' }
      context.assertActive()
      await s.checkpointBarrier.flush({
        meta: {
          boundary: 'model-request-not-sent', iteration: s.iter,
          attempt: invocation.attempt, modelRequestId: invocation.id,
        },
      })
      context.assertActive()
      throw error
    }
    if (error?.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN' || error?.unsafeToReplay === true) throw error
    context.assertActive()
    const failureUsage = error?.modelRequestOutcome === 'failed' && isContextOverflowWithoutGeneration(error)
      ? normalizeModelUsage(error.usage) : null
    if (failureUsage && checkpointed.failureUsageApplied !== true) s.budget.trackModelUsage?.(failureUsage)
    s.modelInvocation = {
      ...checkpointed,
      status: 'failed',
      errorCode: String(error?.code || 'MODEL_CALL_FAILED'),
      ...(failureUsage ? { failureUsage, failureUsageApplied: true } : {}),
    }
    context.assertActive()
    await s.checkpointBarrier.flush({
      meta: {
        boundary: 'model-request-failed', iteration: s.iter,
        attempt: invocation.attempt, modelRequestId: invocation.id,
      },
    })
    context.assertActive()
    throw error
  }
}

async function invokeModelWithCompatibilityFallback(s, context, modelRequest) {
  const invoke = (requestPayload) => runModelStep({
    request: requestPayload,
    loopEvents: s.activeLoopEvents,
    context: s.loopEventContext({ phase: 'model-request' }),
    beforeRequest: ({ request, attempt }) => prepareTrackedInvocation(s, context, request, attempt),
    runModel: (request) => executeTrackedInvocation(s, context, request),
  })
  await context.heartbeat.beginRequest()
  try {
    const response = await invoke(modelRequest)
    context.assertActive()
    return response
  } catch (error) {
    if (context.requestFenceFailures.has(error)) throw error
    context.assertActive()
    const forcedChoice = modelRequest?.toolChoice
    if (context.singlePhysicalAttempt || context.forcedFallbackUsed
      || !forcedChoice
      || typeof forcedChoice !== 'object'
      || !isForcedToolChoiceCompatibilityError(error)) throw error
    context.forcedFallbackUsed = true
    const compatibleRequest = { ...modelRequest }
    delete compatibleRequest.toolChoice
    context.assertActive()
    await context.heartbeat.beginRequest()
    context.assertActive()
    const response = await invoke(compatibleRequest)
    context.assertActive()
    return response
  }
}

async function callTrackedModel(s, options) {
  const {
    messages,
    tools = [],
    toolChoice,
    consumeBudget,
    allowOverBudget = false,
    onTextDelta,
    onReasoningDelta,
    onToolCallStarted = null,
    reasoningStepMaxChars = null,
    singlePhysicalAttempt = false,
    requestSignal = s.signal,
    assertRequestActive = null,
  } = options
  if (assertRequestActive !== null && typeof assertRequestActive !== 'function') {
    throw new TypeError('assertRequestActive must be a function or null')
  }
  // A cancelled turn must not start another model request, not even for a
  // wrap-up answer. Fail before the heartbeat, budget or message preparation so
  // cancellation never re-enters the model transport.
  if (requestSignal?.aborted) {
    const reason = requestSignal.reason
    if (reason instanceof Error) throw reason
    const error = new Error('Turn cancelled')
    error.name = 'AbortError'
    throw error
  }
  const requestFenceFailures = new Set()
  const assertActive = () => {
    if (!assertRequestActive) return
    try {
      const result = assertRequestActive()
      if (result && typeof result.then === 'function') {
        throw new TypeError('assertRequestActive must be synchronous')
      }
    } catch (error) {
      requestFenceFailures.add(error)
      throw error
    }
  }
  assertActive()
  if (typeof s.onModelPhase === 'function') {
    await s.onModelPhase({ phase: 'started', iteration: s.iter })
    assertActive()
  }
  const heartbeat = createModelPhaseHeartbeat({
    onPhase: s.onModelPhase,
    iteration: s.iter,
    intervalMs: s.modelHeartbeatIntervalMs,
  })
  const ephemeralMessages = s.pendingEphemeralToolMessages.splice(0)
  const context = {
    assertActive,
    requestFenceFailures,
    heartbeat,
    budgetOptions: { allowOverBudget },
    reasoningStepMaxChars,
    singlePhysicalAttempt,
    providerInvoked: false,
    preparedInvocation: null,
    forcedFallbackUsed: false,
    onToolCallStarted: typeof onToolCallStarted === 'function' ? onToolCallStarted : null,
  }
  try {
    assertActive()
    const request = await callModelWithContextRecovery({
      messages,
      ephemeralMessages,
      tools,
      callModel: (modelRequest) => {
        assertCompactionRequestSettled(s)
        // The continuation may no longer see every pre-compaction tool receipt.
        // A deterministic, contraction-only projection runs before fingerprinting,
        // and the same persisted cue mode is used when reconciling this request.
        const scopedCue = context.singlePhysicalAttempt && currentExecutionShortStepReservation(s)?.editCue === SCOPED_VISIBLE_EDIT_CUE
        const messages = scopedCue ? projectScopedEditInstruction(modelRequest.messages) : modelRequest.messages
        return invokeModelWithCompatibilityFallback(s, context, messages === modelRequest.messages ? modelRequest : { ...modelRequest, messages })
      },
      callSummaryModel: async (modelRequest) => {
        if (singlePhysicalAttempt) throw semanticSummaryError('SUMMARY_BUDGET_EXCEEDED', 'Short-step continuations cannot send a separate model summary request.')
        const assertSummaryActive = () => { assertActive(); assertContextRecoveryActive(modelRequest.signal) }
        assertSummaryActive()
        const cached = cachedCompactionResponse(s, modelRequest)
        if (cached) return { ...cached, [SEMANTIC_SUMMARY_CACHE_HIT]: true }
        assertMainRequestSettled(s)
        const summaryContext = { ...context, assertActive: assertSummaryActive, budgetOptions: { allowOverBudget: false }, consumeSummaryBudget: consumeBudget, preparedInvocation: null, forcedFallbackUsed: false, heartbeat: { beginRequest: async () => {} } }
        const response = await invokeModelWithCompatibilityFallback(compactionInvocationState(s), summaryContext, modelRequest)
        assertSummaryActive()
        await cacheCompactionResponse(s, modelRequest, response)
        assertSummaryActive()
        return summaryContext.preparedInvocation?.cached ? { ...response, [SEMANTIC_SUMMARY_CACHE_HIT]: true } : response
      },
      recoveryCheckpoint: createCompactionRecoveryCheckpoint(s),
      onCompactionProgress: (progress) => s.onModelPhase?.({ phase: progress.phase === 'fallback' ? 'compaction_fallback' : 'compacting', iteration: s.iter, compaction: progress }),
      isContextLengthError,
      contextWindow: s.contextWindow,
      locale: s.job?.locale,
      semanticSummary: s.semanticSummary,
      signal: requestSignal,
      userId: s.job?.userId || null,
      sessionId: s.recoverySessionId,
      compactionArchivePort: s.compactionArchivePort,
      observedUsage: s.modelContextUsage
        ? {
            observedInputTokens: s.modelContextUsage.inputTokens,
            observedEstimatedTokens: s.modelContextUsage.inputEstimatedTokens,
          }
        : undefined,
      activeState: snapshotActiveCompactionState(s),
      ...(toolChoice !== undefined ? { toolChoice } : {}),
      onTextDelta: async (text, metadata = {}) => {
        if (typeof text === 'string' && text.trim()) await heartbeat.recordDelta()
        if (typeof onTextDelta === 'function') await onTextDelta(text, metadata)
      },
      onReasoningDelta: async (text, metadata = {}) => {
        if (typeof text === 'string' && text.trim()) await heartbeat.recordDelta()
        if (typeof onReasoningDelta === 'function') await onReasoningDelta(text, metadata)
      },
    })
    assertActive()
    if (request.recovery?.compacted === true) {
      await observeLoopEvent({
        loopEvents: s.activeLoopEvents,
        event: 'compaction',
        value: { recovery: request.recovery, messages: request.messages },
        context: s.loopEventContext({ phase: 'context-compaction' }),
      })
      assertActive()
    }
    // The completed model-response checkpoint already contains the recipe.
    // A subsequent logical request in this live iteration starts a new scope.
    s.compactionCheckpoint = restoreCompactionCheckpoint()
    return { ...request, messages: stripEphemeralToolMediaMessages(request.messages) }
  } finally {
    await heartbeat.stop()
  }
}

export async function initializeSteering(s) {
  installArtifactSteeringContract(s)
  installTerminalCompletion(s)
  installSteeringMessageRuntime(s)
  if (s.restoredState?.pendingResumeSteering?.content) {
    applyResumeSteering(s, s.restoredState.pendingResumeSteering.content)
  }
  initializeExecutionBudget(s, resolveExecutionBudgetOptions)
  s.callTrackedModel = (options) => callTrackedModel(s, options)
  installConvergenceRuntime(s)
  if (s.restoredLocalHtmlDeliveryFailure) {
    const recovery = await s.handleLocalHtmlDeliveryFailure({
      failure: s.restoredLocalHtmlDeliveryFailure,
    })
    if (recovery.result) return { kind: 'return', value: recovery.result }
  }
  return { kind: 'next' }
}
