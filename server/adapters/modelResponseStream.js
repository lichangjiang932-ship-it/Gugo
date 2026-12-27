import { modelProviderResponseEvents } from './modelNonStreaming.js'
import {
  extractModelContentText,
  normalizeCompatibleFinishReason,
  normalizeCompatibleToolCall,
  stringifyToolArguments,
} from './modelProviderResponse.js'

function notifyObserver(observer) {
  if (typeof observer !== 'function') return
  try { observer() } catch { /* observability must not fail the request */ }
}

// Parser safety bounds, not the model's context or reasoning budget. Only
// internal callers may lower them, e.g. to exercise exact test boundaries.
export const MODEL_STREAM_LIMITS = Object.freeze({
  rawChunkBytes: 16 * 1024 * 1024,
  lineBytes: 16 * 1024 * 1024,
  eventBytes: 16 * 1024 * 1024,
  jsonBodyBytes: 16 * 1024 * 1024,
  streamBytes: 256 * 1024 * 1024,
  chunkCount: 1_000_000,
  lineCount: 4_000_000,
  dataLineCount: 16_384,
  frameCount: 1_000_000,
})

function resolveStreamLimits(overrides) {
  if (!overrides) return MODEL_STREAM_LIMITS
  return Object.fromEntries(Object.entries(MODEL_STREAM_LIMITS).map(([key, limit]) => {
    const lower = overrides[key]
    return [key, Number.isSafeInteger(lower) && lower > 0 ? Math.min(lower, limit) : limit]
  }))
}

function ensureStreamLimit(value, limits, kind) {
  if (value <= limits[kind]) return
  const error = new Error('Model response stream exceeded a local safety limit; no complete result was verified.')
  error.code = 'MODEL_STREAM_LIMIT_EXCEEDED'
  error.type = 'provider_error'
  error.fromUpstream = true
  error.retryable = false
  error.limitKind = kind
  error.limit = limits[kind]
  throw error
}

function checkedStreamChunk(value, limits) {
  if (!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) throw malformedModelStreamFrame()
  ensureStreamLimit(value.byteLength, limits, 'rawChunkBytes')
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value)
}

function createReadBudget(limits) {
  let totalBytes = 0
  let chunks = 0
  return value => {
    const chunk = checkedStreamChunk(value, limits)
    ensureStreamLimit(++chunks, limits, 'chunkCount')
    ensureStreamLimit(totalBytes += chunk.byteLength, limits, 'streamBytes')
    return chunk
  }
}

// Amortized linear copying with a bounded capacity: one-byte chunks cannot
// retain millions of fragment objects or repeatedly copy the unfinished line.
function createByteAccumulator(limits, kind) {
  let storage = new Uint8Array(0)
  let size = 0
  return {
    get size() { return size },
    append(bytes) {
      const nextSize = size + bytes.byteLength
      ensureStreamLimit(nextSize, limits, kind)
      if (nextSize > storage.byteLength) {
        const capacity = Math.min(limits[kind], Math.max(nextSize, storage.byteLength * 2, 1024))
        const expanded = new Uint8Array(capacity)
        expanded.set(storage.subarray(0, size))
        storage = expanded
      }
      storage.set(bytes, size)
      size = nextSize
    },
    take() {
      const result = storage.subarray(0, size)
      size = 0
      return result
    },
  }
}

function disposeStreamReader(reader, reachedEof) {
  // Cancellation closes a reader synchronously; a custom source's cancellation
  // promise may never settle. Cleanup must not delay the original result.
  if (!reachedEof) {
    try { Promise.resolve(reader.cancel?.()).catch(() => {}) } catch { /* best-effort body disposal */ }
  }
  try { reader.releaseLock?.() } catch { /* already released or failed reader */ }
}

function decodeModelUtf8(decoder, bytes) {
  // Never turn invalid upstream bytes into a different model/tool argument.
  try { return decoder.decode(bytes) } catch { throw malformedModelStreamFrame() }
}

async function readBoundedModelJson(response, limits, onFirstByte) {
  const reader = response.body?.getReader()
  if (!reader) {
    if (response.body === null) {
      notifyObserver(onFirstByte)
      return ''
    }
    throw malformedModelStreamFrame()
  }
  const body = createByteAccumulator(limits, 'jsonBodyBytes')
  const readBudget = createReadBudget(limits)
  let reachedEof = false
  let sawFirstChunk = false
  try {
    const length = response.headers?.get?.('content-length')
    if (/^\d+$/.test(length || '')) ensureStreamLimit(Number(length), limits, 'jsonBodyBytes')
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        reachedEof = true
        if (!sawFirstChunk) notifyObserver(onFirstByte)
        return decodeModelUtf8(new TextDecoder('utf-8', { fatal: true }), body.take())
      }
      if (!sawFirstChunk) {
        sawFirstChunk = true
        notifyObserver(onFirstByte)
      }
      body.append(readBudget(value))
    }
  } finally {
    disposeStreamReader(reader, reachedEof)
  }
}

