import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { FINAL_ANSWER_EVIDENCE_CONTRADICTION } from '../../shared/finalAnswerAuditCodes.js'
import { isSuccessfulTurnCompletedEvent } from '../../shared/turnEventProjection.js'
import { failureAllowsFailedRetry, isDraftBudgetFailure, isReasoningRunawayFailure } from './turnFailedRetryPolicy.js'
import { TurnEngineError } from './turnResolutionRuntime.js'
import {
  normalizeArtifactIds,
  normalizeTaskVerificationDetails,
  publicIncompleteText,
} from './turnTerminalProjection.js'

const TERMINAL_TYPES = new Set(['turn.completed', 'turn.cancelled', 'turn.failed'])
const STREAM_DELTA_TYPES = new Set(['assistant.delta', 'reasoning.delta'])

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isTerminalRecoveryEvent(event) {
  if (!TERMINAL_TYPES.has(event?.type)) return false
  return event.type !== 'turn.completed' || isSuccessfulTurnCompletedEvent(event)
}

export function projectRecoveryDeadLetterError({ recovery, event } = {}) {
  const payload = isRecord(event?.payload) ? event.payload : {}
  const nestedFailure = isRecord(payload.error) ? payload.error : {}
  const failureField = (key) => (Object.hasOwn(nestedFailure, key) ? nestedFailure[key] : payload[key])
  const evidenceField = (key) => (Object.hasOwn(payload, key) ? payload[key] : nestedFailure[key])
  const hasEvidenceField = (key) => Object.hasOwn(payload, key) || Object.hasOwn(nestedFailure, key)
  const verifiedLocalFiles = mergeLocalFileReceipts(evidenceField('verifiedLocalFiles'))
  const retainedLocalFiles = excludeVerifiedLocalFiles(
    mergeLocalFileReceipts(evidenceField('retainedLocalFiles')),
    verifiedLocalFiles,
  )
  const incompleteReason = String(failureField('incompleteReason') || 'recovery_blocked').trim()
  const missingRequirements = [...new Set((Array.isArray(failureField('missingRequirements'))
    ? failureField('missingRequirements')
    : ['execution_environment_repair', 'explicit_recovery_retry'])
    .map((value) => String(value || '').trim())
    .filter(Boolean))].slice(0, 16)
  const taskVerification = normalizeTaskVerificationDetails(failureField('taskVerification'))
  const iterations = Number(evidenceField('iterations'))
  const error = new TurnEngineError(
    'TURN_RECOVERY_DEAD_LETTER',
    recovery?.errorMessage || payload.message || nestedFailure.message
      || 'automatic turn recovery stopped; repair the execution environment and retry explicitly',
    409,
  )
  error.retryable = false
  error.manualRetryable = true
  error.incompleteReason = incompleteReason
  error.missingRequirements = missingRequirements
  if (taskVerification) error.taskVerification = taskVerification
  if (hasEvidenceField('partialText')) {
    error.partialText = publicIncompleteText(evidenceField('partialText'), '')
  }
  if (hasEvidenceField('artifactIds')) {
    error.artifactIds = normalizeArtifactIds(evidenceField('artifactIds'))
  }
  if (hasEvidenceField('deliveryArtifactIds')) {
    error.deliveryArtifactIds = normalizeArtifactIds(evidenceField('deliveryArtifactIds'))
  }
  if (hasEvidenceField('verifiedLocalFiles')) error.verifiedLocalFiles = verifiedLocalFiles
  if (hasEvidenceField('retainedLocalFiles')) error.retainedLocalFiles = retainedLocalFiles
  if (Number.isInteger(iterations) && iterations >= 0) error.iterations = iterations
  error.recovery = recovery || {
    status: 'dead_letter',
    retryable: false,
    manualRetryable: true,
    errorCode: payload.code || 'TURN_RECOVERY_BLOCKED',
    errorMessage: payload.message || 'turn recovery is blocked',
  }
  return error
}

