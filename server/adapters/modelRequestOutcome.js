import { isContextLengthError } from './modelProxyErrors.js'
import { contextOverflowHasGeneration, isContextOverflowWithoutGeneration, providerErrorHasGeneration } from './modelContextOverflow.js'
import { isUnsentOutboundRequestError } from '../utils/outboundNetworkGuard.js'

export const MODEL_REQUEST_OUTCOME_UNKNOWN_CODE = 'MODEL_REQUEST_OUTCOME_UNKNOWN'

const OUTCOME_UNKNOWN_MESSAGE = '模型请求可能已被上游接受，但没有取得可验证的最终结果。为避免再次请求并产生额外的上游模型供应商费用，系统已停止自动重试；请核对上游请求记录后再恢复。'

// These failures happen before an HTTP request can reach the configured
// endpoint. Everything else at the fetch boundary is treated conservatively:
// a reset or timeout may have happened after the request body was accepted.
const DEFINITELY_NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
])

const INSUFFICIENT_BALANCE_PATTERN = /\b(?:insufficient\s+(?:account\s+)?balance|insufficient[_ ]quota|payment\s+required|credit\s+balance\s+is\s+too\s+low)\b|余额不足|欠费|额度不足/iu
const RATE_LIMIT_CODE_PATTERN = /^(?:rate_limit_exceeded|rate_limit_error|too_many_requests|resource_exhausted)$/i
const RATE_LIMIT_MESSAGE_PATTERN = /\b(?:rate[-_ ]?limit|too many requests|throttl(?:ed|ing)|overloaded|rpm|tpm|concurrency\s+limit)\b|并发|频率|限流|过于频繁/iu

function transportCode(error) {
  return String(error?.code || error?.cause?.code || '').trim().toUpperCase()
}

function markModelRequestNotSent(error) {
  try { error.modelRequestOutcome = 'not_sent' } catch { /* immutable error */ }
  return error
}

/**
 * Stop before the physical fetch boundary while preserving the caller's
 * cancellation error. The marker lets the durable loop distinguish a safe
 * pre-send cancellation from an ambiguous interruption after dispatch.
 */
export function throwIfModelRequestAbortedBeforeSend(signal) {
  if (!signal?.aborted) return
  const reason = signal.reason
  const error = reason && (typeof reason === 'object' || typeof reason === 'function')
    ? reason
    : Object.assign(new Error('Model request cancelled before send.'), {
        name: 'AbortError',
        ...(reason === undefined ? {} : { cause: reason }),
      })
  throw markModelRequestNotSent(error)
}

export function isDefinitelyNotSentModelRequestError(error, { requestStarted = null } = {}) {
  // After invoking fetch, only the outbound guard can prove that a connection
  // failure happened on the first hop; a prior hop may have accepted the POST.
  if (requestStarted === true) return isUnsentOutboundRequestError(error)
  if (error?.modelRequestOutcome === 'not_sent') return true
  if (error?.fromUpstream === true || Number.isFinite(Number(error?.status))) return false
  return DEFINITELY_NOT_SENT_CODES.has(transportCode(error))
}

function unresolvedModelRequest(error, requestId, phase, status = Number(error?.status ?? error?.statusCode)) {
  const unknown = new Error(OUTCOME_UNKNOWN_MESSAGE, { cause: error })
  unknown.code = MODEL_REQUEST_OUTCOME_UNKNOWN_CODE
  unknown.statusCode = 409
  unknown.retryable = false
  unknown.unsafeToReplay = true
  unknown.requiresUserVerification = true
  unknown.recoveryKind = 'model_request_outcome_unknown'
  unknown.action = 'verify_model_request'
  unknown.modelRequestId = requestId
  unknown.transportPhase = String(phase || 'request')
  const upstreamCode = String(error?.code || error?.cause?.code || '').trim()
  if (/^[A-Za-z0-9_-]{1,96}$/.test(upstreamCode)) unknown.upstreamCode = upstreamCode
  if (Number.isFinite(status) && status > 0) unknown.upstreamStatus = status
  if (error?.timeoutPhase) unknown.timeoutPhase = String(error.timeoutPhase)
  if (Number.isFinite(Number(error?.timeoutMs))) unknown.timeoutMs = Number(error.timeoutMs)
  if (error?.partialModelResult) unknown.partialModelResult = error.partialModelResult
  if (error?.usage) unknown.usage = error.usage
  return unknown
}

/** A rejection reported by a redirect follow-up cannot certify that the
 * earlier model submission was rejected. Preserve its diagnostic without
 * making the original POST eligible for replay. */
