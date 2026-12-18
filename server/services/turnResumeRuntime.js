import { isPlainObject } from '../utils/toolCallPrimitives.js'
import { isTerminalTurnEventType } from './turnEventEmitter.js'
import { isSuccessfulTurnCompletedEvent } from '../../shared/turnEventProjection.js'
import { recoveryCandidateVersion } from './turnEnginePolicy.js'
import {
  excludeVerifiedLocalFiles,
  isValidActiveFailedRetryAttempt,
  isValidFailedRetryAttemptRecord,
  mergeLocalFileReceipts,
  normalizeResolutionPath,
  replayPersistedTurnEvents,
} from './turnRecoveryProjection.js'
import { normalizeServerToolsConfig } from './turnToolSpecs.js'
import { normalizeTurnIntentMode } from '../utils/executionIntent.js'
import {
  normalizeTurnApprovalMode as normalizeTurnApprovalModeOverride,
  normalizeTurnIds as normalizeIds,
  normalizeTurnModelMode as normalizeModelMode,
  normalizeTurnOptionalId as normalizeOptionalId,
} from './turnStartRuntime.js'
import { createTurnResolutionRuntime, isUserPausedEvent, TurnEngineError } from './turnResolutionRuntime.js'
import { createTurnResumeDirectoryGrantGuard } from './turnResumeDirectoryGrant.js'
import { recoverTurnDirectory } from './turnExistingEditBinding.js'
import { hasOnlyPrivateDraftWork } from './turnFailedRetryPolicy.js'

function rejectResumeApprovalModeOverride(value) {
  if (value === null || value === undefined) return
  throw new TurnEngineError(
    'TURN_APPROVAL_MODE_OVERRIDE_FORBIDDEN',
    'approvalMode cannot be changed while resuming a turn; the persisted turn mode is restored',
    409,
  )
}

function activeKey(userId, sessionId, turnId) {
  return `${userId}\u0000${sessionId}\u0000${turnId}`
}

function isTerminalResumeEvent(event) {
  if (!isTerminalTurnEventType(event?.type)) return false
  return event.type !== 'turn.completed' || isSuccessfulTurnCompletedEvent(event)
}

function normalizePositiveInteger(value) {
  const normalized = Number(value)
  return Number.isInteger(normalized) && normalized > 0 ? normalized : null
}

export {
  DEFAULT_MODEL_INTERRUPTION_MAX_ATTEMPTS,
  modelInterruptionRecoveryState,
  resolveModelInterruptionMaxAttempts,
} from './turnResumeModelRecovery.js'
import {
  isModelRecoveryExhaustedBlock,
  modelInterruptionRecoveryState,
  persistedPayloadValues,
  recoveryStateMatchesBoundary,
  resolveModelInterruptionMaxAttempts,
} from './turnResumeModelRecovery.js'

function persistedRecoveryEvidence(events) {
  const evidence = {}
  const partialTextValues = persistedPayloadValues(events, ['partialText', 'text'])
  const partialText = partialTextValues
    .map((value) => String(value || ''))
    .filter((value) => value.trim().length > 0)
    .at(-1)
  if (partialText !== undefined) {
    evidence.partialText = partialText
  } else if (partialTextValues.length > 0) {
    evidence.partialText = ''
  }

  for (const field of ['artifactIds', 'deliveryArtifactIds']) {
    const values = persistedPayloadValues(events, field)
    const ids = [...new Set(values
      .filter(Array.isArray)
      .flat()
      .map((value) => String(value || '').trim())
      .filter(Boolean))]
    if (ids.length > 0 || values.some(Array.isArray)) evidence[field] = ids
  }

  const verifiedValues = persistedPayloadValues(events, 'verifiedLocalFiles')
  const retainedValues = persistedPayloadValues(events, 'retainedLocalFiles')
  const verifiedLocalFiles = mergeLocalFileReceipts(...verifiedValues.filter(Array.isArray))
  const retainedLocalFiles = excludeVerifiedLocalFiles(
    mergeLocalFileReceipts(...retainedValues.filter(Array.isArray)),
    verifiedLocalFiles,
  )
  if (verifiedLocalFiles.length > 0 || verifiedValues.some(Array.isArray)) {
    evidence.verifiedLocalFiles = verifiedLocalFiles
  }
  if (retainedLocalFiles.length > 0 || retainedValues.some(Array.isArray)) {
    evidence.retainedLocalFiles = retainedLocalFiles
  }

  const taskVerification = persistedPayloadValues(events, 'taskVerification')
    .filter((value) => value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length > 0)
    .at(-1)
  if (taskVerification) {
    evidence.taskVerification = taskVerification
  }

  const iterations = persistedPayloadValues(events, 'iterations')
    .map(Number)
    .filter(Number.isFinite)
  if (iterations.length > 0) {
    evidence.iterations = Math.max(0, ...iterations)
  }
  return evidence
}

