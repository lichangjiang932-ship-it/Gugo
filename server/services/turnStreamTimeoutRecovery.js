export const MODEL_STREAM_TIMEOUT_RECOVERY_MARKER = '[MODEL STREAM TIMEOUT RECOVERY]'

const MODEL_REQUEST_OUTCOME_UNKNOWN = 'MODEL_REQUEST_OUTCOME_UNKNOWN'
const AUTO_RECOVERABLE_STREAM_CODES = new Set([
  'MODEL_TIMEOUT',
  'MODEL_ENDPOINT_TIMEOUT',
  'MODEL_FIRST_TOKEN_TIMEOUT',
  'MODEL_ENDPOINT_UNREACHABLE',
  'MODEL_UPSTREAM_ERROR',
  'MODEL_RATE_LIMITED',
  'EMPTY_MODEL_RESPONSE',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'MODEL_STREAM_TRUNCATED',
  'MODEL_STREAM_MALFORMED_FRAME',
])

const PERMANENT_NON_RECOVERABLE_CODES = new Set([
  MODEL_REQUEST_OUTCOME_UNKNOWN,
  'SIDE_EFFECT_OUTCOME_UNKNOWN',
  'MODEL_REQUEST_CONTEXT_DRIFT',
  'MODEL_INSUFFICIENT_BALANCE',
  'MODEL_AUTH_FAILED',
  'MODEL_ENDPOINT_NOT_FOUND',
  'MODEL_CONTEXT_LIMIT',
  'MODEL_REQUEST_REJECTED',
  'MODEL_TOOLS_UNSUPPORTED',
  'MODEL_NOT_LOADED',
  'MODEL_BUDGET_EXCEEDED',
  'MODEL_PROVIDER_STOP_REASON_ERROR',
])

const PERMANENT_HTTP_STATUSES = new Set([400, 401, 402, 403, 404, 405, 410, 413, 422])
const TRANSIENT_HTTP_STATUSES = new Set([408, 409, 425, 429])
const AUTO_RECOVERABLE_TIMEOUT_PHASES = new Set(['idle', 'first_token', 'request', 'response', 'background'])
const AUTO_RECOVERABLE_INCOMPLETE_CODES = new Set([
  'MODEL_OUTPUT_TRUNCATED',
  'EMPTY_MODEL_RESPONSE',
  'REASONING_RUNAWAY',
])
const AUTO_RECOVERABLE_INCOMPLETE_REASONS = new Set([
  'model_output_truncated',
  'empty_model_response',
  'reasoning_runaway',
])
const INSUFFICIENT_BALANCE_PATTERN = /\b(?:insufficient\s+(?:account\s+)?balance|insufficient[_ ]quota|payment\s+required|credit\s+balance\s+is\s+too\s+low)\b|余额不足|欠费|额度不足/iu

const DEFAULT_HOST_AUTO_RECOVER_MAX = 0
const MAX_AUTO_RECOVER_LIMIT = 6
const DEFAULT_RETRY_BASE_DELAY_MS = 1_500
const MAX_RETRY_DELAY_MS = 5_000

export function resolveHostAutoRecoverModelTimeoutMax(env = process.env) {
  const raw = env?.GUGO_AUTO_RECOVER_MODEL_TIMEOUT_MAX
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_HOST_AUTO_RECOVER_MAX
  }
  const parsed = Math.floor(Number(raw))
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_HOST_AUTO_RECOVER_MAX
  return Math.min(MAX_AUTO_RECOVER_LIMIT, parsed)
}

export function normalizeAutoRecoverModelTimeoutLimit(value) {
  const parsed = Math.floor(Number(value))
  if (!Number.isFinite(parsed) || parsed <= 0) return 0
  return Math.min(MAX_AUTO_RECOVER_LIMIT, parsed)
}

function normalizedErrorCode(error) {
  return String(error?.code || '').trim().toUpperCase()
}

function normalizedUpstreamCode(error) {
  return String(
    error?.upstreamCode
    || error?.modelRequestDiagnostics?.upstreamCode
    || error?.cause?.code
    || '',
  ).trim().toUpperCase()
}

function normalizedTimeoutPhase(error) {
  return String(
    error?.timeoutPhase
    || error?.modelRequestDiagnostics?.timeoutPhase
    || '',
  ).trim().toLowerCase()
}

function carriesUnsafeModelOutcome(value) {
  return [value, value?.error].some((entry) => (
    entry?.unsafeToReplay === true || normalizedErrorCode(entry) === MODEL_REQUEST_OUTCOME_UNKNOWN
  ))
}

