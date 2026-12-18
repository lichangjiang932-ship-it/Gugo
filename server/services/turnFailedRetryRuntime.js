import { TurnEngineError } from './turnResolutionRuntime.js'
import { recoverTurnDirectory } from './turnExistingEditBinding.js'
import {
  failedRetryRejectionEvidenceMessage,
  failedRetryRejectionFromMessage,
  isPermanentFailedRetryRejectionCode,
  permanentFailedRetryError,
} from './turnFailedRetryRejection.js'
import {
  failedRetryAttemptPayload,
  isValidActiveFailedRetryAttempt,
  isValidFailedRetryAttemptRecord,
  replayPersistedTurnEvents,
} from './turnRecoveryProjection.js'
import {
  canRetryReasoningRunawayCheckpoint,
  isDraftBudgetFailure,
  validDraftBudgetCheckpoint,
  failureSupportsFailedRetry,
  isReasoningRunawayFailure,
  MAX_FAILED_TURN_RETRIES,
} from './turnFailedRetryPolicy.js'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function permanentFailedRetryRejection(error) {
  const visited = new Set()
  let current = error
  while (current && (typeof current === 'object' || typeof current === 'function')) {
    if (visited.has(current)) return null
    visited.add(current)
    if (isPermanentFailedRetryRejectionCode(current.code)) return current
    current = current.cause
  }
  return null
}

function retryingTurnEvidenceMessage({
  existing,
  userId,
  sessionId,
  turnId,
  event,
}) {
  const modelContext = isRecord(existing?.modelContext) ? { ...existing.modelContext } : {}
  for (const key of ['error', 'recovery', 'turnCompletedAt', 'latency', 'paused', 'clarification']) {
    delete modelContext[key]
  }
  return {
    id: `${turnId}:assistant`,
    userId,
    sessionId,
    role: 'assistant',
    content: String(event.payload?.assistantText || ''),
    modelContext: {
      ...modelContext,
      turnId,
      turnEvidence: true,
      evidenceState: 'retrying',
      serverLastSequence: event.sequence,
    },
    createdAt: Number.isFinite(Number(existing?.createdAt)) ? Number(existing.createdAt) : event.createdAt,
    updatedAt: event.createdAt,
  }
}

/**
 * Failed-turn retry orchestration, extracted from the TurnEngine
 * compatibility shell (KERNEL_BOUNDARY transition debt).
 *
 * The host supplies its persistence ports and private callbacks explicitly;
 * this module owns every retry decision so the engine shrinks toward an
 * adapter/context execution shell without duplicating the terminal-fence
 * semantics.
 */
function createFailedRetryRejector({
  deps,
  existingMessage,
  userId,
  sessionId,
  turnId,
  last,
  persistedEvidenceSources,
  findExistingAssistantMessage,
  recoverTurn,
  scope,
  authMode,
}) {
  return async (sourceError) => {
    const rejectionError = permanentFailedRetryError(
      sourceError,
      last?.payload,
      last?.payload?.error,
      ...persistedEvidenceSources(),
    )
    const message = failedRetryRejectionEvidenceMessage({
      existing: existingMessage,
      userId,
      sessionId,
      turnId,
      failureEvent: last,
      error: rejectionError,
      writtenAt: deps.now(),
    })
    if (typeof deps.commitTurnFailedRetryRejection === 'function') {
      try {
        await deps.commitTurnFailedRetryRejection({ userId, failureEvent: last, message })
      } catch (error) {
        if (error?.code !== 'TURN_FAILED_RETRY_REJECTION_CONFLICT') throw error
        const currentMessage = await findExistingAssistantMessage(scope)
        const concurrentRejection = failedRetryRejectionFromMessage(currentMessage, last)
        if (concurrentRejection) throw permanentFailedRetryError(concurrentRejection)
        const currentLast = await deps.lastEvent(scope)
        if (currentLast?.id !== last.id
          || currentLast?.sequence !== last.sequence
          || currentLast?.type !== 'turn.failed') {
          return (await recoverTurn({ ...scope, authMode })).turn
        }
        throw permanentFailedRetryError(
          error,
          last?.payload,
          last?.payload?.error,
          currentMessage?.modelContext,
          currentMessage?.modelContext?.error,
          { partialText: currentMessage?.content },
          ...persistedEvidenceSources(),
        )
      }
    } else {
      const latest = await deps.lastEvent(scope)
      if (latest?.id !== last.id
        || latest?.sequence !== last.sequence
        || latest?.type !== 'turn.failed') {
        return (await recoverTurn({ ...scope, authMode })).turn
      }
      await deps.writeMessage(message)
    }
    throw permanentFailedRetryError(message.modelContext.error)
  }
}

