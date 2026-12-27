// Connection lifecycle adapted from xmanrui/dsh-im (MIT), commit
// 6494e8c24a89b84d7d62b2b555b17cece077512b, src/channels/feishu/feishu-runtime.mjs.
// The original copyright and MIT terms are retained in THIRD_PARTY_NOTICES.md.
// Gugo owns authorization, delivery, bounded reconnects and outbound policy.

import https from 'node:https'
import { fetchSafeOutbound, isPureLocalModeEnabled, resolvePublicHost, pinnedLookup } from '../../utils/outboundNetworkGuard.js'
import { messageEventIdentity } from './bridgeEventIdentity.js'
import { isFeishuDirectMessage } from './bridgeDirectMessage.js'

const CONNECT_TIMEOUT_MS = 20_000
const HEALTH_POLL_MS = 2_000
const RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 30_000, 60_000]
const SAFE_LOGGER = Object.freeze({ error() {}, warn() {}, info() {}, debug() {}, trace() {} })

const clean = (value) => typeof value === 'string' ? value.trim() : ''

export function feishuDomain(config = {}) {
  const isLark = config.domain === 'lark'
  return {
    origin: isLark ? 'https://open.larksuite.com' : 'https://open.feishu.cn',
    sdkDomain: isLark ? 'Lark' : 'Feishu',
    domainSuffix: isLark ? 'larksuite.com' : 'feishu.cn',
  }
}

function bridgeError(code, message) {
  return Object.assign(new Error(message), { code })
}

function socketError() {
  // SDK errors can include an app secret, token or the signed socket URL.
  return bridgeError('FEISHU_WEBSOCKET_FAILED', 'Feishu long connection failed')
}

function stoppedError() {
  return bridgeError('FEISHU_WEBSOCKET_STOPPED', 'Feishu long connection stopped')
}

function ensureActive(signal) {
  if (signal.aborted) throw stoppedError()
  if (isPureLocalModeEnabled()) {
    throw bridgeError('OUTBOUND_PURE_LOCAL_DENIED', 'Public outbound network access is disabled by pure-local mode')
  }
}

function parseEventContent(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  try { return JSON.parse(value || '{}') || {} } catch { return {} }
}

// The official EventDispatcher passes the event's fields, not the HTTP
// webhook envelope. Only user-authored messages with stable IDs are accepted.
export function normalizeFeishuSocketEvent(event, integrationId) {
  const message = event?.message
  const sender = event?.sender
  const senderId = clean(sender?.sender_id?.open_id)
  const chatId = clean(message?.chat_id)
  const { messageId, eventId } = messageEventIdentity(message?.message_id)
  const chatType = clean(message?.chat_type)
  if (sender?.sender_type !== 'user' || !senderId || !chatId || !messageId) return null
  if (!['p2p', 'group'].includes(chatType)) return null
  const content = parseEventContent(message.content)
  const type = clean(message.message_type)
  const attachments = []
  if (type === 'image' && clean(content.image_key)) {
    attachments.push({ type: 'image', platformRef: clean(content.image_key), mimeType: 'image/jpeg' })
  }
  if (type === 'file' && clean(content.file_key)) {
    attachments.push({ type: 'file', platformRef: clean(content.file_key), filename: clean(content.file_name) })
  }
  const text = type === 'text' ? clean(content.text) : ''
  if (!text && !attachments.length) return null
  return {
    integrationId, provider: 'feishu', chatId, externalUserId: senderId,
    senderName: senderId, text, isGroup: !isFeishuDirectMessage(event), messageId, eventId, attachments,
  }
}

function allowedSocketHost(hostname, domainSuffix) {
  const host = String(hostname || '').toLowerCase()
  return host === domainSuffix || host.endsWith('.' + domainSuffix)
}

function validateSocketUrl(value, domainSuffix) {
  let url
  try { url = new URL(value) } catch { throw socketError() }
  if (url.protocol !== 'wss:' || url.username || url.password || (url.port && url.port !== '443')
      || !allowedSocketHost(url.hostname, domainSuffix)) throw socketError()
  return url
}