function resolvedHttpStatus(error) {
  const raw = error?.upstreamStatus
    ?? error?.modelRequestDiagnostics?.upstreamStatus
    ?? error?.status
    ?? error?.cause?.status
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null
}

function isTransientHttpStatus(status) {
  if (!Number.isFinite(status)) return false
  if (PERMANENT_HTTP_STATUSES.has(status)) return false
  return TRANSIENT_HTTP_STATUSES.has(status) || (status >= 500 && status <= 599)
}

function hasBalanceExhaustionSignal(error) {
  const status = resolvedHttpStatus(error)
  if (status === 402) return true
  const combined = `${String(error?.message || '')} ${String(error?.cause?.message || '')}`
  return INSUFFICIENT_BALANCE_PATTERN.test(combined)
}

/**
 * Determines whether a thrown model error is a transient transport, gateway,
 * rate-limit, SSE frame, or stream stall interruption that can be safely
 * self-healed from the latest durable checkpoint. An unknown model or tool
 * outcome must be verified instead of replayed, even with recovery enabled.
 * Permanent billing/auth/client rejections, context drift and user aborts also stop.
 */
export function isAutoRecoverableModelStreamInterruption(error) {
  if (!error || error.name === 'AbortError' || carriesUnsafeModelOutcome(error)) return false
  if (error.recoveryKind === 'side_effect_outcome_unknown') return false
  const code = normalizedErrorCode(error)
  if (PERMANENT_NON_RECOVERABLE_CODES.has(code) || code.endsWith('_DRIFT')) return false
  if (hasBalanceExhaustionSignal(error)) return false
  const status = resolvedHttpStatus(error)
  if (status !== null && PERMANENT_HTTP_STATUSES.has(status)) return false

  const upstreamCode = normalizedUpstreamCode(error)
  if (PERMANENT_NON_RECOVERABLE_CODES.has(upstreamCode)) return false

  if (AUTO_RECOVERABLE_STREAM_CODES.has(code) || AUTO_RECOVERABLE_STREAM_CODES.has(upstreamCode)) {
    return true
  }
  return status !== null && isTransientHttpStatus(status)
}

/**
 * Determines whether a non-throwing loop terminal outcome represents a
 * recoverable mid-turn model interruption (truncated stream, empty provider
 * reply, runaway thinking, or mid-loop transport drop).
 */
export function isAutoRecoverableLoopOutcome(result) {
  if (!result || typeof result !== 'object' || result.retryable === false || carriesUnsafeModelOutcome(result)) return false
  const code = String(result.code || '').trim().toUpperCase()
  const reason = String(result.reason || '').trim().toLowerCase()
  if (PERMANENT_NON_RECOVERABLE_CODES.has(code) || code.endsWith('_DRIFT')) return false
  if (hasBalanceExhaustionSignal(result)) return false
  const status = resolvedHttpStatus(result)
  if (status !== null && PERMANENT_HTTP_STATUSES.has(status)) return false
  if (result.interrupted === true && result.paused !== true && result.cancelled !== true) {
    return true
  }
  if (result.incomplete === true) {
    return AUTO_RECOVERABLE_INCOMPLETE_CODES.has(code)
      || AUTO_RECOVERABLE_INCOMPLETE_REASONS.has(reason)
  }
  return false
}

export function buildStreamTimeoutRecoveryGuidance(failureOrResult) {
  const code = normalizedErrorCode(failureOrResult)
  const reason = String(failureOrResult?.reason || '').trim().toLowerCase()
  const upstreamCode = normalizedUpstreamCode(failureOrResult)
  const timeoutPhase = normalizedTimeoutPhase(failureOrResult)

  if (code === 'REASONING_RUNAWAY' || reason === 'reasoning_runaway') {
    const hardLimit = [failureOrResult?.missingRequirements, failureOrResult?.error?.missingRequirements]
      .some(items => Array.isArray(items) && items.includes('reasoning_hard_budget'))
    return [
      MODEL_STREAM_TIMEOUT_RECOVERY_MARKER,
      hardLimit ? 'The prior model response reached the configured hard reasoning limit before completing. This was not a transport timeout.'
        : 'The prior model response stopped during reasoning before completing.',
      'No tool call from that stopped request was executed. Use saved receipts and do not repeat completed tool calls. Continue with the next necessary action. Ask for a missing fact only if it blocks progress.',
    ].join(' ')
  }
  if (code === 'MODEL_OUTPUT_TRUNCATED' || reason === 'model_output_truncated') {
    return [
      MODEL_STREAM_TIMEOUT_RECOVERY_MARKER,
      'The previous model response was cut off before completion.',
      'Continue from the saved checkpoint using smaller incremental steps (for example write concise scripts via write_file and execute them via bash_exec) without repeating already-completed work.',
    ].join(' ')
  }
  if (upstreamCode === 'MODEL_TIMEOUT' || AUTO_RECOVERABLE_TIMEOUT_PHASES.has(timeoutPhase)) {
    return [
      MODEL_STREAM_TIMEOUT_RECOVERY_MARKER,
      'The previous model stream timed out before finishing its response (no tool call from that stalled response executed).',
      'Keep internal reasoning brief and concise, do not rehearse large JSON payloads or long monologues in thinking, and proceed directly with smaller, incremental tool calls (for example write a concise script with write_file and execute it via bash_exec for large multi-slide decks or complex files) so the task completes reliably without timing out.',
    ].join(' ')
  }
  return [
    MODEL_STREAM_TIMEOUT_RECOVERY_MARKER,
    'The previous model request was interrupted by a transient upstream error before completing its response.',
    'Continue cleanly from the current checkpoint and complete the remaining work concisely without repeating completed tool steps.',
  ].join(' ')
}

