import { stripEmbeddedReasoning } from './modelProviderResponse.js'
import { extractTextToolCalls } from '../utils/textToolCalls.js'

/**
 * Clamp a provider request's output limit to the smaller of the configured
 * ceiling and the caller's requested limit. Non-positive or unusable values
 * leave the provider configuration untouched.
 */
export function withOutputTokenLimit(config, requestedLimit) {
  const requested = Math.floor(Number(requestedLimit))
  if (!Number.isFinite(requested) || requested <= 0) return config
  const configured = Math.floor(Number(config.maxTokens))
  return { ...config, maxTokens: configured > 0 ? Math.min(configured, requested) : requested }
}

/** Derive duration, time-to-first-token, and decode rate from a streamed call. */
export function streamingTimingMetrics({ startedAt, firstByteAt, usage, finishedAt = Date.now() }) {
  const durationMs = Math.max(0, finishedAt - startedAt)
  const ttftMs = firstByteAt !== null ? Math.max(0, firstByteAt - startedAt) : null
  const decodeMs = firstByteAt !== null ? Math.max(1, finishedAt - firstByteAt) : Math.max(1, durationMs)
  const completionTokens = Number(usage?.completionTokens)
  const tokensPerSecond = Number.isFinite(completionTokens) && completionTokens > 0
    ? Math.round((completionTokens / (decodeMs / 1000)) * 10) / 10
    : null
  return {
    durationMs,
    ...(ttftMs !== null ? { ttftMs } : {}),
    ...(tokensPerSecond !== null ? { tokensPerSecond } : {}),
  }
}

/** Split streamed text and tool calls while preserving embedded reasoning. */
export function streamContent(content, providerReplay, nativeContent, toolCalls) {
  const cleaned = providerReplay ? content : stripEmbeddedReasoning(content)
  const call = nativeContent || toolCalls.length ? null : extractTextToolCalls(cleaned)
  return { text: call?.detected ? call.content : cleaned, calls: call?.toolCalls?.length ? call.toolCalls : toolCalls, protocol: Boolean(call?.detected) }
}