export function reconcileRedirectedModelFailure(error, followedSubmission) {
  if (!followedSubmission || error?.unsafeToReplay === true
    || error?.code === MODEL_REQUEST_OUTCOME_UNKNOWN_CODE) return error
  const context = isContextOverflowWithoutGeneration(error)
  // A stream-disabled response adapter may already have classified the
  // follow-up context failure itself as known. It is not the original POST.
  if (!context && error?.modelRequestOutcome === 'failed') return error
  const status = Number(error?.status ?? error?.statusCode)
  if (!context && !(error?.fromUpstream === true && status >= 400 && status < 500)) return error
  return Object.assign(new Error('Model redirect follow-up did not establish the initial request outcome.', { cause: error }), {
    code: context ? 'MODEL_REDIRECT_CONTEXT_OUTCOME_UNPROVEN' : 'MODEL_REDIRECT_OUTCOME_UNPROVEN',
    retryable: false, ...(Number.isFinite(status) ? { followupStatus: status } : {}),
    ...(error.usage ? { usage: error.usage } : {}),
  })
}

export function modelRequestOutcomeUnknown(error, {
  modelRequestId = null,
  phase = 'request',
  responseReceived = false,
  externalAborted = false,
  requestStarted = null,
  generationObserved = false,
} = {}) {
  // Untracked probes and compatibility routes have no durable invocation to
  // reconcile. Preserve their legacy error contract rather than advertising a
  // recovery target that does not exist.
  const requestId = String(modelRequestId || '').trim()
  if (!requestId) return error
  if (error?.modelRequestOutcome === 'failed' || error?.code === MODEL_REQUEST_OUTCOME_UNKNOWN_CODE) return error

  const physicalRequestStarted = requestStarted === true || responseReceived === true
  // A local guard can reject a redirect before its next fetch without knowing
  // a previous hop already took the body. After dispatch, only the outbound
  // guard's first-hop proof can support a not_sent claim for the invocation.
  if (physicalRequestStarted && error?.modelRequestOutcome === 'not_sent'
    && (responseReceived === true || !isUnsentOutboundRequestError(error))) {
    return unresolvedModelRequest(error, requestId, phase)
  }
  if (error?.unsafeToReplay === true) return error
  const cancellationObserved = externalAborted === true || error?.name === 'AbortError'
  if (cancellationObserved) {
    if (!physicalRequestStarted) return markModelRequestNotSent(error)
  } else if (requestStarted === false && !responseReceived) {
    return markModelRequestNotSent(error)
  } else if (!responseReceived && isDefinitelyNotSentModelRequestError(error, { requestStarted })) {
    return markModelRequestNotSent(error)
  }

  const status = Number(error?.status ?? error?.statusCode)
  const runaway = error?.code === 'REASONING_RUNAWAY'
  const upstreamRunaway = runaway && error?.fromUpstream === true
  // A structured 4xx/later rate-limit frame is not proof of pre-generation
  // rejection once the host has already seen provider generation. This fact
  // is host-owned (transport observation or parsed payload evidence), not a
  // caller/model's public error flag. Keep deliberate local reasoning stops
  // on their own bounded recovery path, and verified terminal failures above.
  if ((generationObserved === true || providerErrorHasGeneration(error)) && !(runaway && !upstreamRunaway)) {
    return unresolvedModelRequest(error, requestId, phase, status)
  }
  if (!cancellationObserved && isContextOverflowWithoutGeneration(error)) {
    // This is a known provider failure, not a pre-send failure or generic retry
    // permission. Only context recovery may attempt a changed, bounded request.
    error.modelRequestOutcome = 'failed'
    error.retryable = false
    return error
  }
  const upstreamMessage = String(error?.message || '').slice(0, 2_000)
  const balanceExhausted = error?.fromUpstream === true && (
    status === 402
    || (status === 429 && INSUFFICIENT_BALANCE_PATTERN.test(upstreamMessage))
  )
  if (!cancellationObserved && !upstreamRunaway && !contextOverflowHasGeneration(error) && balanceExhausted) {
    error.modelRequestOutcome = 'failed'
    error.retryable = false
    return error
  }
  const hasRetryAfter = error?.retryAfter != null || error?.retryAfterMs != null
    || Boolean(error?.headers?.get?.('retry-after') || error?.headers?.get?.('retry-after-ms'))
  const rateLimitRejected = error?.fromUpstream === true && status === 429 && (
    [error?.code, error?.type].some((value) => RATE_LIMIT_CODE_PATTERN.test(String(value || '')))
    || hasRetryAfter
    || RATE_LIMIT_MESSAGE_PATTERN.test(upstreamMessage)
  )
  const definiteClientRejection = Number.isFinite(status) && status >= 400 && status < 500
    && ![408, 409, 425, 429].includes(status)
  if (!cancellationObserved && !upstreamRunaway && !contextOverflowHasGeneration(error) && (definiteClientRejection || rateLimitRejected)) {
    // Generic 408/5xx/gateway/SSE failures do not prove the request was rejected.
    // A structured rate-limit rejection can use the normal bounded backoff.
    if (rateLimitRejected) error.modelRequestOutcome = 'rejected'
    if (isContextLengthError(error)) error.retryable = false
    return error
  }
  // A provider can reuse the local guard's code without proving what happened.
  if (runaway && !upstreamRunaway) return error
  return unresolvedModelRequest(error, requestId, phase, status)
}
