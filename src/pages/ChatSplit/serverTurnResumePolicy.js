import { isSideEffectOutcomeUnknownRecoveryKind } from '../../lib/turnClient/turnEventDispatch.js'
import { getVisibleTurnClarification } from '../../lib/chatFlowGuards.js'
import { mergeAssistantText, missingAssistantTextSuffix } from '../../lib/assistantTextContinuity.js'
import { hasTurnRun } from './turnRunRegistry.js'
import { allowsManualTurnRetry, latestStreamResumeMessage, streamResumeDismissalKey } from './streamResumeState.js'

function nonEmptyTaskVerification(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
    ? value
    : null
}

/** Resume intent code for a turn the user paused by hand. */
export const USER_PAUSED_TURN_CODE = 'USER_PAUSED'

function clarificationReasonCode(message) {
  const clarification = message?.meta?.serverClarification
  if (!clarification || typeof clarification !== 'object' || Array.isArray(clarification)) return ''
  return String(clarification.reason_code || clarification.reasonCode || '').trim().toLowerCase()
}

/**
 * A hand-paused turn: stopped by the user, resumable, and never auto-resumed.
 * `serverConnectionState` stays out of the recoverable set on purpose, so only
 * an explicit action continues it.
 */
export function isUserPausedMessage(message) {
  return message?.meta?.paused === true
    && message.meta.cancelled !== true && message.meta.failed !== true && message.meta.streaming !== true
    && clarificationReasonCode(message) === 'user_paused'
}

/**
 * The most recent hand-paused turn in a session, if it is the latest assistant
 * message (an older pause has been superseded by newer work).
 */
export function latestUserPausedTurn(messages = []) {
  const message = latestStreamResumeMessage(messages)
  if (!message || !isUserPausedMessage(message)) return null
  const turnId = message?.meta?.serverTurnId
  if (typeof turnId !== 'string' || !turnId.trim()) return null
  const sequence = message.meta.serverLastSequence
  return {
    turnId, messageId: message.id, code: USER_PAUSED_TURN_CODE,
    ...(Number.isSafeInteger(sequence) && sequence >= 0 ? { pausedSequence: sequence } : {}),
  }
}

export function sameUserPause(left, right) {
  return Boolean(left && right && left.turnId === right.turnId
    && left.messageId === right.messageId && left.pausedSequence === right.pausedSequence)
}

export function confirmedUserPauseSequence(turn, { sessionId, turnId }) {
  const last = turn?.lastEvent
  const clarification = last?.payload?.clarification
  return turn?.status === 'paused' && turn.turnId === turnId
    && (!turn.sessionId || turn.sessionId === sessionId)
    && last?.type === 'turn.paused' && last.turnId === turnId && last.sessionId === sessionId
    && clarificationReasonCode({ meta: { serverClarification: clarification } }) === 'user_paused'
    && Number.isSafeInteger(last.sequence) && last.sequence >= 0
    ? last.sequence : null
}

export function acceptedUserPauseResponse(event, resolution, { sessionId, turnId, messageId }) {
  if (event?.type !== 'turn.resumed' || event.sessionId !== sessionId || event.turnId !== turnId) return null
  const { pausedSequence, resolution: accepted } = event.payload || {}
  if (!Number.isSafeInteger(pausedSequence) || pausedSequence < 0 || resolution.paused_sequence !== pausedSequence
    || accepted?.type !== 'user_paused_resume'
    || (accepted.paused_sequence ?? accepted.pausedSequence) !== pausedSequence) return null
  const response = String(accepted.response || '').trim()
  if (response !== String(resolution.response || '').trim()) return null
  const clientRequestId = `resume:${pausedSequence}`
  return {
    ...(response ? { steering: {
      id: `${turnId}:${clientRequestId}:user`,
      sessionId, turnId, beforeMessageId: messageId, clientRequestId,
      content: response, createdAt: event.createdAt,
    } } : {}),
  }
}

export function reduceResumedAssistantText(currentText, event) {
  if (event?.type === 'turn.attempt' && event.payload?.resetStreaming) {
    return String(event.payload?.assistantText || '')
  }
  if (event?.type === 'assistant.delta' && event.payload?.text) {
    return `${String(currentText || '')}${String(event.payload.text)}`
  }
  if (event?.type === 'turn.interrupted'
    || event?.type === 'turn.blocked'
    || event?.type === 'turn.failed') {
    return mergeAssistantText(currentText, event.payload?.partialText ?? event.payload?.text ?? '')
  }
  return String(currentText || '')
}

export function terminalResumeText(currentText, terminal, t) {
  const terminalText = terminal?.payload?.text
    || (terminal?.type === 'turn.paused'
      ? getVisibleTurnClarification(terminal.payload?.clarification, t)
      : '')
  return missingAssistantTextSuffix(currentText, terminalText)
}