function attachPersistedRecoveryEvidence(error, events) {
  Object.assign(error, persistedRecoveryEvidence(events))
  return error
}

const {
  hasSufficientDirectoryGrant,
  normalizeResolution: normalizeTurnResolution,
  pauseState,
  validateForPause: validateResolutionForPause,
} = createTurnResolutionRuntime({ normalizePath: normalizeResolutionPath })

/**
 * Durable turn resume orchestration, extracted from the TurnEngine
 * compatibility shell (KERNEL_BOUNDARY transition debt).
 *
 * The host supplies its persistence ports, private callbacks, and the live
 * activation map explicitly; this module owns every resume decision so the
 * engine shrinks toward an adapter/context execution shell without
 * duplicating the terminal-fence semantics.
 */
function deadLetterResumeError(last, recoveryState, events = [last]) {
  const error = new TurnEngineError(
    'TURN_RECOVERY_DEAD_LETTER',
    recoveryState?.errorMessage || last?.payload?.message
      || 'automatic turn recovery stopped; repair the execution environment and retry explicitly',
    409,
  )
  const failure = last?.payload?.error || last?.payload || {}
  error.retryable = false
  error.manualRetryable = true
  error.incompleteReason = failure.incompleteReason || 'recovery_blocked'
  error.missingRequirements = Array.isArray(failure.missingRequirements)
    ? failure.missingRequirements
    : ['execution_environment_repair', 'explicit_recovery_retry']
  error.recovery = recoveryState || {
    status: 'dead_letter',
    retryable: false,
    manualRetryable: true,
    errorCode: failure.code || last?.payload?.code || 'TURN_RECOVERY_BLOCKED',
    errorMessage: last?.payload?.message || 'turn recovery is blocked',
    ...(last ? { candidateVersion: recoveryCandidateVersion(last) } : {}),
  }
  throw attachPersistedRecoveryEvidence(error, events)
}

async function loadTurnResumeState(runtime, input) {
  const { deps, claimLegacySession, getTurn, resolveModelBinding } = runtime
  const { userId, sessionId, turnId, authMode, retryRecovery } = input
  rejectResumeApprovalModeOverride(input.requestedApprovalMode)
  if (!await deps.readSession({ userId, sessionId }) && authMode === 'local') {
    await claimLegacySession({ userId, sessionId, authMode })
  }
  const key = activeKey(userId, sessionId, turnId)
  const scope = { userId, sessionId, turnId }
  const started = await deps.lastEvent({ ...scope, type: 'turn.started' })
  if (!started) throw new TurnEngineError('TURN_NOT_FOUND', 'turn not found', 404)
  let last = await deps.lastEvent(scope)
  if (isTerminalResumeEvent(last)) {
    return { terminal: true, result: {
      turn: await getTurn(scope), scheduled: false, locallyActive: false, terminal: true,
    } }
  }
  const recoveryState = await deps.readRecoveryState(scope)
  const currentRecoveryState = recoveryStateMatchesBoundary(recoveryState, last)
    ? recoveryState
    : null
  if ((last?.type === 'turn.blocked' || currentRecoveryState?.status === 'dead_letter')
    && retryRecovery !== true) {
    deadLetterResumeError(last, currentRecoveryState)
  }
  const modelBinding = resolveModelBinding({
    userId,
    modelName: started.payload.modelName,
    modelProviderId: normalizeOptionalId(started.payload.modelProviderId),
    modelConfigRevision: normalizePositiveInteger(started.payload.modelConfigRevision),
    modelMode: normalizeModelMode(started.payload.modelMode),
    requirePersistedBinding: true,
  })
  let persistedEvents = await replayPersistedTurnEvents(deps.replayEvents, scope)
  const replayBoundary = persistedEvents.at(-1)
  if (Number.isInteger(replayBoundary?.sequence)
    && replayBoundary.sequence > (Number(last?.sequence) || 0)) last = replayBoundary
  if (isTerminalResumeEvent(last)) {
    return { terminal: true, result: {
      turn: await getTurn(scope), scheduled: false, locallyActive: false, terminal: true,
    } }
  }
  if (last?.type === 'turn.blocked' && retryRecovery !== true) {
    deadLetterResumeError(last, null, persistedEvents)
  }
  return { terminal: false, key, scope, started, last, modelBinding, persistedEvents }
}

