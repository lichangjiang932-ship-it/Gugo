import {
  TURN_EVENT_TRANSPORT_QUERY_PARAM,
  TURN_EVENT_TRANSPORT_VERSION,
  parseTurnActivity,
  parseTurnEventTransportPayload,
} from '../../../shared/turnEvents.js'
import {
  createTurnWebSocketFrame,
  validateTurnWebSocketServerFrame,
} from '../../../shared/turnWebSocketProtocol.js'
import { getAuthToken } from '../accountClient.js'
import { createTurnFailureError } from './turnEventDispatch.js'

// `turn.paused` ends the current client subscription while remaining resumable
// on the server after the user supplies the requested clarification/permission.
export const TERMINAL_EVENTS = new Set([
  'turn.completed', 'turn.blocked', 'turn.paused', 'turn.cancelled', 'turn.failed',
])
export const DEFAULT_RECONNECT_MAX_ATTEMPTS = 8
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 10_000
export const DEFAULT_SNAPSHOT_PAGE_SIZE = 500
export const DEFAULT_SNAPSHOT_REVISION_ATTEMPTS = 3
export const DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS = 10_000
export const DEFAULT_WEBSOCKET_SUBSCRIBE_TIMEOUT_MS = 10_000

export function headers(json = false) {
  const token = getAuthToken()
  return {
    ...(json ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

function stableFailureRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const failure = { ...value }
  for (const field of ['message', 'hint', 'reason']) delete failure[field]
  if (failure.error && typeof failure.error === 'object' && !Array.isArray(failure.error)) {
    failure.error = stableFailureRecord(failure.error)
  } else if (Object.hasOwn(failure, 'error')) {
    delete failure.error
  }
  if (failure.cause && typeof failure.cause === 'object' && !Array.isArray(failure.cause)) {
    failure.cause = stableFailureRecord(failure.cause)
  } else if (Object.hasOwn(failure, 'cause')) {
    delete failure.cause
  }
  if (failure.recovery && typeof failure.recovery === 'object' && !Array.isArray(failure.recovery)) {
    const recovery = { ...failure.recovery }
    for (const field of ['message', 'hint', 'reason', 'errorMessage']) delete recovery[field]
    if (recovery.error && typeof recovery.error === 'object' && !Array.isArray(recovery.error)) {
      recovery.error = stableFailureRecord(recovery.error)
    } else if (Object.hasOwn(recovery, 'error')) {
      delete recovery.error
    }
    if (recovery.cause && typeof recovery.cause === 'object' && !Array.isArray(recovery.cause)) {
      recovery.cause = stableFailureRecord(recovery.cause)
    } else if (Object.hasOwn(recovery, 'cause')) {
      delete recovery.cause
    }
    failure.recovery = recovery
  }
  return failure
}

function meaningfulFailureValue(value) {
  if (Array.isArray(value)) return value.length > 0
  if (value && typeof value === 'object') return Object.keys(value).length > 0
  return value !== undefined && value !== null && value !== ''
}

const NESTED_DIAGNOSTIC_FALLBACK_FIELDS = new Set([
  'nextAction',
  'incompleteReason',
  'missingRequirements',
  'taskVerification',
])

export async function parseResponse(response) {
  let body
  try { body = await response.json() } catch { body = null }
  if (!response.ok) {
    const code = String(body?.error?.code || 'TURN_REQUEST_FAILED').trim() || 'TURN_REQUEST_FAILED'
    const error = new Error(code)
    error.code = code
    error.status = response.status
    for (const field of [
      'action',
      'providerId',
      'modelName',
      'configRevision',
      'details',
      'expectedSequence',
      'actualSequence',
      'recovery',
      'retryable',
      'manualRetryable',
      'nextAction',
      'retryAfter',
      'incompleteReason',
      'missingRequirements',
      'taskVerification',
      'attempts',
      'partialText',
      'artifactIds',
      'deliveryArtifactIds',
      'verifiedLocalFiles',
      'retainedLocalFiles',
      'iterations',
    ]) {
      const outerOwns = body && typeof body === 'object' && Object.hasOwn(body, field)
      const nestedOwns = body?.error && typeof body.error === 'object' && Object.hasOwn(body.error, field)
      if (NESTED_DIAGNOSTIC_FALLBACK_FIELDS.has(field)) {
        if (outerOwns && meaningfulFailureValue(body[field])) error[field] = body[field]
        else if (nestedOwns) error[field] = body.error[field]
        else if (outerOwns) error[field] = body[field]
      } else if (outerOwns) error[field] = body[field]
      else if (nestedOwns) error[field] = body.error[field]
    }
    error.serverFailure = stableFailureRecord(
      body?.error && typeof body.error === 'object'
        ? body.error
        : { code: error.code, status: error.status },
    )
    const retryAfter = response.headers?.get?.('retry-after')
    if (retryAfter !== undefined && retryAfter !== null) error.retryAfter = retryAfter
    throw error
  }
  return body || {}
}

export function abortError() {
  const error = new Error('Generation stopped')
  error.name = 'AbortError'
  error.code = 'USER_STOPPED'
  return error
}

export function waitForReconnect(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    let timer = null
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const finish = () => {
      cleanup()
      resolve()
    }
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(finish, ms)
  })
}