export function failedRetryFailureFromError(error, previousFailure = null) {
  const previous = previousFailure && typeof previousFailure === 'object'
    ? previousFailure
    : {}
  const current = error?.serverFailure && typeof error.serverFailure === 'object'
    ? error.serverFailure
    : error || {}
  const code = String(error?.serverFailure?.code || error?.code || 'TURN_REQUEST_FAILED')
    .trim().toUpperCase() || 'TURN_REQUEST_FAILED'
  const status = Number(error?.serverFailure?.status ?? error?.status)
  const retryable = error?.serverFailure?.retryable ?? error?.retryable
  const manualRetryable = error?.serverFailure?.manualRetryable ?? error?.manualRetryable
  const incompleteReason = String(
    current.incompleteReason || error?.incompleteReason || previous.incompleteReason || '',
  ).trim()
  const currentMissingRequirements = Array.isArray(current.missingRequirements)
    ? current.missingRequirements
    : []
  const outerMissingRequirements = Array.isArray(error?.missingRequirements)
    ? error.missingRequirements
    : []
  const missingRequirements = [...new Set((currentMissingRequirements.length > 0
    ? currentMissingRequirements
    : outerMissingRequirements.length > 0
      ? outerMissingRequirements
      : Array.isArray(previous.missingRequirements) ? previous.missingRequirements : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean))].slice(0, 16)
  const taskVerification = nonEmptyTaskVerification(current.taskVerification)
    || nonEmptyTaskVerification(error?.taskVerification)
    || nonEmptyTaskVerification(previous.taskVerification)
  const reason = String(current.reason || error?.reason || previous.reason || '').trim()
  const nextAction = String(current.nextAction || error?.nextAction || previous.nextAction || '').trim()
  return {
    code,
    retryable: retryable === true,
    ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
    ...(typeof manualRetryable === 'boolean' ? { manualRetryable } : {}),
    ...(incompleteReason ? { incompleteReason } : {}),
    ...(reason ? { reason } : {}),
    ...(nextAction ? { nextAction } : {}),
    ...(missingRequirements.length > 0 ? { missingRequirements } : {}),
    ...(taskVerification ? { taskVerification } : {}),
  }
}

export function mergeFailureDiagnostics(currentFailure, previousFailure) {
  const current = currentFailure && typeof currentFailure === 'object' ? currentFailure : null
  const previous = previousFailure && typeof previousFailure === 'object' ? previousFailure : null
  if (!current) return previous
  if (!previous) return current
  const currentCode = String(current.code || '').trim().toUpperCase()
  const previousCode = String(previous.code || '').trim().toUpperCase()
  const distinctConcreteFailure = Boolean(
    currentCode
    && currentCode !== 'TURN_REQUEST_FAILED'
    && previousCode
    && currentCode !== previousCode,
  )
  if (distinctConcreteFailure) {
    return {
      ...current,
      ...(nonEmptyTaskVerification(current.taskVerification)
        ? { taskVerification: nonEmptyTaskVerification(current.taskVerification) }
        : {}),
    }
  }
  const currentMissing = Array.isArray(current.missingRequirements)
    ? current.missingRequirements.filter(Boolean)
    : []
  const taskVerification = nonEmptyTaskVerification(current.taskVerification)
    || nonEmptyTaskVerification(previous.taskVerification)
  const reason = String(current.reason || previous.reason || '').trim()
  const nextAction = String(current.nextAction || previous.nextAction || '').trim()
  return {
    ...previous,
    ...current,
    ...(current.incompleteReason || previous.incompleteReason
      ? { incompleteReason: current.incompleteReason || previous.incompleteReason }
      : {}),
    ...(reason ? { reason } : {}),
    ...(nextAction ? { nextAction } : {}),
    ...(currentMissing.length > 0 || Array.isArray(previous.missingRequirements)
      ? { missingRequirements: currentMissing.length > 0 ? currentMissing : previous.missingRequirements }
      : {}),
    ...(taskVerification ? { taskVerification } : {}),
  }
}

export function isRecoverableServerMessage(message) {
  const connectionState = message?.meta?.serverConnectionState
  return Boolean(message?.meta?.streaming)
    || ['interrupted', 'reconnecting', 'cancelling'].includes(connectionState)
}

function sameNonEmptyId(left, right) {
  return typeof left === 'string'
    && left.length > 0
    && typeof right === 'string'
    && right.length > 0
    && left === right
}