// Discovery must use Gugo's hardened DNS/redirect policy, not the SDK's
// default axios transport. Also validate the provider's returned WSS address.
function createGuardedHttp({ scope, domain, fetchImpl, lookup }) {
  return {
    async request(config) {
      ensureActive(scope.signal)
      const url = new URL(config?.url)
      if (url.origin !== domain.origin || url.pathname !== '/callback/ws/endpoint'
          || clean(config?.method).toLowerCase() !== 'post') throw socketError()
      const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(15_000)])
      const response = await fetchSafeOutbound(url.href, {
        method: 'POST',
        headers: { ...config.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(config.data),
        signal,
      }, { fetchImpl, lookup, allowLocal: false, maxRedirects: 0 })
      if (!response.ok) throw socketError()
      const result = await response.json()
      ensureActive(scope.signal)
      if (result?.code === 0) validateSocketUrl(result?.data?.URL, domain.domainSuffix)
      return result
    },
  }
}

// DNS is pinned for each socket dial, including reconnect. Scope destruction
// cancels pending TLS sockets; stale attempts cannot initiate another dial.
function createGuardedAgent({ scope, domain, lookup }) {
  return new https.Agent({
    keepAlive: false,
    lookup(hostname, options, callback) {
      Promise.resolve().then(async () => {
        ensureActive(scope.signal)
        if (!allowedSocketHost(hostname, domain.domainSuffix)) throw socketError()
        const { lockedIp } = await resolvePublicHost(hostname, { lookup, allowLocal: false })
        ensureActive(scope.signal)
        pinnedLookup(lockedIp)(hostname, options, callback)
      }).catch(() => callback(socketError()))
    },
  })
}

function deadline(ms, signal) {
  const timerScope = new AbortController()
  let timer
  const promise = new Promise((_, reject) => {
    const abort = () => { clearTimeout(timer); reject(stoppedError()) }
    timer = setTimeout(() => reject(socketError()), ms)
    signal.addEventListener('abort', abort, { once: true, signal: timerScope.signal })
    if (signal.aborted) abort()
  })
  return {
    promise,
    clear() { clearTimeout(timer); timerScope.abort() },
  }
}

function closeAttempt(attempt) {
  if (!attempt) return
  attempt.scope.abort()
  // The pinned SDK's close() does not own a socket still handshaking. Abort
  // endpoint discovery and destroy this attempt's HTTPS agent as well.
  try { attempt.client?.close({ force: true }) } catch { /* best effort */ }
  try { attempt.agent?.destroy() } catch { /* best effort */ }
  clearInterval(attempt.monitor)
}

function createReadyWaiter() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  // The constructor/start path can fail before Promise.race attaches.
  void promise.catch(() => {})
  return { promise, resolve, reject }
}