function appendRecoveryGuidance(messages, guidance) {
  const list = Array.isArray(messages) ? messages : []
  const filtered = list.filter((message) => !(
    message?.role === 'system'
    && typeof message.content === 'string'
    && message.content.trim().startsWith(MODEL_STREAM_TIMEOUT_RECOVERY_MARKER)
  ))
  return [...filtered, { role: 'system', content: guidance }]
}

function stripSyntheticTerminalCheckpointState(cloned) {
  if (!cloned.final || typeof cloned.final !== 'object') return
  const terminalText = typeof cloned.final.text === 'string' ? cloned.final.text : ''
  if (terminalText && Array.isArray(cloned.messages) && cloned.messages.length > 0) {
    const last = cloned.messages.at(-1)
    const hasToolCalls = Array.isArray(last?.tool_calls) && last.tool_calls.length > 0
    if (last?.role === 'assistant' && !hasToolCalls && last.content === terminalText) {
      cloned.messages = cloned.messages.slice(0, -1)
    }
  }
  if (
    Array.isArray(cloned.deliveryArtifactIds)
    && cloned.deliveryArtifactIds.length === 0
    && Array.isArray(cloned.artifactIds)
    && cloned.artifactIds.length > 0
  ) {
    delete cloned.deliveryArtifactIds
  }
  cloned.final = null
}

export function prepareRecoveredCheckpointForStreamRetry({
  checkpointState = null,
  fallbackMessages = [],
  error = null,
} = {}) {
  const guidance = buildStreamTimeoutRecoveryGuidance(error)
  if (!checkpointState || typeof checkpointState !== 'object' || Array.isArray(checkpointState)) {
    return {
      restoredCheckpointState: null,
      messages: appendRecoveryGuidance(fallbackMessages, guidance),
    }
  }
  const cloned = structuredClone(checkpointState)
  stripSyntheticTerminalCheckpointState(cloned)
  if (cloned.outputContinuation && typeof cloned.outputContinuation === 'object') {
    cloned.outputContinuation = { ...cloned.outputContinuation, attempts: 0 }
  }
  const baseMessages = Array.isArray(cloned.messages) && cloned.messages.length > 0
    ? cloned.messages
    : fallbackMessages
  cloned.messages = appendRecoveryGuidance(baseMessages, guidance)
  return {
    restoredCheckpointState: cloned,
    messages: cloned.messages,
  }
}

function abortableDelay(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve()
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Turn cancelled'), { name: 'AbortError' }),
    )
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('Turn cancelled'), { name: 'AbortError' }),
      )
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function classifyStreamRetryReason(failureOrResult) {
  const code = normalizedErrorCode(failureOrResult)
  const reason = String(failureOrResult?.reason || '').trim().toLowerCase()
  const upstreamCode = normalizedUpstreamCode(failureOrResult)
  const timeoutPhase = normalizedTimeoutPhase(failureOrResult)
  const status = resolvedHttpStatus(failureOrResult)
  if (code === 'REASONING_RUNAWAY' || reason === 'reasoning_runaway') return 'reasoning_runaway'
  if (code === 'MODEL_OUTPUT_TRUNCATED' || reason === 'model_output_truncated') return 'output_truncated'
  if (code === 'EMPTY_MODEL_RESPONSE' || reason === 'empty_model_response') return 'empty_response'
  if (upstreamCode === 'MODEL_TIMEOUT' || code === 'MODEL_TIMEOUT' || AUTO_RECOVERABLE_TIMEOUT_PHASES.has(timeoutPhase)) {
    return 'stream_timeout'
  }
  if (status !== null && isTransientHttpStatus(status)) return `http_${status}`
  return 'stream_interrupted'
}