async function blockExhaustedModelRecovery(runtime, input, resumeState) {
  const { deps, createEmitter, getTurn } = runtime
  let { last, persistedEvents } = resumeState
  let recovery = modelInterruptionRecoveryState(
    persistedEvents,
    resolveModelInterruptionMaxAttempts(deps.env),
  )
  if (recovery.exhausted) {
    const latestBoundary = await deps.lastEvent(resumeState.scope)
    if (isTerminalResumeEvent(latestBoundary)) {
      return { terminal: true, result: {
        turn: await getTurn(resumeState.scope),
        scheduled: false,
        locallyActive: false,
        terminal: true,
      } }
    }
    if (isModelRecoveryExhaustedBlock(latestBoundary)) {
      const failure = latestBoundary.payload?.error || latestBoundary.payload || {}
      const error = new TurnEngineError(
        'TURN_MODEL_RECOVERY_EXHAUSTED',
        `model recovery stopped after ${Number(failure.attempts) || recovery.attempts} interruptions without durable progress`,
        409,
      )
      error.retryable = false
      error.manualRetryable = true
      error.incompleteReason = failure.incompleteReason || 'recovery_attempts_exhausted'
      error.missingRequirements = Array.isArray(failure.missingRequirements)
        ? failure.missingRequirements
        : ['model_service_available', 'explicit_recovery_retry']
      error.attempts = Number(failure.attempts) || recovery.attempts
      error.causeCode = String(failure.causeCode || recovery.causeCode).trim().toUpperCase()
      throw attachPersistedRecoveryEvidence(error, [...persistedEvents, latestBoundary])
    }
    if (latestBoundary?.sequence !== last?.sequence) {
      last = latestBoundary || last
      persistedEvents = await replayPersistedTurnEvents(deps.replayEvents, resumeState.scope)
      recovery = modelInterruptionRecoveryState(
        persistedEvents,
        resolveModelInterruptionMaxAttempts(deps.env),
      )
    }
  }
  if (!recovery.exhausted) return { ...resumeState, last, persistedEvents }
  const error = new TurnEngineError(
    'TURN_MODEL_RECOVERY_EXHAUSTED',
    `model recovery stopped after ${recovery.attempts} interruptions without durable progress`,
    409,
  )
  error.retryable = false
  error.manualRetryable = true
  error.incompleteReason = 'recovery_attempts_exhausted'
  error.missingRequirements = ['model_service_available', 'explicit_recovery_retry']
  error.attempts = recovery.attempts
  error.causeCode = recovery.causeCode
  attachPersistedRecoveryEvidence(error, persistedEvents)
  const failure = {
    code: error.code,
    status: error.status,
    retryable: false,
    manualRetryable: true,
    incompleteReason: error.incompleteReason,
    missingRequirements: error.missingRequirements,
    attempts: error.attempts,
    causeCode: error.causeCode,
  }
  const emitter = createEmitter({ ...resumeState.scope, sequence: last.sequence + 1 })
  let blockedEvent
  let wroteBlockedEvent = false
  try {
    blockedEvent = await emitter('turn.blocked', {
      code: error.code,
      error: failure,
      incompleteReason: error.incompleteReason,
      missingRequirements: error.missingRequirements,
      ...persistedRecoveryEvidence(persistedEvents),
      retryable: false,
      manualRetryable: true,
      recoveryStatus: 'dead_letter',
      attempts: error.attempts,
      causeCode: error.causeCode,
    })
    wroteBlockedEvent = true
  } catch (writeError) {
    const concurrentBoundary = await deps.lastEvent(resumeState.scope)
    if (!isModelRecoveryExhaustedBlock(concurrentBoundary)) throw writeError
    blockedEvent = concurrentBoundary
    const persistedFailure = concurrentBoundary.payload?.error || concurrentBoundary.payload || {}
    error.incompleteReason = persistedFailure.incompleteReason || error.incompleteReason
    error.missingRequirements = Array.isArray(persistedFailure.missingRequirements)
      ? persistedFailure.missingRequirements
      : error.missingRequirements
    error.attempts = Number(persistedFailure.attempts) || error.attempts
    error.causeCode = String(persistedFailure.causeCode || error.causeCode).trim().toUpperCase()
    attachPersistedRecoveryEvidence(error, [...persistedEvents, concurrentBoundary])
  } finally {
    await emitter.close()
  }
  if (wroteBlockedEvent) {
    const candidateVersion = recoveryCandidateVersion(blockedEvent)
    const latestBoundary = await deps.lastEvent(resumeState.scope)
    if (latestBoundary && recoveryCandidateVersion(latestBoundary) === candidateVersion) {
      try {
        await deps.writeRecoveryFailure({
          ...resumeState.scope,
          candidateVersion,
          retryable: false,
          errorCode: error.code,
          errorMessage: error.message,
          now: blockedEvent.createdAt,
        })
      } catch (recoveryStateError) {
        error.cause = recoveryStateError
      }
    }
  }
  throw error
}

