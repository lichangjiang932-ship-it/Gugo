import { recordProcessMemory } from '../utils/processMemory.js'
import {
  findEventPersistenceFailure,
  TURN_TERMINAL_PERSISTENCE_FAILURE_CODE,
} from './turnEventEmitter.js'
import { isSuccessfulTurnCompletedEvent } from '../../shared/turnEventProjection.js'
import { acceptanceReportFields } from '../../shared/acceptanceReport.js'
import { FINAL_ANSWER_EVIDENCE_CONTRADICTION } from '../../shared/finalAnswerAuditCodes.js'
import {
  isExplicitTurnCancellation,
  isManualRecoveryBlock,
  isRecord,
  isTurnPauseRequest,
  lostTurnLease,
} from './turnEnginePolicy.js'
import {
  createCompletedTurnMessage,
  createInitialCancellationMessage,
  createPausedTurnMessage,
} from './turnEvidenceMessageProjection.js'
import {
  deliveryArtifactFields,
  finalClarificationText,
  missingRequirementsForIncompleteReason,
  normalizeArtifactIds,
  normalizeIncompleteReason,
  normalizeTurnFailure,
  optionalDeliveryArtifactIds,
  publicIncompleteText,
} from './turnTerminalProjection.js'
import { logWarn } from '../utils/logger.js'

function requirePort(name, value) {
  if (typeof value !== 'function') throw new TypeError(`${name} is required`)
  return value
}

function backgroundModelCaller(state, runtime, userId) {
  return typeof state.bindBackgroundModel === 'function'
    ? state.bindBackgroundModel(runtime.ports.runMemoryModel)
    : ({ messages, signal }) => runtime.ports.runMemoryModel({ messages, signal, userId })
}

function usageFields(state) {
  return {
    ...(state.latestModelUsage ? { usage: state.latestModelUsage } : {}),
    ...(state.turnModelUsage ? { turnModelUsage: state.turnModelUsage } : {}),
    ...(state.latestEstimatedPromptTokens !== null
      ? { estimatedPromptTokens: state.latestEstimatedPromptTokens }
      : {}),
  }
}

async function cancelBeforeExecution(runtime, {
  scope,
  signal,
  emitter,
  executionLease = null,
  turnStartedAt,
}) {
  if (!signal?.aborted) return false
  if (lostTurnLease(signal)) throw signal.reason
  const { userId, sessionId, turnId } = scope
  const cancelledAt = runtime.ports.now()
  const message = createInitialCancellationMessage({
    userId, sessionId, turnId, turnStartedAt, cancelledAt,
  })
  const atomic = !!runtime.ports.commitTurnBoundary
  await emitter('turn.cancelled', {
    code: 'TURN_CANCELLED',
    partialText: '',
    artifactIds: [],
    deliveryArtifactIds: [],
    verifiedLocalFiles: [],
    retainedLocalFiles: [],
    iterations: 0,
  }, {
    commitEvent: atomic
      ? ({ event }) => runtime.ports.commitTurnBoundary({
          userId, event, message, executionLease,
        })
      : null,
    afterAppend: atomic
      ? null
      : async () => {
          try { await runtime.ports.writeMessage(message) }
          catch (error) {
            logWarn('turn.legacy_evidence_projection', error, {
              userId, sessionId, turnId, state: 'cancelled',
            })
          }
        },
  })
  return true
}

async function settleCancelledResult(runtime, context) {
  const { state, evidence, recordCanaryTerminal } = context
  const cancelledAt = runtime.ports.now()
  const verifiedLocalFiles = evidence.verifiedLocalFilesAt(cancelledAt)
  const retainedLocalFiles = evidence.retainedLocalFilesAt(cancelledAt, verifiedLocalFiles)
  const artifactIds = normalizeArtifactIds(state.checkpointArtifactIds)
  const partialText = publicIncompleteText(state.streamedAssistantText, '')
  const deliveryArtifactIds = normalizeArtifactIds(state.checkpointDeliveryArtifactIds)
  const evidenceOptions = {
    state: 'cancelled', text: partialText, artifactIds, deliveryArtifactIds,
    iterations: state.checkpointIterations, verifiedLocalFiles, retainedLocalFiles,
    writtenAt: cancelledAt,
  }
  await evidence.emitter('turn.cancelled', {
    code: 'TURN_CANCELLED', partialText, artifactIds, deliveryArtifactIds,
    verifiedLocalFiles, retainedLocalFiles, iterations: state.checkpointIterations,
    ...usageFields(state),
  }, evidence.boundaryOptions(evidenceOptions, {
    legacyAfterAppend: true,
    legacyBestEffort: true,
  }))
  await recordCanaryTerminal('cancelled', null, cancelledAt, partialText)
}

