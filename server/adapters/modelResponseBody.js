const MAX_BODY_BYTES = 16 * 1024 * 1024
const MAX_BODY_CHUNKS = 1_000_000

function declaredJson(response) {
  return /\bapplication\/(?:[^;\s]+\+)?json\b/iu.test(String(response?.headers?.get?.('content-type') || ''))
}

function responseProtocolError(code, message) {
  return Object.assign(new Error(message), { code, type: 'provider_error', fromUpstream: true, retryable: false })
}

function malformedJson() {
  return responseProtocolError('MODEL_STREAM_MALFORMED_FRAME', 'Model response contained invalid declared JSON; no complete result was verified.')
}

function oversizedBody() {
  return responseProtocolError('MODEL_STREAM_LIMIT_EXCEEDED', 'Model response exceeded a local body safety limit; no complete result was verified.')
}

/** Bound non-streaming response consumption before constructing a text body. */
export async function readModelResponseText(response) {
  const reader = response?.body?.getReader?.()
  if (!reader) {
    // Legacy test/provider wrappers may expose text() without a reader.
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw oversizedBody()
    return text
  }
  let buffer = new Uint8Array(0)
  let size = 0
  let chunks = 0
  let ended = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) { ended = true; break }
      if (!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) throw malformedJson()
      const bytes = ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : new Uint8Array(value)
      const nextSize = size + bytes.byteLength
      if (++chunks > MAX_BODY_CHUNKS || nextSize > MAX_BODY_BYTES) throw oversizedBody()
      if (nextSize > buffer.byteLength) {
        const expanded = new Uint8Array(Math.min(MAX_BODY_BYTES, Math.max(nextSize, buffer.byteLength * 2, 1024)))
        expanded.set(buffer.subarray(0, size))
        buffer = expanded
      }
      buffer.set(bytes, size)
      size = nextSize
    }
    try { return new TextDecoder('utf-8', { fatal: declaredJson(response) }).decode(buffer.subarray(0, size)) }
    catch { throw malformedJson() }
  } finally {
    // An unresponsive provider's cancel promise must not hold the failure.
    if (!ended) try { Promise.resolve(reader.cancel?.()).catch(() => {}) } catch { /* best effort */ }
    try { reader.releaseLock?.() } catch { /* best effort */ }
  }
}

/** A declared JSON protocol error must never be promoted to generated text. */
export function parseModelResponseBody(text, response) {
  const json = declaredJson(response)
  let data
  try { data = text ? JSON.parse(text) : null }
  catch {
    if (json) throw malformedJson()
    return { raw: text }
  }
  if (json && (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0)) {
    throw malformedJson()
  }
  return data
}