function failedRetryState(persistedEvents) {
  const latestFailedRetry = persistedEvents
    .filter((event) => event.type === 'turn.attempt' && event.payload?.reason === 'failed_retry')
    .at(-1)
  const pending = Boolean(latestFailedRetry) && !persistedEvents.some((event) => (
    event.sequence > latestFailedRetry.sequence && isTerminalResumeEvent(event)
  ))
  return { latestFailedRetry, pending }
}

function ownsRetryCheckpoint(checkpoint, scope) {
  return checkpoint?.userId === scope.userId && checkpoint.sessionId === scope.sessionId
    && checkpoint.turnId === scope.turnId && Number.isSafeInteger(checkpoint.eventSequence)
    && isPlainObject(checkpoint.state) && checkpoint.state.checkpointVersion === 1
}

function replayTailSequence(events) {
  return Number.isSafeInteger(events.at(-1)?.sequence) ? events.at(-1).sequence : -1
}

async function refreshRetryCheckpointSnapshot(runtime, input, resumeState) {
  const { deps, getTurn } = runtime
  const { scope } = resumeState
  const persistedEvents = await replayPersistedTurnEvents(deps.replayEvents, scope)
  const retry = failedRetryState(persistedEvents)
  const checkpoint = retry.pending ? await deps.runtimeCore.checkpoint.load(scope) : null
  let last = resumeState.last
  for (const boundary of [persistedEvents.at(-1), await deps.lastEvent(scope)]) {
    if (Number.isSafeInteger(boundary?.sequence) && boundary.sequence > (last?.sequence ?? -1)) last = boundary
  }
  if (isTerminalResumeEvent(last)) {
    return { terminal: true, result: { turn: await getTurn(scope), scheduled: false, locallyActive: false, terminal: true } }
  }
  const recovery = await deps.readRecoveryState(scope)
  const currentRecovery = recoveryStateMatchesBoundary(recovery, last) ? recovery : null
  if ((last?.type === 'turn.blocked' || currentRecovery?.status === 'dead_letter') && input.retryRecovery !== true) {
    deadLetterResumeError(last, currentRecovery, persistedEvents)
  }
  return { ...resumeState, last, persistedEvents, retry, checkpoint }
}