function normalizedIncompleteResult(result) {
  if (result?.incomplete || result?.interrupted || result?.paused
    || isSuccessfulTurnCompletedEvent({ type: 'turn.completed', payload: result })) return result
  return {
    ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
    incomplete: true,
    partialText: result?.partialText || result?.text || '',
    reason: result?.incompleteReason || result?.reason || 'turn_incomplete',
  }
}

async function settleInterruptedResult(runtime, context) {
  const { result, state, evidence } = context
  const artifactIds = normalizeArtifactIds(result.artifactIds ?? state.checkpointArtifactIds)
  const deliveryArtifactIds = optionalDeliveryArtifactIds(
    result,
    normalizeArtifactIds(state.checkpointDeliveryArtifactIds),
  )
  const iterations = Math.max(0, Number(result.iterations) || state.checkpointIterations)
  const partialText = publicIncompleteText(result.partialText || state.streamedAssistantText, '')
  const interruptedAt = runtime.ports.now()
  const verifiedLocalFiles = evidence.verifiedLocalFilesAt(interruptedAt)
  const retainedLocalFiles = evidence.retainedLocalFilesAt(interruptedAt, verifiedLocalFiles)
  const incompleteReason = normalizeIncompleteReason(
    result.incompleteReason || result.reasonCode || result.reason,
    'model_call_interrupted',
  )
  const explicitMissing = Array.isArray(result.missingRequirements) ? result.missingRequirements : []
  const missingRequirements = explicitMissing.length > 0
    ? explicitMissing
    : missingRequirementsForIncompleteReason(incompleteReason)
  const failure = normalizeTurnFailure({
    code: result.code,
    modelRequestDiagnostics: result.modelRequestDiagnostics,
    incompleteReason,
    missingRequirements,
    retryable: true,
    taskVerification: result.taskVerification,
  }, { code: 'MODEL_CALL_INTERRUPTED', retryable: true })
  const evidenceOptions = {
    state: 'interrupted', text: partialText, artifactIds, deliveryArtifactIds,
    iterations, error: failure, verifiedLocalFiles, retainedLocalFiles,
    writtenAt: interruptedAt,
  }
  await evidence.emitter('turn.interrupted', {
    code: failure.code,
    error: failure,
    incompleteReason: failure.incompleteReason,
    missingRequirements: failure.missingRequirements,
    ...(failure.taskVerification ? { taskVerification: failure.taskVerification } : {}),
    retryable: true,
    text: partialText,
    partialText,
    artifactIds,
    ...deliveryArtifactFields(deliveryArtifactIds),
    verifiedLocalFiles,
    retainedLocalFiles,
    iterations,
    ...usageFields(state),
  }, evidence.boundaryOptions(evidenceOptions, { legacyBeforeAppend: true }))
}