export function matchesManualRecoveryResume(session, message, resume, { ownerScope = null } = {}) {
  const matches = resume?.kind === 'turn'
    && sameNonEmptyId(resume.sessionId, session?.id)
    && sameNonEmptyId(resume.turnId, message?.meta?.serverTurnId)
    && sameNonEmptyId(resume.toolCallId, message?.meta?.serverRecoveryToolCallId)
    && message?.meta?.serverRecoveryBlocked === true
    && isSideEffectOutcomeUnknownRecoveryKind(message?.meta?.serverRecoveryKind)
    && message?.meta?.serverConnectionState === 'blocked'
  if (!matches || !Object.hasOwn(resume, 'inlineGuard')) return matches
  const guard = resume.inlineGuard
  return Boolean(guard && typeof guard === 'object' && !Array.isArray(guard)
    && sameNonEmptyId(guard.ownerScope, ownerScope)
    && sameNonEmptyId(guard.messageId, message?.id)
    && Number.isSafeInteger(guard.sequence) && guard.sequence >= 0
    && message?.meta?.serverLastSequence === guard.sequence
    && message?.meta?.cancelled !== true && message?.meta?.streaming !== true)
}

export function matchesFailedTurnRetryResume(session, message, retry) {
  // A user pause is an explicit, deliberate resume: the same task continues
  // from its checkpoint, so it must not be gated behind a *failure* payload the
  // way automatic truncation recovery is.
  if (retry?.code === USER_PAUSED_TURN_CODE) {
    return sameNonEmptyId(retry?.sessionId, session?.id)
      && sameNonEmptyId(retry?.turnId, message?.meta?.serverTurnId)
      && isUserPausedMessage(message)
      && (!retry.messageId || sameUserPause(retry, latestUserPausedTurn(session.messages || [message])))
  }
  const failure = message?.meta?.serverFailure
  if (retry?.dismissalKey && retry.dismissalKey !== streamResumeDismissalKey(
    latestStreamResumeMessage(session?.messages), { sessionId: session?.id },
  )) return false
  const sameFailureCode = typeof retry?.code === 'string'
    && retry.code.length > 0
    && retry.code === failure?.code
  return sameNonEmptyId(retry?.sessionId, session?.id)
    && sameNonEmptyId(retry?.turnId, message?.meta?.serverTurnId)
    && (message?.meta?.failed === true || (retry.retryRecovery === true && message?.meta?.serverConnectionState === 'blocked'))
    && sameFailureCode
    && (
      (retry.code === 'TURN_INCOMPLETE' && failure.retryable === true)
      || (retry.manualRetryable === true && allowsManualTurnRetry({
        ...failure, partialText: message.meta.serverPartialText || message.content || '',
      }))
    )
}

function serverTurnResumeClaimKey(sessionId, turnId) {
  return `${String(sessionId || '')}\u0000${String(turnId || '')}`
}

export function claimServerTurnResume(
  claims,
  sessionId,
  turnId,
  hasActiveTurn = hasTurnRun,
) {
  if (!(claims instanceof Set) || !sameNonEmptyId(sessionId, sessionId) || !sameNonEmptyId(turnId, turnId)) {
    return false
  }
  const key = serverTurnResumeClaimKey(sessionId, turnId)
  if (claims.has(key) || hasActiveTurn(sessionId, turnId)) return false
  claims.add(key)
  return true
}

export function releaseServerTurnResume(claims, sessionId, turnId) {
  claims.delete(serverTurnResumeClaimKey(sessionId, turnId))
}

export function shouldKeepResumePending({ resumeResolution, resumeAccepted, stopped }) {
  return Boolean(resumeResolution) && resumeAccepted !== true && stopped !== true
}

export function serverResumeAfterSequence(message) {
  const sequence = message?.meta?.serverLastSequence
  return Number.isInteger(sequence) && sequence >= -1 ? sequence : -1
}

/**
 * The server rejects combining `retryFailed` (for `turn.failed` retries) with
 * `retryRecovery` (for `turn.blocked` / dead-letter recovery). Keep the two
 * mutually exclusive and keep hand-paused continues on the plain resume path.
 */
export function resolveResumeRequestFlags({
  manualRecovery = false,
  failedRetry = false,
  failedTurnRetry = null,
  message = null,
} = {}) {
  const retryRecovery = Boolean(
    manualRecovery
    || failedTurnRetry?.retryRecovery === true
    || (failedRetry && (
      failedTurnRetry?.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN'
      || message?.meta?.serverConnectionState === 'blocked'
      || message?.meta?.serverRecoveryBlocked === true
    )),
  )
  const isUserPausedResume = failedRetry && failedTurnRetry?.code === USER_PAUSED_TURN_CODE
  const retryFailed = Boolean(failedRetry && !retryRecovery && !isUserPausedResume)
  return { retryFailed, retryRecovery }
}