function isRetryControlBoundary(event) {
  return isTerminalResumeEvent(event) || [
    'turn.paused', 'turn.resumed', 'turn.interrupted', 'turn.blocked', 'approval.required',
  ].includes(event?.type)
}

async function activeRetrySnapshotGap(runtime, input, resumeState) {
  const { active, deps, getTurn } = runtime
  const { scope, key, last, persistedEvents } = resumeState
  const entry = active.get(key)
  const lease = entry?.executionLease
  // Do not swallow user resolutions or masks of a pause/cancellation. The
  // only safe shortcut is observation of a still-owned, already running turn.
  if (lease?.ownerId && entry.controller?.signal?.aborted === false
    && input.resolution == null && input.retryRecovery !== true && !input.allowUserPauseResume
    && !isRetryControlBoundary(last) && !pauseState(persistedEvents).pending) {
    const proof = await deps.runtimeCore?.lease?.proof?.(scope)
    if (proof?.ownerId === lease.ownerId && Number.isSafeInteger(proof?.fencingToken)
      && proof.fencingToken > 0 && proof.fencingToken === lease.fencingToken) {
      const turn = await getTurn(scope)
      if (active.get(key) === entry && !entry.controller.signal.aborted
        && turn?.sessionId === scope.sessionId && turn.turnId === scope.turnId) {
        if (isTerminalResumeEvent(turn.lastEvent)) return { turn, scheduled: false, locallyActive: false, terminal: true }
        if (turn.status === 'running' && !isRetryControlBoundary(turn.lastEvent)
          && turn.recovery?.status !== 'dead_letter') {
          return { turn, scheduled: false, locallyActive: true, terminal: false }
        }
      }
    }
  }
  const error = new TurnEngineError('TURN_EVENT_SEQUENCE_GAP', 'The durable retry advanced during recovery. Reconnect to read its new checkpoint before continuing.', 409)
  error.retryable = true
  throw attachPersistedRecoveryEvidence(error, persistedEvents)
}

async function readFailedRetryResumeSnapshot(runtime, input, resumeState) {
  const { deps } = runtime
  const { scope } = resumeState
  const initialRetry = failedRetryState(resumeState.persistedEvents)
  if (!initialRetry.pending) return { ...resumeState, retry: initialRetry, checkpoint: null }
  const initialCheckpoint = await deps.runtimeCore.checkpoint.load(scope)
  if (!ownsRetryCheckpoint(initialCheckpoint, scope)
    || initialCheckpoint.eventSequence <= replayTailSequence(resumeState.persistedEvents)) {
    return { ...resumeState, retry: initialRetry, checkpoint: initialCheckpoint }
  }

  // The checkpoint row and its event move atomically, but were read in
  // different snapshots. Refresh once instead of treating that normal race
  // as a permanently invalid retry or scheduling with a stale sequence.
  const refresh = await refreshRetryCheckpointSnapshot(runtime, input, resumeState)
  if (refresh.terminal) return refresh
  const { retry, checkpoint, persistedEvents } = refresh
  const activeRetryStillBound = retry.pending && retry.latestFailedRetry.id === initialRetry.latestFailedRetry.id
    && retry.latestFailedRetry.sequence === initialRetry.latestFailedRetry.sequence
    && isValidFailedRetryAttemptRecord(persistedEvents, retry.latestFailedRetry)
  if (!activeRetryStillBound) throw invalidFailedRetryAttempt(persistedEvents)
  // The same bounds apply to interruptions that arrived during the refresh.
  const checked = await blockExhaustedModelRecovery(runtime, input, refresh)
  if (checked.terminal) return checked
  if (ownsRetryCheckpoint(checkpoint, scope) && (checked.persistedEvents !== persistedEvents
    || Math.max(checkpoint.eventSequence, checked.last.sequence) > replayTailSequence(persistedEvents))) {
    return { result: await activeRetrySnapshotGap(runtime, input, checked) }
  }
  return { ...checked, retry, checkpoint }
}