async function settleIncompleteResult(runtime, context) {
  const { result, state, evidence, recordCanaryTerminal } = context
  const resultCode = String(result.code || '').trim()
  // A streamed rejected draft is not a publishable partial result. The
  // allowlisted diagnostic codes below remain available to every client.
  const partialText = resultCode === FINAL_ANSWER_EVIDENCE_CONTRADICTION
    || result.reason === 'final_answer_evidence_contradiction'
    ? '' : publicIncompleteText(result.partialText || state.streamedAssistantText, '')
  const incompleteReason = normalizeIncompleteReason(
    result.budgetExceeded === true
      ? 'execution_budget_exhausted'
      : result.noProgress === true
        // A no-progress stop that knows its own reason keeps it; the generic
        // code is only the fallback for one that does not.
        ? (result.incompleteReason || 'tool_no_progress')
        : resultCode === 'REASONING_RUNAWAY' ? 'reasoning_runaway' : result.reason,
  )
  const explicitMissing = Array.isArray(result.missingRequirements) ? result.missingRequirements : []
  const missingRequirements = explicitMissing.length > 0
    ? explicitMissing
    : missingRequirementsForIncompleteReason(incompleteReason)
  const resultRetryable = typeof result.retryable === 'boolean'
    ? result.retryable
    : resultCode !== 'REASONING_RUNAWAY'
  const retryable = state.failedRetryActive ? false : resultRetryable
  const failure = normalizeTurnFailure({
    code: resultCode || 'TURN_INCOMPLETE',
    incompleteReason,
    missingRequirements,
    retryable,
    manualRetryable: state.failedRetryActive ? false : result.manualRetryable,
    taskVerification: result.taskVerification,
  }, { retryable })
  const artifactIds = normalizeArtifactIds(result.artifactIds ?? state.checkpointArtifactIds)
  const deliveryArtifactIds = optionalDeliveryArtifactIds(
    result,
    normalizeArtifactIds(state.checkpointDeliveryArtifactIds),
  )
  const iterations = Math.max(0, Number(result.iterations) || state.checkpointIterations)
  const failedAt = runtime.ports.now()
  const verifiedLocalFiles = evidence.verifiedLocalFilesAt(failedAt)
  const retainedLocalFiles = evidence.retainedLocalFilesAt(failedAt, verifiedLocalFiles)
  const report = acceptanceReportFields(result.acceptanceReport)
  const evidenceOptions = {
    ...report,
    state: 'failed', text: partialText, artifactIds, deliveryArtifactIds,
    iterations, error: failure, verifiedLocalFiles, retainedLocalFiles, writtenAt: failedAt,
  }
  await evidence.emitter('turn.failed', {
    ...report,
    ...(result?.workCyclePlanning && { workCyclePlanning: result.workCyclePlanning }),
    code: failure.code,
    error: failure,
    incompleteReason: failure.incompleteReason,
    missingRequirements: failure.missingRequirements,
    ...(failure.taskVerification ? { taskVerification: failure.taskVerification } : {}),
    partialText,
    artifactIds,
    ...deliveryArtifactFields(deliveryArtifactIds),
    verifiedLocalFiles,
    retainedLocalFiles,
    iterations,
    ...usageFields(state),
  }, evidence.boundaryOptions(evidenceOptions, { legacyBeforeAppend: true }))
  await recordCanaryTerminal('failed', failure.code, failedAt, partialText)
}