export function reconnectDelayForAttempt(attempt, baseMs = 500, maxMs = DEFAULT_RECONNECT_MAX_DELAY_MS) {
  const safeAttempt = Math.max(1, Number(attempt) || 1)
  const safeBase = Math.max(0, Number(baseMs) || 0)
  const safeMax = Math.max(safeBase, Number(maxMs) || DEFAULT_RECONNECT_MAX_DELAY_MS)
  return Math.min(safeMax, safeBase * (2 ** (safeAttempt - 1)))
}

export function reconnectExhaustedError(attempts, cause) {
  const error = new Error(`Turn connection could not be restored after ${attempts} attempts`)
  error.code = 'TURN_RECONNECT_EXHAUSTED'
  error.cause = cause
  if (cause && typeof cause === 'object') {
    for (const field of [
      'serverFailure',
      'action',
      'status',
      'expectedSequence',
      'actualSequence',
      'recovery',
      'retryable',
      'manualRetryable',
      'nextAction',
      'retryAfter',
      'incompleteReason',
      'missingRequirements',
      'taskVerification',
      'attempts',
      'partialText',
      'artifactIds',
      'deliveryArtifactIds',
      'verifiedLocalFiles',
      'retainedLocalFiles',
      'iterations',
    ]) {
      if (cause[field] !== undefined) error[field] = cause[field]
    }
  }
  return error
}

export function streamTruncatedError() {
  const error = new Error('Turn event stream ended before a terminal event')
  error.code = 'TURN_STREAM_TRUNCATED'
  return error
}

function streamInterruptedError(event) {
  return createTurnFailureError(event?.payload, { fallbackCode: 'TURN_INTERRUPTED' })
}

function streamFailureError(rawData) {
  let payload
  try {
    payload = JSON.parse(rawData)
  } catch {
    payload = {}
  }
  payload = stableFailureRecord(payload)
  const nested = payload?.error && typeof payload.error === 'object'
    ? payload.error
    : null
  return createTurnFailureError(
    nested ? { ...nested, ...payload, error: nested } : payload,
    { fallbackCode: 'TURN_EVENT_STREAM_FAILED' },
  )
}

function normalizeToolNames(names) {
  if (!Array.isArray(names)) return []
  return [...new Set(names
    .filter((name) => typeof name === 'string')
    .map((name) => name.trim())
    .filter(Boolean))]
    .sort()
}

export function normalizeToolsConfig(toolsConfig) {
  const disabled = normalizeToolNames(toolsConfig?.disabled)
  const disabledSet = new Set(disabled)
  const enabled = normalizeToolNames(toolsConfig?.enabled)
    .filter((name) => !disabledSet.has(name))
  return { enabled, disabled }
}

export function normalizeContextIds(values, limit = 32) {
  if (!Array.isArray(values)) return []
  return [...new Set(values
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean))]
    .slice(0, limit)
}

function parseSseFrame(frame) {
  let eventType = 'message'
  const data = []
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) eventType = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  if (!data.length) return null
  return { eventType, data: data.join('\n') }
}