async function scheduleCheckpointRetry({
  autoAttempts,
  attemptNumber,
  retryBaseDelayMs,
  emitter,
  modelName,
  state,
  signal,
  loadCheckpoint,
  currentRestored,
  currentMessages,
  cause,
}) {
  const latestCheckpoint = typeof loadCheckpoint === 'function' ? await loadCheckpoint() : null
  const checkpointState = latestCheckpoint?.state || currentRestored
  if (checkpointState?.completionGuards?.executionShortStepContinuation?.iteration === checkpointState?.iterations
    && Number.isInteger(checkpointState?.iterations)) return null
  // A retry marker must never authorize a new request over an unsettled fence.
  if (checkpointState?.modelInvocation?.status === 'in_flight'
    || checkpointState?.compactionCheckpoint?.modelInvocation?.status === 'in_flight') return null
  const delayMs = Math.min(
    MAX_RETRY_DELAY_MS,
    Math.max(0, Math.floor(Number(retryBaseDelayMs) || 0)) * autoAttempts,
  )
  const retryReason = classifyStreamRetryReason(cause)
  await emitter('model.failover', {
    kind: 'retry',
    attempt: autoAttempts,
    delayMs,
    modelName: modelName || null,
    ...(retryReason ? { reason: retryReason } : {}),
  })
  await emitter('model.phase', {
    phase: 'retrying',
    iteration: state.checkpointIterations,
    modelName: modelName || null,
  })
  await abortableDelay(delayMs, signal)
  const recovered = prepareRecoveredCheckpointForStreamRetry({
    checkpointState,
    fallbackMessages: currentMessages,
    error: cause,
  })
  return {
    restoredCheckpointState: recovered.restoredCheckpointState,
    messages: recovered.messages,
    pendingRecoveryAttempt: {
      attempt: attemptNumber,
      reason: 'stream_timeout_recovery',
      resetStreaming: true,
      checkpointSequence: state.latestCheckpointSequence ?? null,
      previousStreamSequence: Math.max(0, Number(state.lastStreamEventSequence) || 0),
      assistantText: String(state.confirmedStreamedAssistantText || ''),
      reasoningText: '',
    },
  }
}

export async function runLoopWithStreamTimeoutRecovery({
  runOnce,
  loadCheckpoint,
  emitter,
  signal,
  state,
  initialRestoredCheckpointState = null,
  initialMessages = [],
  initialPendingRecoveryAttempt = null,
  modelName = null,
  maxAttempts = 0,
  retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
} = {}) {
  const limit = normalizeAutoRecoverModelTimeoutLimit(maxAttempts)
  let currentRestored = initialRestoredCheckpointState
  let currentMessages = initialMessages
  let currentPendingAttempt = initialPendingRecoveryAttempt
  let autoAttempts = 0
  let attemptNumber = Math.max(1, Number(initialPendingRecoveryAttempt?.attempt) || 1)

  while (true) {
    let result
    try {
      result = await runOnce({
        restoredCheckpointState: currentRestored,
        messages: currentMessages,
        pendingRecoveryAttempt: currentPendingAttempt,
      })
    } catch (error) {
      if (
        signal?.aborted
        || autoAttempts >= limit
        || !isAutoRecoverableModelStreamInterruption(error)
      ) {
        throw error
      }
      autoAttempts += 1
      attemptNumber += 1
      const next = await scheduleCheckpointRetry({
        autoAttempts,
        attemptNumber,
        retryBaseDelayMs,
        emitter,
        modelName,
        state,
        signal,
        loadCheckpoint,
        currentRestored,
        currentMessages,
        cause: error,
      })
      if (!next) throw error
      currentRestored = next.restoredCheckpointState
      currentMessages = next.messages
      currentPendingAttempt = next.pendingRecoveryAttempt
      continue
    }

    if (
      signal?.aborted
      || autoAttempts >= limit
      || !isAutoRecoverableLoopOutcome(result)
    ) {
      return result
    }
    autoAttempts += 1
    attemptNumber += 1
    const next = await scheduleCheckpointRetry({
      autoAttempts,
      attemptNumber,
      retryBaseDelayMs,
      emitter,
      modelName,
      state,
      signal,
      loadCheckpoint,
      currentRestored,
      currentMessages,
      cause: result,
    })
    if (!next) return result
    currentRestored = next.restoredCheckpointState
    currentMessages = next.messages
    currentPendingAttempt = next.pendingRecoveryAttempt
  }
}
