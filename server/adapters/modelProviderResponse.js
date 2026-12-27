import {
  getNativeProviderRequestAdapter,
  isNativeProviderKind,
  NATIVE_PROVIDER_KINDS,
  parseNativeProviderResponse,
} from './nativeModelProviders.js'
import { normalizeCacheReadUsage, normalizeModelUsage, normalizeOptionalUsageNumber } from '../../shared/modelUsage.js'
import { createEmptyModelResponseError } from './sseLifecycle.js'
import { getProviderReplayContext } from './providerReplayState.js'
import { normalizeModelProviderStopDiagnostic } from '../../shared/modelProviderStopDiagnostic.js'
import { redactModelConfigSecrets } from './modelProxyErrors.js'
import { contextOverflowFromProviderPayload, isParsedContextOverflow, providerFailureUsage, recordProviderErrorGeneration } from './modelContextOverflow.js'

export function stripEmbeddedReasoning(value) {
  const text = String(value || '')
  if (!text) return ''
  const closingTag = '</think>'
  const closeAt = text.toLowerCase().lastIndexOf(closingTag)
  if (closeAt >= 0) {
    const answer = text.slice(closeAt + closingTag.length).trimStart()
    if (answer) return answer
  }
  return text
}

export function extractModelContentText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map((item) => extractModelContentText(item)).filter(Boolean).join('')
  }
  if (!value || typeof value !== 'object') return ''
  if (typeof value.text === 'string') return value.text
  if (typeof value.value === 'string') return value.value
  if (typeof value.content === 'string' || Array.isArray(value.content)) {
    return extractModelContentText(value.content)
  }
  if (typeof value.output_text === 'string') return value.output_text
  if (value.message && typeof value.message === 'object') return extractModelContentText(value.message)
  return ''
}

export function stringifyToolArguments(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  const seen = new WeakSet()
  try {
    return JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return String(item)
      if (item && typeof item === 'object') {
        if (seen.has(item)) return '[Circular]'
        seen.add(item)
      }
      return item
    })
  } catch {
    return '{}'
  }
}

export function normalizeCompatibleToolCall(call, index = 0) {
  const fn = call?.function && typeof call.function === 'object' ? call.function : call || {}
  const name = String(fn.name || call?.name || '')
  const id = String(call?.call_id || call?.id || `call-${index}-${name || 'tool'}`)
  return {
    id,
    type: 'function',
    function: {
      name,
      arguments: stringifyToolArguments(fn.arguments ?? call?.arguments),
    },
  }
}

export function extractCompatibleToolCalls(data) {
  const calls = []
  const message = data?.choices?.[0]?.message
  const append = (items) => {
    if (!Array.isArray(items)) return
    for (const item of items) calls.push(item)
  }
  append(message?.tool_calls)
  if (message?.function_call) calls.push(message.function_call)
  append(data?.message?.tool_calls)
  if (data?.message?.function_call) calls.push(data.message.function_call)
  append(data?.tool_calls)
  for (const item of Array.isArray(data?.output) ? data.output : []) {
    if (item?.type === 'function_call') calls.push(item)
  }
  return calls.map(normalizeCompatibleToolCall)
}

/**
 * Some OpenAI-compatible servers report request failures inside an HTTP 200
 * JSON/SSE payload. Surface that upstream error instead of later misreporting
 * the response as an empty successful completion.
 */
export function extractModelResponseError(data) {
  if (!data || typeof data !== 'object') return null
  const contextError = contextOverflowFromProviderPayload(data)
  if (contextError) return contextError
  const raw = data.error ?? (data.type === 'error' ? data : null)
  if (!raw) return null
  const detail = raw && typeof raw === 'object' ? raw : {}
  const message = typeof raw === 'string'
    ? raw
    : detail.message || detail.error?.message || data.message || 'Model provider returned an error.'
  const error = new Error(String(message))
  error.code = detail.code || data.code || 'MODEL_UPSTREAM_ERROR'
  error.type = detail.type || data.type || ''
  const status = Number(detail.status ?? detail.status_code ?? data.status ?? data.status_code)
  if (Number.isFinite(status) && status >= 400) error.status = status
  error.fromUpstream = true
  const usage = providerFailureUsage(data)
  if (usage) error.usage = usage
  recordProviderErrorGeneration(error, data, usage)
  return error
}

/** HTTP status comes only from the response, never an error payload's code. */
export function modelHttpResponseError(data, response, text = '') {
  const error = extractModelResponseError(data) || new Error(
    data?.message || text.slice(0, 240) || response.statusText,
  )
  if (!isParsedContextOverflow(error)) {
    // Preserve the HTTP contract's absent upstream code. Synthesizing the SSE
    // fallback here masks existing bounded diagnostics such as MODEL_NOT_LOADED.
    error.code = data?.error?.code || data?.code || ''
    error.type = data?.error?.type || data?.type || ''
  }
  error.status = response.status
  error.fromUpstream = true
  error.retryAfter = response.headers?.get?.('retry-after') ?? null
  // Non-JSON HTTP failures use a synthetic raw-only body, not parsed generated
  // output. Structured envelopes (even without an error wrapper) can carry
  // real output evidence and must not become pre-generation rejection receipts.
  if (!(typeof data?.raw === 'string' && Object.keys(data).length === 1)) {
    recordProviderErrorGeneration(error, data, providerFailureUsage(data))
  }
  return error
}