export async function streamServerTurnEvents({
  sessionId,
  turnId,
  after = -1,
  signal,
  onEvent,
  onActivity,
  onApprovalResolved,
  fetchImpl = fetch,
}) {
  const query = new URLSearchParams({
    sessionId,
    turnId,
    after: String(after),
    [TURN_EVENT_TRANSPORT_QUERY_PARAM]: String(TURN_EVENT_TRANSPORT_VERSION),
  })
  const response = await fetchImpl(`/api/turns/stream?${query}`, { headers: headers(), signal })
  if (!response.ok) await parseResponse(response)
  const reader = response.body?.getReader?.()
  if (!reader) throw streamTruncatedError()
  const decoder = new TextDecoder()
  let buffer = ''
  let terminal = null
  let settled = false
  let chain = Promise.resolve()
  let resolveStream
  let rejectStream
  const done = new Promise((resolve, reject) => {
    resolveStream = resolve
    rejectStream = reject
  })
  const finish = (error, value) => {
    if (settled) return
    settled = true
    try { reader.cancel()?.catch?.(() => {}) } catch { /* stream may already be closed */ }
    if (error) rejectStream(error)
    else resolveStream(value)
  }
  const enqueue = (task) => {
    chain = chain.then(async () => {
      if (settled) return
      await task()
    }).catch((error) => finish(error))
  }
  const pump = async () => {
    try {
      while (!settled) {
        const chunk = await reader.read()
        if (settled) break
        buffer += decoder.decode(chunk.value || new Uint8Array(), { stream: !chunk.done })
        const frames = buffer.split(/\r?\n\r?\n/)
        buffer = frames.pop() || ''
        if (chunk.done && buffer.trim()) {
          frames.push(buffer)
          buffer = ''
        }
        for (const rawFrame of frames) {
          const frame = parseSseFrame(rawFrame)
          if (!frame) continue
          if (frame.eventType === 'turn_activity') {
            const activity = parseTurnActivity(JSON.parse(frame.data))
            enqueue(() => onActivity?.(activity))
            continue
          }
          if (frame.eventType === 'error') {
            const streamError = streamFailureError(frame.data)
            enqueue(() => { throw streamError })
            continue
          }
          if (frame.eventType !== 'turn_event') continue
          const event = parseTurnEventTransportPayload(JSON.parse(frame.data))
          if (event.type === 'approval.resolved' && event.payload?.approvalId) {
            onApprovalResolved?.(String(event.payload.approvalId).trim())
          }
          enqueue(async () => {
            await onEvent?.(event)
            if (TERMINAL_EVENTS.has(event.type)) {
              terminal = event
              finish(null, event)
            } else if (event.type === 'turn.interrupted') {
              finish(streamInterruptedError(event))
            }
          })
        }
        if (chunk.done) break
      }
      enqueue(() => {
        if (!terminal) finish(streamTruncatedError())
      })
    } catch (error) {
      enqueue(() => { throw error })
    }
  }
  void pump()
  return done
}

export function defaultWebSocketFactory(url, protocols) {
  if (typeof window === 'undefined' || typeof window.WebSocket !== 'function') return null
  return new window.WebSocket(url, protocols)
}

function webSocketTimeoutError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function timeoutDelay(value, fallback) {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.max(0, numeric) : fallback
}