export function normalizeResolutionPath(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const normalized = path.resolve(raw).replace(/[\\/]+$/, '').replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export async function replayPersistedTurnEvents(replayEvents, scope) {
  if (typeof replayEvents !== 'function') return []
  const events = []
  let after = -1
  while (true) {
    const page = await replayEvents({ ...scope, after, limit: 2000 })
    if (!Array.isArray(page) || page.length === 0) break
    const fresh = page
      .filter((event) => Number.isInteger(event?.sequence) && event.sequence > after)
      .sort((left, right) => left.sequence - right.sequence)
    if (fresh.length === 0) break
    events.push(...fresh)
    const nextAfter = fresh.at(-1).sequence
    if (nextAfter <= after) break
    after = nextAfter
    if (page.length < 2000) break
  }
  return events
}

function confirmedStreamPrefix(events, checkpointSequence) {
  let assistantText = ''
  let reasoningText = ''
  for (const event of events) {
    if (event.sequence > checkpointSequence) break
    if (event.type === 'turn.attempt' && event.payload?.resetStreaming) {
      assistantText = String(event.payload.assistantText || '')
      reasoningText = String(event.payload.reasoningText || '')
    } else if (event.type === 'assistant.delta') {
      assistantText += String(event.payload?.text || '')
    } else if (event.type === 'reasoning.delta') {
      reasoningText += String(event.payload?.text || '')
    }
  }
  return { assistantText, reasoningText }
}

export function failedRetryAttemptPayload(events, failureEvent, checkpoint) {
  const ordered = (Array.isArray(events) ? events : [])
    .filter((event) => Number.isInteger(event?.sequence))
    .sort((left, right) => left.sequence - right.sequence)
  const failureSequence = Number(failureEvent?.sequence)
  if (failureEvent?.type !== 'turn.failed' || !Number.isInteger(failureSequence)) return null
  const previousAttempt = ordered
    .filter((event) => event.type === 'turn.attempt' && event.sequence < failureSequence)
    .at(-1)
  const previousAttemptNumber = Number(previousAttempt?.payload?.attempt)
  const previousStream = ordered
    .filter((event) => STREAM_DELTA_TYPES.has(event.type) && event.sequence < failureSequence)
    .at(-1)
  // A rejected answer invalidates the public draft, including older failures
  // that copied it into partialText before the terminal filter was added.
  const rejected = [failureEvent.payload, failureEvent.payload?.error].some(payload =>
    payload?.code === FINAL_ANSWER_EVIDENCE_CONTRADICTION
    || payload?.incompleteReason === 'final_answer_evidence_contradiction')
  const draftRetry = isDraftBudgetFailure(failureEvent.payload)
  const streamed = rejected || draftRetry ? null : confirmedStreamPrefix(ordered, failureSequence)
  return {
    attempt: Number.isInteger(previousAttemptNumber) && previousAttemptNumber > 0
      ? previousAttemptNumber + 1
      : 2,
    reason: 'failed_retry',
    ...(draftRetry || failureEvent.payload?.error?.manualRetryable === true || isReasoningRunawayFailure(failureEvent.payload)
      ? { manualRetry: true } : {}),
    resetStreaming: true,
    checkpointSequence: Number.isInteger(checkpoint?.eventSequence)
      ? checkpoint.eventSequence
      : null,
    previousStreamSequence: previousStream?.sequence ?? failureSequence,
    assistantText: streamed ? String(failureEvent.payload?.partialText || streamed.assistantText) : '',
    reasoningText: streamed?.reasoningText || '',
  }
}

/** Prove an attempt was derived from its immediately preceding failed event. */
export function isValidFailedRetryAttemptRecord(events, attemptEvent) {
  if (attemptEvent?.type !== 'turn.attempt'
    || attemptEvent.payload?.reason !== 'failed_retry'
    || attemptEvent.payload?.resetStreaming !== true
    || !Number.isInteger(attemptEvent.payload?.checkpointSequence)) return false

  const ordered = (Array.isArray(events) ? events : [])
    .filter((event) => Number.isInteger(event?.sequence))
    .sort((left, right) => left.sequence - right.sequence)
  const persistedAttempt = ordered.find((event) => event.sequence === attemptEvent.sequence)
  if (!persistedAttempt
    || persistedAttempt.id !== attemptEvent.id
    || persistedAttempt.sessionId !== attemptEvent.sessionId
    || persistedAttempt.turnId !== attemptEvent.turnId
    || persistedAttempt.type !== attemptEvent.type
    || persistedAttempt.createdAt !== attemptEvent.createdAt
    || !isDeepStrictEqual(persistedAttempt.payload, attemptEvent.payload)) {
    return false
  }
  const failureEvent = ordered.find((event) => event.sequence === attemptEvent.sequence - 1)
  if (failureEvent?.type !== 'turn.failed'
    || !failureAllowsFailedRetry(failureEvent.payload, attemptEvent.payload)) return false

  const expected = failedRetryAttemptPayload(ordered, failureEvent, {
    eventSequence: attemptEvent.payload.checkpointSequence,
  })
  return !!expected && isDeepStrictEqual(attemptEvent.payload, expected)
}

/** Re-prove the retry's original boundary or its latest atomic checkpoint. */
export function isValidActiveFailedRetryAttempt(events, attemptEvent, checkpoint, scope = {}) {
  if (!isRecord(checkpoint?.state) || !Number.isSafeInteger(checkpoint.eventSequence)
    || !isValidFailedRetryAttemptRecord(events, attemptEvent)) return false
  const { sessionId, turnId, sequence } = attemptEvent
  const retryStartCheckpoint = attemptEvent.payload.checkpointSequence
  if (retryStartCheckpoint >= sequence
    || (scope.sessionId && scope.sessionId !== sessionId) || (scope.turnId && scope.turnId !== turnId)
    || (checkpoint.sessionId && checkpoint.sessionId !== sessionId) || (checkpoint.turnId && checkpoint.turnId !== turnId)
    || (scope.userId && checkpoint.userId && checkpoint.userId !== scope.userId)) return false

  const later = events.filter(event => Number.isSafeInteger(event?.sequence) && event.sequence > sequence)
  if (later.some(event => isTerminalRecoveryEvent(event)
    || (event.type === 'turn.attempt' && event.payload?.reason === 'failed_retry'))) return false
  const checkpointEvents = later.filter(event => event.type === 'turn.checkpoint')
  if (checkpoint.eventSequence === retryStartCheckpoint) return checkpointEvents.length === 0

  // New checkpoints belong to the active attempt only when the owner-scoped
  // store contains the exact row committed by its latest durable checkpoint
  // event. Advancing the number alone is not proof (old/foreign/missing rows).
  if (checkpoint.eventSequence <= sequence || !scope.userId || checkpoint.userId !== scope.userId
    || checkpoint.sessionId !== sessionId || checkpoint.turnId !== turnId
    || checkpoint.state.checkpointVersion !== 1) return false
  const durableEvent = checkpointEvents.find(event => event.sequence === checkpoint.eventSequence)
  if (!durableEvent || checkpointEvents.some(event => event !== durableEvent && event.sequence >= durableEvent.sequence)) return false
  return durableEvent.sessionId === sessionId && durableEvent.turnId === turnId
    && durableEvent.payload?.storage === 'turn_checkpoints' && durableEvent.payload?.checkpointVersion === 1
    && Number.isSafeInteger(durableEvent.createdAt) && checkpoint.updatedAt === durableEvent.createdAt
}

export async function recoveryAttemptAfterCheckpoint(replayEvents, scope, checkpoint) {
  const events = await replayPersistedTurnEvents(replayEvents, scope)
  const checkpointSequence = Number.isInteger(checkpoint?.sequence) ? checkpoint.sequence : -1
  const terminalAfterCheckpoint = events.some((event) => (
    isTerminalRecoveryEvent(event) && event.sequence > checkpointSequence
  ))
  if (terminalAfterCheckpoint) return null

  const previousStream = events
    .filter((event) => STREAM_DELTA_TYPES.has(event.type) && event.sequence > checkpointSequence)
    .at(-1)
  if (!previousStream) return null

  const previousAttempt = events.filter((event) => event.type === 'turn.attempt').at(-1)
  const previousAttemptNumber = Number(previousAttempt?.payload?.attempt)
  const prefix = confirmedStreamPrefix(events, checkpointSequence)
  return {
    attempt: Number.isInteger(previousAttemptNumber) && previousAttemptNumber > 0
      ? previousAttemptNumber + 1
      : 2,
    reason: checkpoint ? 'checkpoint_resume' : 'turn_resume',
    resetStreaming: true,
    checkpointSequence: checkpoint?.sequence ?? null,
    previousStreamSequence: previousStream.sequence,
    ...prefix,
  }
}

export async function latestVerifiedLocalFiles(replayEvents, scope) {
  return (await replayPersistedTurnEvents(replayEvents, scope))
    .map((event) => event?.payload?.verifiedLocalFiles)
    .filter(Array.isArray)
    .at(-1) || []
}

export async function latestRetainedLocalFiles(replayEvents, scope) {
  return (await replayPersistedTurnEvents(replayEvents, scope))
    .map((event) => event?.payload?.retainedLocalFiles)
    .filter(Array.isArray)
    .at(-1) || []
}

function normalizeMessageContent(value) {
  return String(value || '').trim().replace(/\s+/g, ' ')
}

export function checkpointMessagesForTurn(state, {
  content = '',
  fallback = [],
} = {}) {
  if (Array.isArray(state?.turnMessages)) return state.turnMessages
  const messages = Array.isArray(state?.messages) ? state.messages : []
  if (messages.length === 0) return Array.isArray(fallback) ? fallback : []

  const objective = String(content || '')
  // Exact match first — cheapest and unambiguous when the snapshot preserved
  // the original user text verbatim.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user' || String(message.content || '') !== objective) continue
    return messages.slice(index + 1)
  }
  // Normalized rematch: display transforms or whitespace drift between the
  // turn-start event and the checkpointed model context used to send recovery
  // to the empty fallback and silently drop the assistant partials.
  const normalizedObjective = normalizeMessageContent(objective)
  if (normalizedObjective) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.role !== 'user') continue
      if (normalizeMessageContent(message.content) !== normalizedObjective) continue
      return messages.slice(index + 1)
    }
  }

  if (!messages.some((message) => message?.role === 'user')) return messages
  return Array.isArray(fallback) ? fallback : []
}