export async function readJsonModelResponseEvents(response, profile, { onFirstByte, providerRequest = null, limits } = {}) {
  const contentType = String(response.headers?.get?.('content-type') || '')
  if (!/\bapplication\/(?:[^;\s]+\+)?json\b/i.test(contentType)) return null

  const text = await readBoundedModelJson(response, resolveStreamLimits(limits), onFirstByte)
  let data
  // Explicit JSON is protocol data, not an arbitrary text-response fallback.
  // A truncated JSON body must not turn partial tool arguments into final text.
  try { data = JSON.parse(text) } catch { throw malformedModelStreamFrame() }
  return [...modelProviderResponseEvents(modelStreamFrame(data).data, profile, { providerRequest })]
}

const READ_BATCH_END = Symbol('model response read batch end')

function createStreamLineReader(limits) {
  // LF is never part of a valid multi-byte UTF-8 sequence. Decode complete
  // raw lines, preserve an initial BOM only as the existing decoder does.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true })
  const partial = createByteAccumulator(limits, 'lineBytes')
  let first = true
  let lineCount = 0
  const decode = bytes => {
    ensureStreamLimit(bytes.byteLength, limits, 'lineBytes')
    ensureStreamLimit(++lineCount, limits, 'lineCount')
    const line = decodeModelUtf8(decoder, bytes)
    if (!first) return line
    first = false
    return line.startsWith('\uFEFF') ? line.slice(1) : line
  }
  return {
    get hasPartialLine() { return partial.size > 0 },
    *push(chunk) {
      let offset = 0
      while (offset < chunk.byteLength) {
        const newline = chunk.indexOf(0x0a, offset)
        const end = newline === -1 ? chunk.byteLength : newline
        const segment = chunk.subarray(offset, end)
        if (newline === -1) {
          partial.append(segment)
          return
        }
        if (partial.size) {
          partial.append(segment)
          yield decode(partial.take())
        } else {
          yield decode(segment)
        }
        offset = end + 1
      }
    },
    *end() {
      if (partial.size) {
        const line = decode(partial.take())
        if (line) yield line
      }
    },
  }
}

/**
 * Decode a model SSE body into complete lines. The final buffered data field
 * is emitted even when a lightweight local server closes without trailing LF.
 */
export async function* readModelSseLines(reader, {
  onFirstByte, onChunk, includeReadBatchBoundaries = false, readChunk, limits,
} = {}) {
  const resolved = resolveStreamLimits(limits)
  const lineReader = createStreamLineReader(resolved)
  const readBudget = createReadBudget(resolved)
  let sawFirstChunk = false
  let reachedEof = false
  try {
    while (true) {
      const { done, value } = await (readChunk ? readChunk() : reader.read())
      if (done) {
        reachedEof = true
        yield* lineReader.end()
      } else {
        if (!sawFirstChunk) {
          sawFirstChunk = true
          notifyObserver(onFirstByte)
        }
        const chunk = readBudget(value)
        if (typeof onChunk === 'function') onChunk(value)
        yield* lineReader.push(chunk)
      }
      if (includeReadBatchBoundaries) yield { type: READ_BATCH_END, partialLine: lineReader.hasPartialLine }
      if (done) return
    }
  } finally {
    // Protocol completion may precede HTTP EOF (e.g. trailing keepalives).
    disposeStreamReader(reader, reachedEof)
  }
}

function malformedModelStreamFrame() {
  const error = new Error('模型流包含无法解析的 JSON 数据帧。')
  error.code = 'MODEL_STREAM_MALFORMED_FRAME'
  error.type = 'provider_error'
  error.fromUpstream = true
  error.retryable = false
  // Malformed bytes are not a verifiable upstream outcome. A tracked request
  // remains unknown; untracked callers still receive this protocol error.
  return error
}

function modelStreamFrame(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) {
    throw malformedModelStreamFrame()
  }
  return { done: false, data }
}

function parseModelStreamPayload(payload) {
  if (payload === '[DONE]') return { done: true, data: null }
  let data
  try { data = JSON.parse(payload) } catch { throw malformedModelStreamFrame() }
  return modelStreamFrame(data)
}

const SSE_IGNORED_BARE_FIELDS = new Set(['event', 'id', 'retry'])

