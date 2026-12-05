'use strict'

const GUGO_CONTRACT_VERSION = 1
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000
const TERMINAL_EVENT_TYPES = new Set([
  'turn.completed',
  'turn.blocked',
  'turn.paused',
  'turn.cancelled',
  'turn.failed',
  'turn.interrupted',
])

function normalizeServerUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || '').trim())
  } catch {
    const err = new Error('gugo.serverUrl must be a valid absolute http or https URL.')
    err.code = 'GUGO_VSCODE_URL_INVALID'
    throw err
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    const err = new Error('gugo.serverUrl must use http or https without embedded credentials.')
    err.code = 'GUGO_VSCODE_URL_INVALID'
    throw err
  }
  parsed.pathname = parsed.pathname.replace(/\/?$/u, '/')
  return parsed
}

function buildEndpoint(baseUrl, pathname, search = null) {
  const url = new URL(pathname.replace(/^\//u, ''), baseUrl)
  if (search) {
    for (const [key, value] of Object.entries(search)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
    }
  }
  return url.toString()
}

function parseSseFrame(rawFrame) {
  let type = 'message'
  const dataLines = []
  for (const line of String(rawFrame || '').split(/\r?\n/u)) {
    if (line.startsWith('event:')) type = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  return dataLines.length > 0 ? { type, data: dataLines.join('\n') } : null
}

async function readBoundedText(response) {
  const declared = Number(response?.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    throw Object.assign(new Error('Gugo response exceeded 8 MiB limit.'), { code: 'GUGO_VSCODE_RESPONSE_TOO_LARGE' })
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw Object.assign(new Error('Gugo response exceeded 8 MiB limit.'), { code: 'GUGO_VSCODE_RESPONSE_TOO_LARGE' })
  }
  return text
}

function createGugoIdeClient({
  serverUrl = 'http://127.0.0.1:5173',
  accessToken = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const baseUrl = normalizeServerUrl(serverUrl)
  const token = String(accessToken || '').trim()
  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('fetch implementation is unavailable.'), { code: 'GUGO_VSCODE_FETCH_UNAVAILABLE' })
  }

  const headersFor = (hasBody = false, accept = 'application/json') => ({
    Accept: accept,
    'X-Gugo-SDK-Contract': String(GUGO_CONTRACT_VERSION),
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  })

  async function requestJson(pathname, { method = 'GET', body, search, signal } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('Gugo request timed out.')), timeoutMs)
    const onAbort = () => controller.abort(signal.reason)
    signal?.addEventListener?.('abort', onAbort, { once: true })
    try {
      const response = await fetchImpl(buildEndpoint(baseUrl, pathname, search), {
        method,
        headers: headersFor(body !== undefined),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      })
      const raw = await readBoundedText(response)
      let parsed = null
      try { parsed = raw ? JSON.parse(raw) : {} } catch { parsed = null }
      if (!response.ok) {
        const message = parsed?.error?.message || (typeof parsed?.error === 'string' ? parsed.error : `HTTP ${response.status}`)
        throw Object.assign(new Error(message), {
          code: parsed?.error?.code || parsed?.code || `HTTP_${response.status}`,
          status: response.status,
        })
      }
      return parsed || {}
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  return {
    baseUrl: baseUrl.toString(),
    async health({ signal } = {}) {
      return requestJson('/api/health', { signal })
    },
    async startTurn({ sessionId, content, workspacePath = '', intentMode = 'auto' }, { signal } = {}) {
      const trimmed = String(content || '').trim()
      if (!trimmed) throw Object.assign(new Error('Prompt content is required.'), { code: 'GUGO_VSCODE_INPUT_INVALID' })
      const body = {
        sessionId: String(sessionId || '').trim(),
        content: trimmed,
        intentMode,
        ...(workspacePath ? { workspacePath } : {}),
      }
      const data = await requestJson('/api/turns/run', { method: 'POST', body, signal })
      const turnId = data?.turn?.id || data?.turn?.turnId
      if (!turnId) throw Object.assign(new Error('Gugo did not return a turn id.'), { code: 'GUGO_VSCODE_RESPONSE_INVALID' })
      return { turnId, turn: data.turn }
    },
    async streamTurn({ sessionId, turnId, after = -1, signal, onEvent, onActivity } = {}) {
      const response = await fetchImpl(buildEndpoint(baseUrl, '/api/turns/stream', {
        sessionId,
        turnId,
        after,
        turnEventVersion: GUGO_CONTRACT_VERSION,
      }), {
        method: 'GET',
        headers: headersFor(false, 'text/event-stream'),
        signal,
      })
      if (!response.ok) {
        const raw = await readBoundedText(response)
        throw Object.assign(new Error(raw || `HTTP ${response.status}`), {
          code: `HTTP_${response.status}`,
          status: response.status,
        })
      }
      const reader = response.body?.getReader?.()
      if (!reader) throw Object.assign(new Error('SSE stream body is unavailable.'), { code: 'GUGO_VSCODE_STREAM_UNAVAILABLE' })
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      while (true) {
        const { done, value } = await reader.read()
        if (value) buffer += decoder.decode(value, { stream: !done })
        const frames = buffer.split(/\r?\n\r?\n/u)
        buffer = frames.pop() || ''
        for (const rawFrame of frames) {
          const frame = parseSseFrame(rawFrame)
          if (!frame) continue
          if (frame.type === 'turn_activity') {
            try { await onActivity?.(JSON.parse(frame.data)) } catch { /* ignore malformed advisory */ }
            continue
          }
          if (frame.type !== 'turn_event') continue
          const envelope = JSON.parse(frame.data)
          const event = envelope?.event || envelope
          await onEvent?.(event)
          if (TERMINAL_EVENT_TYPES.has(event?.type)) return event
        }
        if (done) break
      }
      throw Object.assign(new Error('Turn stream ended before terminal event.'), { code: 'GUGO_VSCODE_STREAM_TRUNCATED' })
    },
    async cancelTurn({ sessionId, turnId, signal } = {}) {
      return requestJson(`/api/turns/${encodeURIComponent(String(turnId))}/cancel`, {
        method: 'POST',
        body: { sessionId },
        signal,
      })
    },
    async listApprovals({ status = 'pending', limit = 50, signal } = {}) {
      return requestJson('/api/approvals', {
        method: 'GET',
        search: { status, limit },
        signal,
      })
    },
    async decideApproval({ approvalId, decision, args = null, remember = false, signal } = {}) {
      const safeId = String(approvalId || '').trim()
      const safeDecision = String(decision || '').trim()
      if (!safeId || !['approve', 'deny', 'edit'].includes(safeDecision)) {
        throw Object.assign(
          new Error('approvalId and decision (approve|deny|edit) are required.'),
          { code: 'GUGO_VSCODE_INPUT_INVALID' },
        )
      }
      return requestJson(`/api/approvals/${encodeURIComponent(safeId)}/decide`, {
        method: 'POST',
        body: {
          decision: safeDecision,
          remember: remember === true,
          ...(safeDecision === 'edit' && args ? { args } : {}),
        },
        signal,
      })
    },
  }
}

module.exports = {
  GUGO_CONTRACT_VERSION,
  TERMINAL_EVENT_TYPES,
  createGugoIdeClient,
  normalizeServerUrl,
  parseSseFrame,
}