async function commitFailedRetryAttempt({
  deps,
  createEmitter,
  userId,
  sessionId,
  turnId,
  last,
  attemptPayload,
  existingMessage,
}) {
  const emitter = createEmitter({ userId, sessionId, turnId, sequence: last.sequence + 1 })
  let commitError = null
  try {
    await emitter('turn.attempt', attemptPayload, {
      commitEvent: ({ event }) => deps.commitTurnFailedRetry({
        userId,
        event,
        message: retryingTurnEvidenceMessage({
          existing: existingMessage, userId, sessionId, turnId, event,
        }),
      }),
    })
  } catch (error) {
    commitError = error
  } finally {
    await emitter.close()
  }
  return commitError
}

async function resolveExistingFailedRetryState({
  deps,
  scope,
  last,
  persistedEvents,
  loadExistingMessage,
  persistedEvidenceSources,
  recoverTurn,
  authMode,
}) {
  if (last?.type === 'turn.attempt' && last.payload?.reason === 'failed_retry') {
    const checkpoint = await deps.runtimeCore.checkpoint.load(scope)
    if (!isValidActiveFailedRetryAttempt(persistedEvents, last, checkpoint, scope)) {
      await loadExistingMessage()
      throw permanentFailedRetryError({
        code: 'TURN_FAILED_RETRY_ATTEMPT_INVALID',
        status: 409,
      }, ...persistedEvidenceSources())
    }
    return { handled: true, turn: (await recoverTurn({ ...scope, authMode })).turn }
  }
  if (last?.type === 'turn.failed') return { handled: false, turn: null }
  const latestFailedRetry = persistedEvents
    .filter((event) => event.type === 'turn.attempt' && event.payload?.reason === 'failed_retry')
    .at(-1)
  const laterFailure = latestFailedRetry && persistedEvents.some((event) => (
    event.type === 'turn.failed' && event.sequence > latestFailedRetry.sequence
  ))
  const explicitControl = ['turn.blocked', 'turn.interrupted', 'turn.paused'].includes(last?.type)
  if (latestFailedRetry && !laterFailure && !explicitControl) {
    return { handled: true, turn: (await recoverTurn({ ...scope, authMode })).turn }
  }
  await loadExistingMessage()
  throw permanentFailedRetryError({
    code: 'TURN_FAILED_RETRY_CONFLICT',
    status: 409,
  }, last?.payload, last?.payload?.error, ...persistedEvidenceSources())
}

async function prepareFailedRetryAttempt({ deps, scope, last, persistedEvents, rejectFailedRetry }) {
  const failedRetryCount = persistedEvents.filter((event) => (
    isValidFailedRetryAttemptRecord(persistedEvents, event)
  )).length
  if (failedRetryCount >= MAX_FAILED_TURN_RETRIES) {
    return { rejected: await rejectFailedRetry({
      code: 'TURN_FAILED_RETRY_LIMIT_REACHED', status: 409,
    }) }
  }
  const reasoningRunaway = isReasoningRunawayFailure(last.payload)
  if (!failureSupportsFailedRetry(last.payload) && !reasoningRunaway) {
    return { rejected: await rejectFailedRetry({
      code: 'TURN_FAILED_RETRY_NOT_ALLOWED',
      status: 409,
      retryable: false,
      manualRetryable: false,
    }) }
  }
  if (typeof deps.commitTurnFailedRetry !== 'function') {
    return { rejected: await rejectFailedRetry(new TurnEngineError(
      'TURN_FAILED_RETRY_UNSUPPORTED',
      'the configured Turn persistence adapter does not support atomic failed retries',
      501,
    )) }
  }
  const checkpoint = await deps.runtimeCore.checkpoint.load(scope)
  if (isDraftBudgetFailure(last.payload) && !validDraftBudgetCheckpoint(checkpoint, last.sequence, scope)) {
    return { rejected: await rejectFailedRetry({ code: 'TURN_FAILED_RETRY_NOT_ALLOWED', status: 409 }) }
  }
  if (reasoningRunaway && !canRetryReasoningRunawayCheckpoint(checkpoint, last.sequence)) {
    return { rejected: await rejectFailedRetry({ code: 'TURN_FAILED_RETRY_NOT_ALLOWED', status: 409 }) }
  }
  if (!checkpoint?.state || !Number.isInteger(checkpoint.eventSequence)) {
    return { rejected: await rejectFailedRetry(new TurnEngineError(
      'TURN_FAILED_RETRY_CHECKPOINT_REQUIRED',
      'a durable Turn checkpoint is required before retrying a failed Turn',
      409,
    )) }
  }
  const attemptPayload = failedRetryAttemptPayload(persistedEvents, last, checkpoint)
  if (!attemptPayload) {
    return { rejected: await rejectFailedRetry(new TurnEngineError(
      'TURN_FAILED_RETRY_EVENT_INVALID',
      'failed Turn retry metadata could not be reconstructed',
      409,
    )) }
  }
  return { rejected: null, attemptPayload }
}