// Scan only new fragments of an unfinished JSON container. JSON.parse stays
// the sole syntax validator. A closed outer container cannot become another
// valid JSON value by appending more data lines. The single-line fast path
// avoids scanning complete gateway frames at all.
function createSseContainerProgress() {
  let started = false
  let nonContainer = false
  let depth = 0
  let inString = false
  let escaped = false
  return value => {
    if (nonContainer) return false
    // Data fields are separated by LF: a prior escape cannot escape the next
    // fragment's first character (invalid JSON is still rejected by parse).
    escaped = false
    for (const char of value) {
      if (!started) {
        if (/\s/u.test(char)) continue
        started = true
        if (char !== '{' && char !== '[') { nonContainer = true; return false }
        depth = 1
      } else if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
      } else if (char === '"') {
        inString = true
      } else if (char === '{' || char === '[') {
        depth += 1
      } else if (char === '}' || char === ']') {
        depth -= 1
        if (depth === 0) return true
      }
    }
    return false
  }
}

/**
 * Stateful SSE/NDJSON frame decoder. Comments/unknown fields are ignored,
 * data fields accumulate joined with LF, and a blank line dispatches.
 * Complete JSON/[DONE] dispatch without waiting for a blank line to support
 * compatible gateways that omit event separators.
 */
export function createModelStreamDecoder({ limits } = {}) {
  const resolved = resolveStreamLimits(limits)
  let dataLines = []
  let dataBytes = 0
  let scanFragment = createSseContainerProgress()
  let lineCount = 0
  let frameCount = 0
  const hasPartialFrame = () => dataLines.length > 0
  const reset = () => {
    dataLines = []
    dataBytes = 0
    scanFragment = createSseContainerProgress()
  }
  const emit = frame => {
    ensureStreamLimit(++frameCount, resolved, 'frameCount')
    return [frame]
  }
  const flush = () => {
    if (!hasPartialFrame()) return []
    const payload = dataLines.join('\n').trim()
    reset()
    return payload ? emit(parseModelStreamPayload(payload)) : []
  }
  const appendData = value => {
    ensureStreamLimit(dataLines.length + 1, resolved, 'dataLineCount')
    dataBytes += Buffer.byteLength(value, 'utf8') + (hasPartialFrame() ? 1 : 0)
    ensureStreamLimit(dataBytes, resolved, 'eventBytes')
    dataLines.push(value)
    if (dataLines.length === 1) {
      const payload = value.trim()
      if (payload === '[DONE]') return flush()
      let parsed
      let complete = false
      try { parsed = JSON.parse(payload); complete = true } catch { /* may be multiline */ }
      if (complete) {
        reset()
        return emit(modelStreamFrame(parsed))
      }
    }
    return scanFragment(value) ? flush() : []
  }
  return {
    get hasPartialFrame() { return hasPartialFrame() },
    push(line) {
      // The optional usage trailer may read from the same line iterator.
      if (line?.type === READ_BATCH_END) return []
      ensureStreamLimit(++lineCount, resolved, 'lineCount')
      const raw = String(line ?? '')
      ensureStreamLimit(Buffer.byteLength(raw, 'utf8'), resolved, 'lineBytes')
      const trimmed = raw.trim()
      if (!trimmed) return flush()
      if (trimmed.startsWith(':')) return []
      const colon = trimmed.indexOf(':')
      const name = (colon === -1 ? trimmed : trimmed.slice(0, colon)).toLowerCase()
      if (name === 'data') {
        const value = colon === -1 ? '' : trimmed.slice(colon + 1)
        return appendData(value.startsWith(' ') ? value.slice(1) : value)
      }
      if (colon === -1 ? SSE_IGNORED_BARE_FIELDS.has(name) : /^[a-z][a-z0-9_-]*$/.test(name)) return []
      ensureStreamLimit(Buffer.byteLength(trimmed, 'utf8'), resolved, 'eventBytes')
      return [...flush(), ...emit(parseModelStreamPayload(trimmed))]
    },
    end: flush,
  }
}

/** Decode a stream of SSE/NDJSON lines into frames, flushing a final event at EOF. */
export async function* readModelStreamFrames(lines, { onReadBatchEnd, limits } = {}) {
  const decoder = createModelStreamDecoder({ limits })
  for await (const line of lines) {
    if (line?.type === READ_BATCH_END) {
      if (onReadBatchEnd) await onReadBatchEnd(line.partialLine || decoder.hasPartialFrame)
    } else yield* decoder.push(line)
  }
  yield* decoder.end()
}

/** Decode one self-contained line; multi-line SSE events need createModelStreamDecoder. */
export function decodeModelStreamLine(line) {
  const decoder = createModelStreamDecoder()
  return [...decoder.push(line), ...decoder.end()][0] || null
}

export function createCompatibleModelStreamState() {
  return {
    itemIndexes: new Map(),
    nextItemIndex: 0,
    sawToolCall: false,
  }
}