export function mergeLocalFileReceipts(...groups) {
  const receipts = []
  const seen = new Set()
  for (const value of groups.flatMap((group) => (Array.isArray(group) ? group : []))) {
    if (!isRecord(value)) continue
    const fullPath = String(value.path || '').trim()
    const id = String(value.id || '').trim()
    const key = fullPath ? `path:${normalizeResolutionPath(fullPath)}` : (id ? `id:${id}` : '')
    if (!key || seen.has(key)) continue
    seen.add(key)
    receipts.push(value)
    if (receipts.length >= 64) break
  }
  return receipts
}

export function excludeVerifiedLocalFiles(retainedLocalFiles, verifiedLocalFiles) {
  const verifiedPaths = new Set((Array.isArray(verifiedLocalFiles) ? verifiedLocalFiles : [])
    .map((file) => normalizeResolutionPath(file?.path))
    .filter(Boolean))
  const verifiedIds = new Set((Array.isArray(verifiedLocalFiles) ? verifiedLocalFiles : [])
    .map((file) => String(file?.id || '').trim())
    .filter(Boolean))
  return (Array.isArray(retainedLocalFiles) ? retainedLocalFiles : []).filter((file) => {
    const fullPath = normalizeResolutionPath(file?.path)
    const id = String(file?.id || '').trim()
    return !(fullPath && verifiedPaths.has(fullPath)) && !(id && verifiedIds.has(id))
  })
}

export function storedCheckpointEvent(checkpoint) {
  if (!checkpoint?.state || !Number.isInteger(checkpoint.eventSequence)) return null
  // An explicit empty retry prefix takes precedence over the pre-retry
  // timeline. Otherwise turn initialization would restore the discarded text.
  const { state } = checkpoint
  const restored = state.retryAssistantText === '' && state.publicTimeline?.text
    ? { ...state, publicTimeline: { ...state.publicTimeline, text: '', toolAnchors: [] } }
    : state
  return {
    sessionId: checkpoint.sessionId,
    turnId: checkpoint.turnId,
    sequence: checkpoint.eventSequence,
    type: 'turn.checkpoint',
    payload: { state: restored },
    createdAt: checkpoint.updatedAt,
  }
}

export async function latestLegacyCheckpoint(replayEvents, scope) {
  return (await replayPersistedTurnEvents(replayEvents, scope))
    .filter((event) => event.type === 'turn.checkpoint' && isRecord(event.payload?.state))
    .at(-1) || null
}
