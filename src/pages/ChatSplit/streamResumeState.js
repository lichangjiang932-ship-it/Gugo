import { PERMANENT_FAILED_RETRY_REJECTION_CODES } from '../../../shared/turnFailureCodes.js'
import { FINAL_ANSWER_EVIDENCE_CONTRADICTION } from '../../../shared/finalAnswerAuditCodes.js'

const RESUMABLE_TRUNCATION_CODES = new Set([
  'STREAM_TRUNCATED',
  'EMPTY_MODEL_RESPONSE_LENGTH',
  'TURN_INCOMPLETE',
])

const NON_REPLAYABLE = new Set([
  'MODEL_REQUEST_OUTCOME_UNKNOWN', 'SIDE_EFFECT_OUTCOME_UNKNOWN', 'SIDE_EFFECT_UNKNOWN',
  'APPROVAL_DENIED', 'TOOL_PERMISSION_DENIED', 'TURN_CANCELLED', 'USER_STOPPED',
])

function requiresSeparateResolution(error) {
  const reason = String(error?.incompleteReason || '').toUpperCase()
  return PERMANENT_FAILED_RETRY_REJECTION_CODES.has(error?.code)
    || NON_REPLAYABLE.has(error?.code) || NON_REPLAYABLE.has(reason)
    || error?.requiresUserVerification === true || error?.recovery?.requiresUserVerification === true
    || (reason === 'TASK_VERIFICATION_REPAIR_EXHAUSTED' && error.manualRetryable !== true)
}

export function allowsManualTurnRetry(error) {
  if (!error || requiresSeparateResolution(error)) return false
  // Legacy budget stops are rechecked against the owned draft in the server transaction.
  if (error.code === 'AGENT_BUDGET_EXHAUSTED' && error.incompleteReason === 'model_output_truncated'
    && /^(?:推理耗尽了输出预算。|Reasoning exhausted the output budget\.)/u.test(error.partialText || '')) return true
  if (error.manualRetryable === false) return false
  if (error.manualRetryable === true) return true
  // The server still validates the original event and checkpoint atomically.
  if (error.code === 'REASONING_RUNAWAY') {
    return error.retryable === false && error.incompleteReason === 'reasoning_runaway'
  }
  return error.code === FINAL_ANSWER_EVIDENCE_CONTRADICTION && error.retryable === true
}

function resultError(result) {
  if (result instanceof Error) return result
  return result?.failed === true ? result.error : null
}

function nonEmptyString(value) {
  const normalized = String(value || '').trim()
  return normalized || null
}

export function buildStreamResumeState(result, { sessionId = null, turnId = null } = {}) {
  const error = resultError(result)
  if (!error || error.name === 'AbortError' || requiresSeparateResolution(error)) return null

  const code = String(error.code || '').trim()
  const partialText = String(error.partialText || '')
  const manualRetryable = allowsManualTurnRetry(error)
  const normalizedSessionId = nonEmptyString(sessionId)
  const normalizedTurnId = nonEmptyString(turnId || error.turnId || result?.turnId)
  const explicitlyResumable = manualRetryable || (error.retryable !== false
    && (code !== 'TURN_INCOMPLETE' || error.retryable === true)
  )
  if (
    !normalizedSessionId
    || !normalizedTurnId
    || (!partialText.trim() && !manualRetryable)
    || (!RESUMABLE_TRUNCATION_CODES.has(code) && !manualRetryable)
    || !explicitlyResumable
  ) return null

  return {
    sessionId: normalizedSessionId,
    turnId: normalizedTurnId,
    code,
    ...(manualRetryable ? { manualRetryable: true } : {}),
    reason: String(error.reason || '').trim() || null,
    partialText,
  }
}

export function latestStreamResumeMessage(messages) {
  const history = Array.isArray(messages) ? messages : []
  let steeringTurnId = null
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]
    if (message?.role === 'assistant') {
      return !steeringTurnId || message.meta?.serverTurnId === steeringTurnId ? message : null
    }
    if (message?.role !== 'user') continue
    const turnId = nonEmptyString(message.meta?.serverTurnId)
    // Steering belongs to the existing turn; an ordinary user message starts a
    // new conversation boundary even before its assistant placeholder exists.
    if (message.meta?.steering !== true || !turnId || steeringTurnId && steeringTurnId !== turnId) return null
    steeringTurnId = turnId
  }
  return null
}

export function streamResumeDismissalKey(message, { sessionId = null } = {}) {
  const meta = message?.meta
  const normalizedSessionId = nonEmptyString(sessionId)
  const turnId = nonEmptyString(meta?.serverTurnId)
  if (!normalizedSessionId || !turnId || meta.cancelled || meta.streaming) return null
  if (meta.failed !== true && meta.serverConnectionState !== 'blocked') return null
  const boundary = Number.isInteger(meta.serverLastSequence) && meta.serverLastSequence >= 0
    ? ['sequence', meta.serverLastSequence]
    : ['completedAt', meta.turnCompletedAt ?? null]
  return JSON.stringify([normalizedSessionId, turnId, boundary, meta.serverFailure?.code || ''])
}

export function buildStreamResumeStateFromMessages(
  messages,
  { sessionId = null, dismissedKeys = null } = {},
) {
  const latestServerAssistant = latestStreamResumeMessage(messages)
  const dismissalKey = streamResumeDismissalKey(latestServerAssistant, { sessionId })
  if (!dismissalKey || dismissedKeys?.has(dismissalKey)) return null

  const failure = latestServerAssistant.meta.serverFailure
  if (!failure || typeof failure !== 'object') return null
  const blocked = latestServerAssistant.meta.serverConnectionState === 'blocked'
  if (blocked && (latestServerAssistant.meta.serverRecoveryKind || !allowsManualTurnRetry(failure))) return null
  const resume = buildStreamResumeState({
    failed: true,
    error: {
      ...failure,
      partialText: String(
        latestServerAssistant.meta.serverPartialText
        || latestServerAssistant.content
        || '',
      ),
    },
  }, {
    sessionId,
    turnId: latestServerAssistant.meta.serverTurnId,
  })
  return blocked && resume ? { ...resume, retryRecovery: true } : resume
}

export function getStreamResumeStateForSession(resumeStates, sessionId) {
  const normalizedSessionId = nonEmptyString(sessionId)
  if (!normalizedSessionId || !resumeStates || typeof resumeStates !== 'object') return null
  const state = resumeStates[normalizedSessionId]
  return isStreamResumeStateForSession(state, normalizedSessionId) ? state : null
}

export function updateStreamResumeStates(resumeStates, sessionId, resumeState) {
  const normalizedSessionId = nonEmptyString(sessionId)
  const current = resumeStates && typeof resumeStates === 'object' ? resumeStates : {}
  if (!normalizedSessionId) return current

  if (!isStreamResumeStateForSession(resumeState, normalizedSessionId)) {
    if (!Object.hasOwn(current, normalizedSessionId)) return current
    const next = { ...current }
    delete next[normalizedSessionId]
    return next
  }
  if (current[normalizedSessionId] === resumeState) return current
  return { ...current, [normalizedSessionId]: resumeState }
}

export function updateStreamResumeStatesFromTurnResult(
  resumeStates,
  { sessionId = null, turnId = null, result = null } = {},
) {
  return updateStreamResumeStates(
    resumeStates,
    sessionId,
    buildStreamResumeState(result, { sessionId, turnId }),
  )
}

export function isStreamResumeStateForSession(resumeState, sessionId) {
  return Boolean(
    resumeState
    && resumeState.sessionId
    && resumeState.turnId
    && resumeState.sessionId === sessionId,
  )
}