function responseItemIndex(data, state, item = {}) {
  const explicit = Number(data?.output_index ?? item?.output_index)
  const key = String(data?.item_id || item?.id || item?.call_id || '')
  if (Number.isInteger(explicit) && explicit >= 0) {
    if (key) state.itemIndexes.set(key, explicit)
    state.nextItemIndex = Math.max(state.nextItemIndex, explicit + 1)
    return explicit
  }
  if (key && state.itemIndexes.has(key)) return state.itemIndexes.get(key)
  const next = state.nextItemIndex++
  if (key) state.itemIndexes.set(key, next)
  return next
}

function toolDelta(call, index, argumentsMode = 'append') {
  const normalized = normalizeCompatibleToolCall(call, index)
  return {
    index,
    id: call?.call_id || call?.id || '',
    name: normalized.function.name,
    arguments: normalized.function.arguments,
    argumentsMode,
  }
}

export function normalizeCompatibleModelStreamPayload(data, state = createCompatibleModelStreamState()) {
  const frame = {
    text: '',
    reasoning: '',
    toolCallDeltas: [],
    finishReason: null,
    terminal: false,
  }
  if (!data || typeof data !== 'object') return frame

  const eventType = String(data.type || '')
  if (eventType === 'response.output_text.delta') frame.text = extractModelContentText(data.delta)
  if (eventType === 'response.reasoning_text.delta' || eventType === 'response.reasoning_summary_text.delta') {
    frame.reasoning = extractModelContentText(data.delta)
  }
  if (eventType === 'response.output_item.added' || eventType === 'response.output_item.done') {
    const item = data.item || {}
    if (item.type === 'function_call') {
      const index = responseItemIndex(data, state, item)
      frame.toolCallDeltas.push(toolDelta(item, index, 'replace'))
      state.sawToolCall = true
    }
  }
  if (eventType === 'response.function_call_arguments.delta' || eventType === 'response.function_call_arguments.done') {
    const index = responseItemIndex(data, state, { id: data.item_id })
    const argumentsValue = data.arguments ?? data.delta ?? ''
    frame.toolCallDeltas.push({
      index,
      id: '',
      name: '',
      arguments: stringifyToolArguments(argumentsValue),
      argumentsMode: eventType.endsWith('.done') ? 'replace' : 'append',
    })
    state.sawToolCall = true
  }
  if (eventType === 'response.completed' || eventType === 'response.failed' || eventType === 'response.incomplete') {
    frame.terminal = true
    frame.finishReason = normalizeCompatibleFinishReason(
      data.response?.incomplete_details?.reason || data.response?.status || eventType.slice('response.'.length),
      state.sawToolCall,
    )
  }

  const choice = data?.choices?.[0]
  if (choice) {
    const delta = choice.delta || choice.message || {}
    frame.text ||= extractModelContentText(delta.content)
      || extractModelContentText(choice.text)
      || extractModelContentText(choice.message?.content)
    frame.reasoning ||= delta.reasoning_content || delta.reasoning || delta.thinking || ''
    const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const call of calls) {
      const index = Number.isInteger(call.index) ? call.index : 0
      frame.toolCallDeltas.push(toolDelta(call, index, choice.message ? 'replace' : 'append'))
      state.sawToolCall = true
    }
    if (delta.function_call) {
      frame.toolCallDeltas.push(toolDelta(delta.function_call, 0, choice.message ? 'replace' : 'append'))
      state.sawToolCall = true
    }
    if (choice.finish_reason) {
      frame.finishReason = normalizeCompatibleFinishReason(choice.finish_reason, state.sawToolCall)
      frame.terminal = true
    }
  } else if (!eventType.startsWith('response.')) {
    frame.text = extractModelContentText(data?.message?.content)
      || extractModelContentText(data?.content)
      || extractModelContentText(data?.token)
      || extractModelContentText(data?.text)
      || extractModelContentText(data?.response)
    frame.reasoning = data?.message?.thinking
      || data?.message?.reasoning
      || data?.reasoning_content
      || data?.reasoning
      || data?.thinking
      || ''
    const calls = Array.isArray(data?.message?.tool_calls)
      ? data.message.tool_calls
      : Array.isArray(data?.tool_calls) ? data.tool_calls : []
    for (const [index, call] of calls.entries()) {
      frame.toolCallDeltas.push(toolDelta(call, index, 'replace'))
      state.sawToolCall = true
    }
    if (data?.message?.function_call || data?.function_call) {
      frame.toolCallDeltas.push(toolDelta(data.message?.function_call || data.function_call, 0, 'replace'))
      state.sawToolCall = true
    }
    if (data.done === true) {
      frame.terminal = true
      frame.finishReason = normalizeCompatibleFinishReason(data.done_reason || data.stop_reason, state.sawToolCall)
    }
  }

  return frame
}