export function createTurnFailedRetryRuntime({
  deps,
  claimLegacySession,
  recoverTurn,
  createEmitter,
}) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('Turn failed-retry runtime requires the engine deps object')
  }
  if (typeof recoverTurn !== 'function' || typeof createEmitter !== 'function') {
    throw new TypeError('Turn failed-retry runtime requires recoverTurn and createEmitter callbacks')
  }

  async function findExistingAssistantMessage(scope) {
    return ((await deps.readMessages({
      userId: scope.userId,
      sessionId: scope.sessionId,
      limit: 500,
      recent: true,
    })).find((message) => message?.id === `${scope.turnId}:assistant`)) || null
  }

  async function retryFailedTurn({
    userId,
    sessionId,
    turnId,
    retryRecovery = false,
    resolution = null,
    authMode = null,
  } = {}) {
    if (retryRecovery === true || resolution !== null) {
      throw new TurnEngineError(
        'TURN_FAILED_RETRY_REQUEST_INVALID',
        'retryFailed cannot be combined with recovery or resolution controls',
        400,
      )
    }
    if (!await deps.readSession({ userId, sessionId }) && authMode === 'local'
      && typeof claimLegacySession === 'function') {
      await claimLegacySession({ userId, sessionId, authMode })
    }
    const scope = { userId, sessionId, turnId }
    const started = await deps.lastEvent({ ...scope, type: 'turn.started' })
    if (!started) throw new TurnEngineError('TURN_NOT_FOUND', 'turn not found', 404)
    const last = await deps.lastEvent(scope)
    const recoveryStateBeforeRetry = await deps.readRecoveryState(scope)
    const persistedEvents = await replayPersistedTurnEvents(deps.replayEvents, scope)
    const latestPersistedFailure = persistedEvents
      .filter((event) => event.type === 'turn.failed')
      .at(-1) || null
    let existingMessage = null
    let existingMessageLoaded = false
    const loadExistingMessage = async () => {
      if (!existingMessageLoaded) {
        existingMessage = await findExistingAssistantMessage(scope)
        existingMessageLoaded = true
      }
      return existingMessage
    }
    const persistedEvidenceSources = () => [
      latestPersistedFailure?.payload,
      latestPersistedFailure?.payload?.error,
      existingMessage?.modelContext,
      existingMessage?.modelContext?.error,
      { partialText: existingMessage?.content },
    ]
    const existingState = await resolveExistingFailedRetryState({
      deps,
      scope,
      last,
      persistedEvents,
      loadExistingMessage,
      persistedEvidenceSources,
      recoverTurn,
      authMode,
    })
    if (existingState.handled) return existingState.turn
    await loadExistingMessage()
    const persistedRejection = failedRetryRejectionFromMessage(existingMessage, last)
    if (persistedRejection) throw permanentFailedRetryError(persistedRejection)

    const rejectFailedRetry = createFailedRetryRejector({
      deps,
      existingMessage,
      userId,
      sessionId,
      turnId,
      last,
      persistedEvidenceSources,
      findExistingAssistantMessage,
      recoverTurn,
      scope,
      authMode,
    })
    const prepared = await prepareFailedRetryAttempt({
      deps,
      scope,
      last,
      persistedEvents,
      rejectFailedRetry,
    })
    if (prepared.rejected) return prepared.rejected
    const { attemptPayload } = prepared
    if (started.payload.toolsConfig?.editExistingPaths) {
      // Validate before the retry event, checkpoint and assistant evidence
      // are rewritten. Recovery and the adapter still recheck before use.
      await recoverTurnDirectory(deps, userId, started.payload)
    }
    const commitError = await commitFailedRetryAttempt({
      deps,
      createEmitter,
      userId,
      sessionId,
      turnId,
      last,
      attemptPayload,
      existingMessage,
    })
    if (commitError) {
      const permanentRejection = permanentFailedRetryRejection(commitError)
      if (permanentRejection) {
        return rejectFailedRetry(permanentRejection)
      }
      throw commitError
    }
    if (recoveryStateBeforeRetry?.candidateVersion) {
      await deps.clearRecoveryState(scope, {
        candidateVersion: recoveryStateBeforeRetry.candidateVersion,
      })
    }
    const outcome = await recoverTurn({ ...scope, authMode })
    return outcome.turn
  }

  return { retryFailedTurn }
}