async function settlePausedResult(runtime, context) {
  const { scope, result, state, evidence } = context
  const { userId, sessionId, turnId } = scope
  const text = finalClarificationText(result)
  const clarification = isRecord(result.clarification)
    ? {
        ...result.clarification,
        ...(!text && !result.clarification.reason_code && !result.clarification.reasonCode
          ? { reason_code: 'clarification_required' }
          : {}),
      }
    : typeof result.clarification === 'string' && result.clarification.trim()
      ? {
          question: result.clarification.trim(),
          reason_code: 'clarification_required',
          blocker_kind: 'missing_info',
        }
      : { reason_code: 'clarification_required', blocker_kind: 'missing_info' }
  const artifactIds = normalizeArtifactIds(result.artifactIds ?? state.checkpointArtifactIds)
  const deliveryArtifactIds = optionalDeliveryArtifactIds(
    result,
    normalizeArtifactIds(state.checkpointDeliveryArtifactIds),
  )
  const iterations = Math.max(0, Number(result.iterations) || state.checkpointIterations)
  const pausedAt = runtime.ports.now()
  const verifiedLocalFiles = evidence.verifiedLocalFilesAt(pausedAt)
  const retainedLocalFiles = evidence.retainedLocalFilesAt(pausedAt, verifiedLocalFiles)
  const createMessage = (event) => createPausedTurnMessage({
    userId, sessionId, turnId, text, clarification,
    pausedEventSequence: event.sequence,
    checkpointMessages: state.checkpointMessages,
    publicTimeline: state.publicTimeline,
    reasoningTrace: state.reasoningTrace,
    baselineToolCallIds: state.baselineToolCallIds,
    verifiedLocalFiles, retainedLocalFiles, artifactIds, deliveryArtifactIds, iterations,
    pluginPromptBlockIds: state.promptContextSnapshot?.pluginPromptBlockIds,
    compactionArchiveId: result?.recovery?.archiveId || null,
    compactionRecovery: result?.recovery || state.checkpointRecovery,
    latestModelUsage: state.latestModelUsage,
    requestDiagnostics: state.requestDiagnostics,
    turnModelUsage: state.turnModelUsage,
    agentId: state.promptContext?.effectiveAgentId || state.agentId || null,
    latestEstimatedPromptTokens: state.latestEstimatedPromptTokens,
    effectiveTurnStartedAt: state.effectiveTurnStartedAt,
    pausedAt,
  })
  await evidence.emitter('turn.paused', {
    text, clarification, artifactIds, ...deliveryArtifactFields(deliveryArtifactIds),
    verifiedLocalFiles, retainedLocalFiles, iterations, ...usageFields(state),
  }, evidence.atomicTurnBoundary
    ? { commitEvent: ({ event }) => evidence.commitBoundaryEvent({ event, message: createMessage(event) }) }
    : { beforeAppend: async (event) => runtime.ports.writeMessage(createMessage(event)) })
}

async function settleCompletedResult(runtime, context) {
  const { scope, result, state, evidence, recordCanaryTerminal } = context
  const { userId, sessionId, turnId } = scope
  const text = String(result?.text || '')
  const artifactIds = normalizeArtifactIds(result?.artifactIds ?? state.checkpointArtifactIds)
  const deliveryArtifactIds = optionalDeliveryArtifactIds(result, state.checkpointDeliveryArtifactIds)
  const completedAt = runtime.ports.now()
  const verifiedLocalFiles = evidence.verifiedLocalFilesAt(completedAt, {
    hostVerifiedPaths: Array.isArray(result?.hostVerifiedLocalPaths) ? result.hostVerifiedLocalPaths : [],
  })
  const retainedLocalFiles = evidence.retainedLocalFilesAt(completedAt, verifiedLocalFiles)
  const referencedLocalFiles = typeof evidence.referencedLocalFilesAt === 'function'
    ? evidence.referencedLocalFilesAt({ assistantText: text, verifiedLocalFiles, retainedLocalFiles })
    : []
  const iterations = result?.iterations || 0
  const report = acceptanceReportFields(result?.acceptanceReport)
  const message = createCompletedTurnMessage({
    ...report,
    userId, sessionId, turnId, text,
    checkpointMessages: state.checkpointMessages,
    publicTimeline: state.publicTimeline,
    reasoningTrace: state.reasoningTrace,
    baselineToolCallIds: state.baselineToolCallIds,
    verifiedLocalFiles, retainedLocalFiles,
    ...(referencedLocalFiles.length > 0 ? { referencedLocalFiles } : {}),
    artifactIds, deliveryArtifactIds, iterations,
    pluginPromptBlockIds: state.promptContextSnapshot?.pluginPromptBlockIds,
    compactionArchiveId: result?.recovery?.archiveId || null,
    compactionRecovery: result?.recovery || state.checkpointRecovery,
    latestModelUsage: state.latestModelUsage,
    requestDiagnostics: state.requestDiagnostics,
    turnModelUsage: state.turnModelUsage,
    agentId: state.promptContext?.effectiveAgentId || state.agentId || null,
    latestEstimatedPromptTokens: state.latestEstimatedPromptTokens,
    effectiveTurnStartedAt: state.effectiveTurnStartedAt,
    completedAt,
  })
  await evidence.emitter('turn.completed', {
    ...report,
    ...(result?.workCyclePlanning && { workCyclePlanning: result.workCyclePlanning }),
    text, artifactIds, ...deliveryArtifactFields(deliveryArtifactIds),
    verifiedLocalFiles, retainedLocalFiles,
    ...(referencedLocalFiles.length > 0 ? { referencedLocalFiles } : {}),
    iterations, ...usageFields(state),
  }, {
    commitEvent: evidence.atomicTurnBoundary
      ? ({ event }) => evidence.commitBoundaryEvent({ event, message })
      : null,
    afterAppend: evidence.atomicTurnBoundary
      ? null
      : async () => {
          try { await runtime.ports.writeMessage(message) }
          catch (error) {
            logWarn('turn.legacy_evidence_projection', error, {
              userId, sessionId, turnId, state: 'completed',
            })
          }
        },
  })
  await recordCanaryTerminal('completed', null, completedAt, text)
  void runtime.ports.dispatchHooks?.({
    userId,
    event: 'notification',
    tool: null,
    args: { text: text.slice(0, 4_000), artifactIds, ...deliveryArtifactFields(deliveryArtifactIds), iterations },
    sessionId,
  }).catch(() => {})
  try {
    runtime.ports.scheduleMemoryExtraction({
      ...(result.verifiedRepair ? { verifiedRepair: result.verifiedRepair, locale: state.locale } : {}),
      userId,
      sessionId,
      agentId: state.promptContext?.effectiveAgentId || state.agentId || null,
      messages: state.historyMessages,
      assistantText: text,
      callModel: backgroundModelCaller(state, runtime, userId),
    })
  } catch (error) {
    logWarn('turn.memory_extraction_schedule', error, { userId, sessionId, turnId })
  }
  try {
    // The journal accumulates one episode at a time; this only pays for a model
    // call once it has earned one (see experienceAbstraction).
    runtime.ports.scheduleExperienceAbstraction?.({
      userId,
      callModel: backgroundModelCaller(state, runtime, userId),
    })
  } catch (error) {
    logWarn('turn.experience_abstraction_schedule', error, { userId, sessionId, turnId })
  }
}