export function streamServerTurnEventsWebSocket({
  sessionId,
  turnId,
  after = -1,
  signal,
  onEvent,
  onActivity,
  onApprovalResolved,
  webSocketFactory = defaultWebSocketFactory,
  connectTimeoutMs = DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
  subscribeTimeoutMs = DEFAULT_WEBSOCKET_SUBSCRIBE_TIMEOUT_MS,
}) {
  const token = getAuthToken()
  if (!token || typeof webSocketFactory !== 'function') return Promise.reject(new Error('WebSocket unavailable'))
  const locationValue = globalThis.location
  const protocol = locationValue?.protocol === 'https:' ? 'wss:' : 'ws:'
  const host = locationValue?.host || '127.0.0.1'
  const socket = webSocketFactory(`${protocol}//${host}/api/realtime`, ['gugo.realtime', `bearer.${token}`])
  if (!socket) return Promise.reject(new Error('WebSocket unavailable'))
  return new Promise((resolve, reject) => {
    let settled = false
    let chain = Promise.resolve()
    let connectTimer = null
    let subscribeTimer = null
    const clearConnectTimer = () => {
      if (connectTimer !== null) clearTimeout(connectTimer)
      connectTimer = null
    }
    const clearSubscribeTimer = () => {
      if (subscribeTimer !== null) clearTimeout(subscribeTimer)
      subscribeTimer = null
    }
    const cleanup = () => {
      clearConnectTimer()
      clearSubscribeTimer()
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (error, terminal) => {
      if (settled) return
      settled = true
      cleanup()
      try { socket.close() } catch { /* already closed */ }
      if (error) reject(error)
      else resolve(terminal)
    }
    const onAbort = () => finish(abortError())
    const finishAfterPendingEvents = (error) => {
      chain = chain.then(() => {
        if (!settled) finish(error)
      }).catch(finish)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.addEventListener('open', () => {
      if (settled) return
      clearConnectTimer()
      try {
        socket.send(JSON.stringify(createTurnWebSocketFrame('subscribe.turn', { sessionId, turnId, after })))
      } catch (error) {
        finish(error)
        return
      }
      subscribeTimer = setTimeout(() => finish(webSocketTimeoutError(
        'TURN_WEBSOCKET_SUBSCRIBE_TIMEOUT',
        'WebSocket turn subscription acknowledgement timed out',
      )), timeoutDelay(subscribeTimeoutMs, DEFAULT_WEBSOCKET_SUBSCRIBE_TIMEOUT_MS))
    })
    socket.addEventListener('message', (message) => {
      let frame
      try {
        frame = JSON.parse(String(message.data || '{}'))
      } catch (error) {
        finishAfterPendingEvents(error)
        return
      }
      const validation = validateTurnWebSocketServerFrame(frame)
      if (!validation.ok) {
        const error = new Error(validation.message)
        error.code = validation.code === 'VERSION_MISMATCH'
          ? 'TURN_WEBSOCKET_VERSION_MISMATCH'
          : 'TURN_WEBSOCKET_INVALID_FRAME'
        error.expectedVersion = validation.expectedVersion
        error.receivedVersion = validation.receivedVersion
        finishAfterPendingEvents(error)
        return
      }
      frame = validation.value
      if (frame.type === 'subscribed.turn') {
        if (frame.sessionId === sessionId && frame.turnId === turnId) clearSubscribeTimer()
        return
      }
      if (frame.type === 'error') {
        const code = String(frame.code || 'TURN_WEBSOCKET_ERROR')
        const error = new Error(code)
        error.code = code
        for (const field of [
          'action',
          'status',
          'expectedSequence',
          'actualSequence',
          'retryable',
          'manualRetryable',
          'incompleteReason',
          'nextAction',
          'missingRequirements',
          'taskVerification',
          'attempts',
          'recovery',
          'partialText',
          'artifactIds',
          'deliveryArtifactIds',
          'verifiedLocalFiles',
          'retainedLocalFiles',
          'iterations',
        ]) {
          if (frame[field] !== undefined) error[field] = frame[field]
        }
        finishAfterPendingEvents(error)
        return
      }
      if (frame.type === 'turn.activity') {
        clearSubscribeTimer()
        let activity
        try {
          activity = parseTurnActivity(frame.activity)
        } catch (error) {
          finishAfterPendingEvents(error)
          return
        }
        chain = chain.then(async () => {
          await onActivity?.(activity)
        }).catch(finish)
        return
      }
      if (frame.type !== 'turn.event') return
      clearSubscribeTimer()
      let event
      try {
        event = parseTurnEventTransportPayload(frame)
      } catch (error) {
        finishAfterPendingEvents(error)
        return
      }
      if (event.type === 'approval.resolved' && event.payload?.approvalId) {
        onApprovalResolved?.(String(event.payload.approvalId).trim())
      }
      chain = chain.then(async () => {
        await onEvent?.(event)
        if (TERMINAL_EVENTS.has(event.type)) finish(null, event)
        else if (event.type === 'turn.interrupted') finish(streamInterruptedError(event))
      }).catch(finish)
    })
    socket.addEventListener('error', () => finishAfterPendingEvents(new Error('WebSocket connection failed')))
    socket.addEventListener('close', () => finishAfterPendingEvents(streamTruncatedError()))
    connectTimer = setTimeout(() => finish(webSocketTimeoutError(
      'TURN_WEBSOCKET_CONNECT_TIMEOUT',
      'WebSocket connection timed out',
    )), timeoutDelay(connectTimeoutMs, DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS))
    if (signal?.aborted) onAbort()
  })
}