/**
 * OpenAI-compatible servers agree on the request shape more often than they
 * agree on the response shape. Keep every text extraction path here so model
 * diagnostics, background jobs and chat all interpret a provider identically.
 */
export function extractModelResponseText(data) {
  const message = data?.choices?.[0]?.message
  const candidates = [
    message?.content,
    message?.text,
    data?.choices?.[0]?.text,
    data?.message?.content,
    data?.message?.text,
    data?.output_text,
    data?.output?.text,
    data?.output,
    data?.content,
    data?.response,
    data?.generated_text,
    data?.answer,
    data?.result,
    data?.raw,
    data?.token,
  ]
  for (const candidate of candidates) {
    const text = extractModelContentText(candidate)
    if (text) return text
  }
  return ''
}

export function parseOpenAICompatibleResponse(data) {
  const responseError = extractModelResponseError(data)
  if (responseError) throw responseError
  const reply = extractModelResponseText(data)
  if (!reply) throw createEmptyModelResponseError()
  return stripEmbeddedReasoning(reply)
}

export function extractUsage(data) {
  const usageSource = data?.usage ?? data?.response?.usage
  const usage = usageSource && typeof usageSource === 'object' ? usageSource : null
  const promptTokens = normalizeOptionalUsageNumber(
    usage?.prompt_tokens ?? usage?.input_tokens ?? data?.prompt_eval_count,
  )
  if (promptTokens === null) return null
  const completionTokens = normalizeOptionalUsageNumber(
    usage?.completion_tokens ?? usage?.output_tokens ?? data?.eval_count,
  ) ?? 0
  const cacheHitTokens = normalizeOptionalUsageNumber(
    usage?.prompt_cache_hit_tokens
      ?? usage?.prompt_tokens_details?.cached_tokens
      ?? usage?.input_tokens_details?.cached_tokens
  )
  const totalTokens = normalizeOptionalUsageNumber(usage?.total_tokens)
    ?? promptTokens + completionTokens
  const cacheReadUsage = normalizeCacheReadUsage({
    promptTokens,
    cacheHitTokens,
    cacheMissTokens: usage?.prompt_cache_miss_tokens,
  })
  const writes = normalizeOptionalUsageNumber(
    usage?.prompt_tokens_details?.cache_write_tokens ?? usage?.input_tokens_details?.cache_write_tokens,
  )
  const cacheCreationTokens = writes !== null && writes <= (cacheReadUsage.cacheMissTokens ?? promptTokens)
    ? Math.floor(writes) : null
  const uncachedInputTokens = cacheCreationTokens !== null && cacheReadUsage.cacheMissTokens !== undefined
    ? cacheReadUsage.cacheMissTokens - cacheCreationTokens : null
  return normalizeModelUsage({
    promptTokens,
    completionTokens,
    reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.reasoning_tokens,
    totalTokens,
    ...cacheReadUsage,
    ...(cacheCreationTokens !== null ? { cacheCreationTokens } : {}),
    ...(uncachedInputTokens !== null ? { uncachedInputTokens } : {}),
  })
}

function publicCompatibleDiagnosticText(value, depth = 0) {
  if (depth > 4) return ''
  if (typeof value === 'string') return value.length <= 128_000 ? value : ''
  if (Array.isArray(value)) {
    return value.slice(0, 32).map((item) => publicCompatibleDiagnosticText(item, depth + 1)).join('')
  }
  if (!value || typeof value !== 'object' || value.thought === true
    || (value.type && !['text', 'output_text', 'refusal', 'message'].includes(value.type))
    || (value.role && value.role !== 'assistant')) return ''
  return publicCompatibleDiagnosticText(value.refusal ?? value.text ?? value.content, depth + 1)
}

function compatibleStopDiagnostic(data, providerRequest) {
  const message = data?.choices?.[0]?.message
  const candidates = [
    message?.refusal, message?.content, message?.text, data?.choices?.[0]?.text,
    data?.message?.refusal, data?.message?.content, data?.message?.text,
    data?.output_text, data?.output, data?.response?.output, data?.content,
  ]
  const headers = Object.fromEntries(new Headers(providerRequest?.init?.headers || {}).entries())
  const apiKey = String(headers.authorization || '').replace(/^(?:Bearer|Basic)\s+/iu, '')
  for (const candidate of candidates) {
    // Request-bound secrets must be removed before clipping; otherwise a key
    // crossing the length boundary could survive as an unmatchable fragment.
    const text = redactModelConfigSecrets(publicCompatibleDiagnosticText(candidate), { apiKey, headers })
    const diagnostic = normalizeModelProviderStopDiagnostic(text)
    if (diagnostic) return diagnostic
  }
  return ''
}