function buildUserPausedResult(state, fallbackResult = null) {
  const clarification = isRecord(fallbackResult?.clarification)
    ? fallbackResult.clarification
    : { reason_code: 'user_paused' }
  return {
    text: publicIncompleteText(state.streamedAssistantText, '') || String(fallbackResult?.text || ''),
    paused: true,
    clarification,
    artifactIds: normalizeArtifactIds(fallbackResult?.artifactIds ?? state.checkpointArtifactIds),
    ...deliveryArtifactFields(
      optionalDeliveryArtifactIds(fallbackResult, normalizeArtifactIds(state.checkpointDeliveryArtifactIds)),
    ),
    iterations: Math.max(1, Number(fallbackResult?.iterations) || state.checkpointIterations || 1),
    recovery: fallbackResult?.recovery || state.checkpointRecovery,
  }
}

async function settleResult(runtime, context) {
  if (context.signal.aborted) {
    if (lostTurnLease(context.signal)) throw context.signal.reason
    if (isTurnPauseRequest(context.signal)) {
      return settlePausedResult(runtime, {
        ...context,
        result: context.result?.paused
          ? context.result
          : buildUserPausedResult(context.state, context.result),
      })
    }
    return settleCancelledResult(runtime, context)
  }
  context.result = normalizedIncompleteResult(context.result)
  if (context.result?.interrupted) return settleInterruptedResult(runtime, context)
  if (context.result?.incomplete) return settleIncompleteResult(runtime, context)
  if (context.result?.paused) return settlePausedResult(runtime, context)
  return settleCompletedResult(runtime, context)
}