function invalidFailedRetryAttempt(persistedEvents) {
  const error = new TurnEngineError(
    'TURN_FAILED_RETRY_ATTEMPT_INVALID',
    'the persisted failed Turn retry is not bound to its failure and checkpoint',
    409,
  )
  error.retryable = false
  return attachPersistedRecoveryEvidence(error, persistedEvents)
}

async function scheduleTurnResume(runtime, input, resumeState) {
  const { deps, active, createEmitter, schedule, getTurn, assertCurrentDirectoryGrant } = runtime
  const { userId, resolution } = input
  const snapshot = await readFailedRetryResumeSnapshot(runtime, input, resumeState)
  if (snapshot.result) return snapshot.result
  const { scope, key, started, modelBinding, persistedEvents, retry, checkpoint } = snapshot
  let last = snapshot.last
  const failedRetryActive = retry.pending
    && isValidActiveFailedRetryAttempt(persistedEvents, retry.latestFailedRetry, checkpoint, scope)
  if (retry.pending && !failedRetryActive) throw invalidFailedRetryAttempt(persistedEvents)
  const manualFailedRetryActive = failedRetryActive && retry.latestFailedRetry.payload?.manualRetry === true
  const pause = pauseState(persistedEvents)
  const rawResolution = resolution == null
    ? (pause.pending && isUserPausedEvent(pause.paused) && input.allowUserPauseResume === true
        ? { type: 'user_paused_resume', paused_sequence: pause.paused.sequence }
        : null)
    : (pause.pending && isUserPausedEvent(pause.paused)
        && resolution?.type === 'user_paused_resume'
        && resolution.paused_sequence == null && resolution.pausedSequence == null
        ? { ...resolution, paused_sequence: pause.paused.sequence }
        : resolution)
  const normalizedResolution = rawResolution == null ? null : normalizeTurnResolution(rawResolution)
  let resumeContext = pause.resumed
    ? { resolution: pause.resumed.payload.resolution, pausedSequence: pause.resumed.payload.pausedSequence }
    : null
  const running = active.get(key)
  let directoryGrantVerified = false
  let recoveredDirectory
  if (pause.pending) {
    if (!normalizedResolution) {
      return {
        turn: { ...await getTurn(scope), status: 'paused' },
        scheduled: false, locallyActive: false, terminal: false, paused: true,
      }
    }
    validateResolutionForPause(normalizedResolution, pause.paused)
    if (started.payload.toolsConfig?.editExistingPaths) recoveredDirectory = await recoverTurnDirectory(deps, userId, started.payload)
    if (normalizedResolution.type === 'directory_authorization') {
      assertCurrentDirectoryGrant(userId, normalizedResolution)
      directoryGrantVerified = true
    }
    const emitter = createEmitter({ ...scope, sequence: last.sequence + 1 })
    let resumedEvent
    try {
      resumedEvent = await emitter('turn.resumed', {
        resolution: normalizedResolution,
        pausedSequence: pause.paused.sequence,
      })
    } finally { await emitter.close() }
    const steeredPauseResponse = normalizedResolution.type === 'user_paused_resume'
      ? String(normalizedResolution.response || '').trim() : ''
    if (steeredPauseResponse) {
      const now = deps.now()
      const createdAt = Math.max(0, Math.min((Number(pause.paused.createdAt) || now) - 1, now))
      await deps.writeMessage?.({ id: `${scope.turnId}:resume:${pause.paused.sequence}:user`, userId, sessionId: scope.sessionId, role: 'user',
        content: steeredPauseResponse, createdAt, updatedAt: now,
        modelContext: { version: 1, turnId: scope.turnId, modelContent: steeredPauseResponse, liveSteering: true, steeringClientRequestId: `resume:${pause.paused.sequence}` } })
      await deps.runtimeCore?.approval?.release?.(scope)
    }
    resumeContext = { resolution: normalizedResolution, pausedSequence: pause.paused.sequence }
    last = resumedEvent
    if (running?.promise) await running.promise
    last = await deps.lastEvent(scope) || last
    if (isTerminalResumeEvent(last)) {
      return { turn: await getTurn(scope), scheduled: false, locallyActive: false, terminal: true }
    }
  } else if (running) {
    return { turn: await getTurn(scope), scheduled: false, locallyActive: true, terminal: false }
  }
  if (!directoryGrantVerified && resumeContext?.resolution?.type === 'directory_authorization') {
    assertCurrentDirectoryGrant(userId, resumeContext.resolution)
  }
  if (!recoveredDirectory) recoveredDirectory = await recoverTurnDirectory(deps, userId, started.payload)
  const emitter = createEmitter({ ...scope, sequence: last.sequence + 1 })
  const scheduled = await schedule({
    ...scope,
    turnStartedAt: started.createdAt,
    content: String(started.payload.content || ''),
    displayContent: String(started.payload.displayContent || started.payload.content || ''),
    ...(started.payload.locale ? { locale: started.payload.locale } : {}),
    modelName: modelBinding.modelName,
    modelProviderId: modelBinding.modelProviderId,
    modelConfigRevision: modelBinding.modelConfigRevision,
    modelRuntimeEnv: modelBinding.env,
    modelMode: normalizeModelMode(started.payload.modelMode),
    agentId: normalizeOptionalId(started.payload.agentId),
    skillIds: normalizeIds(started.payload.skillIds),
    skillDefinitions: deps.prepareInlineSkills({
      skillIds: normalizeIds(started.payload.skillIds),
      skillDefinitions: started.payload.skillDefinitions,
    }),
    toolsConfig: normalizeServerToolsConfig(started.payload.toolsConfig),
    editExistingBinding: recoveredDirectory?.editExistingBinding,
    intentMode: normalizeTurnIntentMode(started.payload.intentMode),
    approvalMode: normalizeTurnApprovalModeOverride(started.payload.approvalMode),
    projectDirectory: recoveredDirectory?.projectDirectory || null,
    defaultOutputDirectory: recoveredDirectory?.defaultOutputDirectory
      || recoveredDirectory?.projectDirectory || null,
    failedRetryActive,
    manualFailedRetryActive,
    privateDraftRestart: manualFailedRetryActive && checkpoint.eventSequence === retry.latestFailedRetry.payload.checkpointSequence
      && hasOnlyPrivateDraftWork(checkpoint.state, persistedEvents, scope),
    failedRetryStartCheckpoint: failedRetryActive ? retry.latestFailedRetry.payload.checkpointSequence : null,
    resumeContext,
    emitter,
  })
  if (!scheduled) await emitter.close()
  return {
    turn: await getTurn(scope),
    scheduled,
    locallyActive: scheduled || active.has(key),
    terminal: false,
  }
}

async function resumeTurn(runtime, input) {
  const loaded = await loadTurnResumeState(runtime, input)
  if (loaded.terminal) return loaded.result
  const recovered = await blockExhaustedModelRecovery(runtime, input, loaded)
  if (recovered.terminal) return recovered.result
  return scheduleTurnResume(runtime, input, recovered)
}

export function createTurnResumeRuntime({
  deps,
  claimLegacySession,
  getTurn,
  resolveModelBinding,
  active,
  createEmitter,
  schedule,
}) {
  const runtime = {
    deps,
    claimLegacySession,
    getTurn,
    resolveModelBinding,
    active,
    createEmitter,
    schedule,
    assertCurrentDirectoryGrant: createTurnResumeDirectoryGrantGuard({
      readFileAccessStatus: (input) => deps.readFileAccessStatus(input),
      hasSufficientDirectoryGrant,
    }),
  }
  return {
    resumeTurn: (input = {}) => resumeTurn(runtime, {
      resolution: null,
      authMode: null,
      retryRecovery: false,
      ...input,
      requestedApprovalMode: input.approvalMode ?? null,
    }),
  }
}