export function normalizeCompatibleFinishReason(value, hasToolCalls = false, { response, providerRequest } = {}) {
  const raw = Array.from(String(value ?? ''), (character) => {
    const code = character.charCodeAt(0)
    return code < 0x20 || code === 0x7f ? ' ' : character
  }).join('').trim().slice(0, 120)
  const normalized = raw.toLowerCase()
  // Responses JSON uses status="incomplete" plus
  // incomplete_details.reason="max_output_tokens" instead of a Chat
  // Completions finish_reason. Treat an incomplete response without details as
  // truncated too: executing an otherwise valid-looking partial tool call is
  // less safe than asking the model to regenerate it.
  if (['length', 'max_tokens', 'max_output_tokens', 'incomplete'].includes(normalized)) return 'length'
  if (['function_call', 'tool_calls', 'tool_use'].includes(normalized)) return 'tool_calls'
  if (['stop', 'end', 'end_turn', 'stop_sequence', 'completed', 'eos', 'eos_token'].includes(normalized)) {
    return hasToolCalls ? 'tool_calls' : 'stop'
  }
  if (!raw) return hasToolCalls ? 'tool_calls' : null

  const error = new Error(`模型提供商返回了非成功终止原因：${raw}。`)
  error.code = 'MODEL_PROVIDER_STOP_REASON_ERROR'
  error.type = 'provider_error'
  error.providerKind = 'compatible'
  error.stopReason = raw
  error.fromUpstream = true
  error.retryable = false
  error.modelRequestOutcome = 'failed'
  const diagnostic = compatibleStopDiagnostic(response, providerRequest)
  // Keep the stable message free of provider prose: context-recovery heuristics
  // inspect it, while reason is an explicitly allowlisted display-only channel.
  if (diagnostic) error.reason = diagnostic
  throw error
}

function compatibleResponseStatus(data) {
  for (const source of [data, data?.response]) {
    const status = source?.status
    if (status == null || status === '') continue
    const normalized = typeof status === 'string' ? status.trim().toLowerCase() : ''
    // Ordinary compatible wrappers use status=200/success as transport metadata.
    // Only a formal Responses object owns arbitrary protocol statuses; retain
    // explicit failure/truncation states for older wrappers without that marker.
    if (source?.object === 'response' || ['failed', 'cancelled', 'incomplete'].includes(normalized)) return status
  }
  return null
}

export function extractCompatibleReasoningText(data) {
  if (!data || typeof data !== 'object') return ''
  const message = data?.choices?.[0]?.message || data?.message || null
  for (const candidate of [
    message?.reasoning_content,
    message?.reasoning,
    message?.thinking,
    data?.reasoning_content,
    data?.reasoning,
    data?.thinking,
  ]) {
    const text = extractModelContentText(candidate)
    if (text) return text
  }
  if (Array.isArray(data?.output)) {
    const parts = []
    for (const item of data.output) {
      if (item?.type !== 'reasoning') continue
      const text = extractModelContentText(item.content) || extractModelContentText(item.summary)
      if (text) parts.push(text)
    }
    if (parts.length > 0) return parts.join('\n')
  }
  return ''
}

export function parseModelProviderResponse(data, profile = {}, { providerRequest = null } = {}) {
  const responseError = extractModelResponseError(data)
  if (responseError) throw responseError
  // A request captures its parser, including a builtin (null) selection. Only
  // legacy callers without a request may discover the current registry.
  const adapterSnapshot = providerRequest == null ? undefined : getNativeProviderRequestAdapter(providerRequest)
  const nativeKind = providerRequest == null ? isNativeProviderKind(profile.kind) : NATIVE_PROVIDER_KINDS.has(profile.kind)
  if (adapterSnapshot || nativeKind) {
    const parsed = parseNativeProviderResponse(data, profile.kind, adapterSnapshot, getProviderReplayContext(providerRequest))
    // Only a provider-bound replay record requires byte-faithful text. Older
    // unsigned native endpoints may still return embedded/orphaned think
    // traces; retain their established cleanup contract. nativeContent marks
    // the native tool protocol, not permission to bypass content cleanup.
    return { ...parsed, content: parsed.providerReplay ? parsed.content : stripEmbeddedReasoning(parsed?.content), nativeContent: true }
  }
  const toolCalls = extractCompatibleToolCalls(data)
  const reasoning = extractCompatibleReasoningText(data)
  const responseStatus = compatibleResponseStatus(data)
  const incompleteReason = data?.incomplete_details?.reason
    || data?.response?.incomplete_details?.reason
  const rawFinishReason = incompleteReason
    || data?.choices?.[0]?.finish_reason
    || data?.done_reason
    || data?.stop_reason
    || responseStatus
    || null
  return {
    content: stripEmbeddedReasoning(extractModelResponseText(data)),
    toolCalls,
    usage: extractUsage(data),
    finishReason: normalizeCompatibleFinishReason(rawFinishReason, toolCalls.length > 0, { response: data, providerRequest }),
    ...(reasoning ? { reasoning } : {}),
  }
}