async function settleError(runtime, context) {
  const { signal, error, state, evidence, recordCanaryTerminal } = context
  // A fenced owner cannot write a terminal event, but local callers still need
  // the execution failure. Preserve its identity and any checkpoint cause chain.
  if (lostTurnLease(signal, error)) throw lostTurnLease(null, error) ? error : signal.reason
  if (isTurnPauseRequest(signal, error)) {
    return settlePausedResult(runtime, { ...context, result: buildUserPausedResult(state) })
  }
  // Cancelling the user's task does not settle the upstream model request.
  // Only an explicit abort of this host's controller may change the terminal
  // presentation; the UNKNOWN error and in-flight checkpoint remain intact.
  const cancelledModelRequest = signal?.aborted === true
    && ['TURN_CANCEL_REQUESTED', 'USER_STOPPED'].includes(String(signal.reason?.code || '').trim().toUpperCase())
    && String(error?.code || '').trim().toUpperCase() === 'MODEL_REQUEST_OUTCOME_UNKNOWN'
  if (isManualRecoveryBlock(error) && !cancelledModelRequest) return evidence.emitBlocked(error)
  if (String(error?.code || '').trim().toUpperCase() === TURN_TERMINAL_PERSISTENCE_FAILURE_CODE) {
    throw error
  }
  const deferredFailure = findEventPersistenceFailure(error)
  if (deferredFailure) return evidence.emitFailed(deferredFailure)
  if (!isExplicitTurnCancellation(signal, error)) return evidence.emitFailed(error)
  const cancelledAt = runtime.ports.now()
  const verifiedLocalFiles = evidence.verifiedLocalFilesAt(cancelledAt)
  const retainedLocalFiles = evidence.retainedLocalFilesAt(cancelledAt, verifiedLocalFiles)
  const artifactIds = normalizeArtifactIds(state.checkpointArtifactIds)
  const partialText = publicIncompleteText(state.streamedAssistantText, '')
  const deliveryArtifactIds = normalizeArtifactIds(state.checkpointDeliveryArtifactIds)
  const evidenceOptions = {
    state: 'cancelled', text: partialText, artifactIds, deliveryArtifactIds,
    iterations: state.checkpointIterations, verifiedLocalFiles, retainedLocalFiles,
    writtenAt: cancelledAt,
  }
  try {
    await evidence.emitter('turn.cancelled', {
      code: 'TURN_CANCELLED', partialText, artifactIds, deliveryArtifactIds,
      verifiedLocalFiles, retainedLocalFiles, iterations: state.checkpointIterations,
      ...usageFields(state),
    }, evidence.boundaryOptions(evidenceOptions, {
      legacyAfterAppend: true,
      legacyBestEffort: true,
    }))
  } catch (terminalError) {
    const deferred = findEventPersistenceFailure(terminalError)
    if (!deferred) throw terminalError
    await evidence.emitFailed(deferred)
    return
  }
  await recordCanaryTerminal('cancelled', null, cancelledAt, evidenceOptions.text)
}

/** Project model-loop results and errors into one durable terminal outcome. */
export function createTurnTerminalOutcomeRuntime({
  now,
  writeMessage,
  commitTurnBoundary = null,
  dispatchHooks = null,
  scheduleMemoryExtraction,
  scheduleExperienceAbstraction = null,
  runMemoryModel,
} = {}) {
  const runtime = {
    ports: {
      now: requirePort('now', now),
      writeMessage: requirePort('writeMessage', writeMessage),
      commitTurnBoundary: typeof commitTurnBoundary === 'function' ? commitTurnBoundary : null,
      dispatchHooks: typeof dispatchHooks === 'function' ? dispatchHooks : null,
      scheduleMemoryExtraction: requirePort('scheduleMemoryExtraction', scheduleMemoryExtraction),
      // Optional: the experience journal lives in a workspace that may not be
      // writable, and a missing abstraction hook must not fail a finished turn.
      scheduleExperienceAbstraction: typeof scheduleExperienceAbstraction === 'function'
        ? scheduleExperienceAbstraction : null,
      runMemoryModel: requirePort('runMemoryModel', runMemoryModel),
    },
  }
  const measured = settle => async input => {
    const outcome = await settle(runtime, input)
    recordProcessMemory('turn-end')
    return outcome
  }
  return Object.freeze({
    cancelBeforeExecution: measured(cancelBeforeExecution),
    settleResult: measured(settleResult),
    settleError: measured(settleError),
  })
}