export function createFeishuSocketTransport({
  integration, appId, appSecret, onMessage, onStatus = () => {},
  sdkLoader = () => import('@larksuiteoapi/node-sdk'),
  fetchImpl = fetch, lookup, connectTimeoutMs = CONNECT_TIMEOUT_MS,
  healthPollMs = HEALTH_POLL_MS, retryDelaysMs = RETRY_DELAYS_MS,
} = {}) {
  const domain = feishuDomain(integration?.config)
  let status = { status: 'stopped', error: null }
  let running = false
  let active = null
  let startup = null
  let generation = 0
  let retryTimer
  let retries = 0

  const isCurrent = (attempt) => running && active === attempt && !attempt.scope.signal.aborted
  function publish(state, error = null) {
    status = { status: state, error }
    try { onStatus({ ...status }) } catch { /* status observer cannot break intake */ }
  }
  function stopAttempt(attempt) {
    if (active === attempt) active = null
    closeAttempt(attempt)
  }
  function stop() {
    running = false
    generation += 1
    clearTimeout(retryTimer)
    startup = null
    stopAttempt(active)
    publish('stopped')
  }
  function onEvent(attempt, event) {
    if (!isCurrent(attempt) || isPureLocalModeEnabled()) return
    const normalized = normalizeFeishuSocketEvent(event, integration?.id)
    if (!normalized) return
    // Return the intake promise: Gugo records durable inbound identity before
    // work starts, while the provider's SDK owns acknowledgment/retries.
    return Promise.resolve().then(() => {
      if (isCurrent(attempt)) return onMessage?.(normalized)
    }).then(() => undefined).catch(() => {
      // A failed durable intake must NACK so the provider can retry. The SDK
      // receives no raw errors, user content, credentials or internal receipts.
      throw bridgeError('FEISHU_INTAKE_FAILED', 'Feishu inbound message was not recorded')
    })
  }
  function scheduleReconnect(attempt) {
    if (!isCurrent(attempt)) return
    stopAttempt(attempt)
    publish('reconnecting')
    if (retries >= retryDelaysMs.length) {
      running = false
      publish('error', 'Feishu long connection reconnect attempts exhausted')
      return
    }
    const epoch = generation
    retryTimer = setTimeout(() => {
      if (!running || generation !== epoch) return
      const next = createAttempt()
      void connect(next).catch(() => {
        if (isCurrent(next)) scheduleReconnect(next)
      })
    }, retryDelaysMs[retries++])
    retryTimer.unref?.()
  }
  function createAttempt() {
    const attempt = { scope: new AbortController(), client: null, agent: null, monitor: null }
    active = attempt
    return attempt
  }
  function clientOptions(sdk, attempt, ready) {
    function onReady() {
      if (!isCurrent(attempt)) return
      retries = 0
      publish('connected')
      ready.resolve()
    }
    return {
      appId, appSecret, domain: sdk.Domain[domain.sdkDomain],
      logger: SAFE_LOGGER, loggerLevel: sdk.LoggerLevel?.error,
      agent: attempt.agent,
      httpInstance: createGuardedHttp({ scope: attempt.scope, domain, fetchImpl, lookup }),
      // Gugo owns reconnects rather than the SDK's detached retry loop,
      // ensuring a stop/replace always fences both callbacks and network.
      autoReconnect: false,
      wsConfig: { pingTimeout: 15 },
      onReady,
      onError: () => {
        if (isCurrent(attempt)) ready.reject(socketError())
      },
    }
  }
  async function connect(attempt) {
    const signal = attempt.scope.signal
    ensureActive(signal)
    const ready = createReadyWaiter()
    const limit = deadline(connectTimeoutMs, signal)
    try {
      const sdk = await Promise.race([sdkLoader(), limit.promise])
      ensureActive(signal)
      if (!isCurrent(attempt)) throw stoppedError()
      attempt.agent = createGuardedAgent({ scope: attempt.scope, domain, lookup })
      const dispatcher = new sdk.EventDispatcher({ logger: SAFE_LOGGER, loggerLevel: sdk.LoggerLevel?.error })
        .register({ 'im.message.receive_v1': (event) => onEvent(attempt, event) })
      attempt.client = new sdk.WSClient(clientOptions(sdk, attempt, ready))
      await Promise.race([
        Promise.all([Promise.resolve().then(() => attempt.client.start({ eventDispatcher: dispatcher })), ready.promise]),
        limit.promise,
      ])
      ensureActive(signal)
      if (!isCurrent(attempt)) throw stoppedError()
      attempt.monitor = setInterval(() => {
        if (!isCurrent(attempt)) return
        let state
        try { state = attempt.client.getConnectionStatus().state } catch { state = 'failed' }
        if (state !== 'connected' || isPureLocalModeEnabled()) scheduleReconnect(attempt)
      }, healthPollMs)
      attempt.monitor.unref?.()
    } finally {
      limit.clear()
    }
  }
  function start() {
    if (startup) return startup
    if (running) return Promise.resolve()
    running = true
    generation += 1
    retries = 0
    publish('connecting')
    const attempt = createAttempt()
    let starting
    starting = connect(attempt).catch(() => {
      if (!isCurrent(attempt)) throw stoppedError()
      running = false
      stopAttempt(attempt)
      const error = isPureLocalModeEnabled()
        ? bridgeError('OUTBOUND_PURE_LOCAL_DENIED', 'Public outbound network access is disabled by pure-local mode')
        : socketError()
      publish('error', error.message)
      throw error
    }).finally(() => { if (startup === starting) startup = null })
    startup = starting
    return startup
  }
  return { start, stop, getStatus: () => ({ ...status }) }
}
