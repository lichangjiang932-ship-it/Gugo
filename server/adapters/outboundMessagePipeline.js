import { normalizeModelContentForEndpoint } from '../utils/modelContentCapabilities.js'
import { replaceUnsupportedVisionContent } from './visionAssist.js'
import { matchingProviderReplay, providerReplayContext } from './providerReplayState.js'

// Anthropic/Gemini express reasoning as thinking/thought blocks and reject the
// OpenAI-compatible `reasoning_content` field. Retention must stay off for
// those native kinds unless a deployment explicitly opts in; every other kind
// (ollama / lmstudio / llamacpp / vllm / openai-compatible) round-trips the
// field natively and benefits from the default-on replay.
const REASONING_REJECTION_KINDS = new Set(['anthropic', 'gemini'])

const CORE_MESSAGE_KEYS = new Set(['role', 'content', 'name', 'tool_call_id', 'tool_calls'])
const INTERNAL_KEYS = new Set([
  '__gugoPromptStability',
  '_display',
  '_displayOnly',
  '_internal',
  '_providerSidecars',
  'displayOnly',
  'internal',
  'kind',
  'modelContext',
  'modelVisible',
  'providerSidecars',
  'providerReplay',
  'reasoning',
  'reasoning_content',
  'source',
  'ts',
  'type',
  'usage',
])

/**
 * Chain-of-thought replay gate (Codex-style retained reasoning).
 *
 * Default-on for OpenAI-compatible providers, whose native field IS
 * `reasoning_content`: assistant turns inside a tool loop carry their captured
 * chain-of-thought back to the provider, which measurably improves multi-step
 * task convergence. Anthropic/Gemini keep it off by default because they
 * express reasoning as thinking/thought blocks and reject `reasoning_content`.
 * A deployment can still force either direction:
 *   MODEL_REASONING_RETENTION=1  => always retain
 *   MODEL_REASONING_RETENTION=0  => never retain
 */
export function retainReasoningForEnv(env = process.env, { providerKind = '' } = {}) {
  const explicit = String(env?.MODEL_REASONING_RETENTION || '').trim().toLowerCase()
  if (explicit === '1') return true
  if (explicit === '0') return false
  return !REASONING_REJECTION_KINDS.has(String(providerKind || '').trim().toLowerCase())
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneValue(entry)]))
}

function isDisplayOnly(value = {}) {
  if (value?._display === true || value?._displayOnly === true || value?.displayOnly === true) return true
  if (value?.modelVisible === false) return true
  if (value?.role === 'notice') return true
  return (value?.kind === 'notice' || value?.type === 'notice')
    && (value?._internal === true || value?.internal === true)
}

function activeProviderKeys({ profile = {}, providerKind = '', providerId = '' } = {}) {
  const keys = new Set([
    String(providerId || '').trim(),
    String(providerKind || profile.kind || '').trim(),
  ].filter(Boolean))
  const kind = String(providerKind || profile.kind || '').trim()
  if (!['anthropic', 'gemini'].includes(kind)) {
    keys.add('openai')
    keys.add('openai-compatible')
  }
  return keys
}

function activeSidecar(message, providerKeys) {
  const maps = [message?._providerSidecars, message?.providerSidecars]
  const merged = {}
  for (const map of maps) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue
    for (const key of providerKeys) {
      const sidecar = map[key]
      if (!sidecar || typeof sidecar !== 'object' || Array.isArray(sidecar)) continue
      for (const [field, value] of Object.entries(sidecar)) {
        if (CORE_MESSAGE_KEYS.has(field) || INTERNAL_KEYS.has(field)) continue
        merged[field] = cloneValue(value)
      }
    }
  }
  return merged
}

function sanitizeToolCalls(toolCalls = []) {
  return toolCalls.flatMap((call) => {
    const id = String(call?.id || '').trim()
    const name = String(call?.function?.name || call?.name || '').trim()
    if (!id || !name) return []
    const rawArguments = call?.function?.arguments ?? call?.arguments ?? '{}'
    return [{
      id,
      type: 'function',
      function: {
        name,
        arguments: typeof rawArguments === 'string' ? rawArguments : JSON.stringify(rawArguments),
      },
    }]
  })
}

function sanitizeMessage(message, providerKeys, { retainReasoning = false, replayContext = null, retainPromptStability = false } = {}) {
  const providerReplay = message.role === 'assistant' ? matchingProviderReplay(message.providerReplay, replayContext) : null
  const clean = {
    role: message.role,
    ...(Object.hasOwn(message, 'content') ? { content: cloneValue(message.content) } : {}),
    ...(typeof message.name === 'string' ? { name: message.name } : {}),
    ...(typeof message.tool_call_id === 'string' ? { tool_call_id: message.tool_call_id } : {}),
    ...(providerReplay ? { providerReplay } : {}),
    ...(retainPromptStability && message.role === 'system'
      && ['stable', 'volatile'].includes(message.__gugoPromptStability)
      ? { __gugoPromptStability: message.__gugoPromptStability } : {}),
    // Opt-in chain-of-thought replay (MODEL_REASONING_RETENTION=1). Only the
    // assistant's own retained reasoning travels back, and only to the same
    // request pipeline that produced it; every other consumer keeps the
    // historical strip-everything behavior.
    ...(retainReasoning
      && !message.providerReplay
      && message.role === 'assistant'
      && typeof message.reasoning_content === 'string'
      && message.reasoning_content.trim()
      ? { reasoning_content: message.reasoning_content }
      : {}),
  }
  if (Array.isArray(message.tool_calls)) clean.tool_calls = sanitizeToolCalls(message.tool_calls)
  return { ...clean, ...activeSidecar(message, providerKeys) }
}

function removeOrphanToolResults(messages = []) {
  const callIds = new Set()
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue
    for (const call of message.tool_calls) {
      const id = String(call?.id || '').trim()
      if (id) callIds.add(id)
    }
  }
  return messages.filter((message) => (
    message.role !== 'tool' || callIds.has(String(message.tool_call_id || '').trim())
  ))
}

function appendEphemeralContext(messages, ephemeralContext) {
  const context = String(ephemeralContext ?? '')
  if (!context.trim() || !messages.some((message) => message?.role === 'user')) return messages
  // Runtime hints belong after the existing history, never inside an earlier
  // user message. Changing a clock/budget must not rewrite the reusable prefix.
  // A user-role suffix is also accepted by native/local alternating-role APIs.
  //
  // Decision (2026-09-15): the loop has no per-iteration volatile prefix content
  // today, so nothing passes `ephemeralContext` yet. This stays a tested,
  // implementation-ready seam rather than dead code to delete: any future
  // clock/remaining-budget hint must use it instead of editing the prefix, and
  // in-position runtime guards keep using system messages (they are persisted
  // for `hasRuntimeMarker` dedup and already sit near the tail).
  return [...messages, { role: 'user', content: context }]
}

/**
 * Build the provider-facing transcript without mutating durable conversation state.
 * Every adapter uses this boundary so failover candidates re-evaluate private
 * sidecars and content capabilities for the actual target endpoint.
 */
function ensureActiveTurnReasoningContent(messages = []) {
  const lastUserIndex = messages.findLastIndex((message) => message?.role === 'user')
  if (lastUserIndex < 0) return messages
  const activeTurnHasReasoning = messages.slice(lastUserIndex + 1).some((message) => (
    message?.role === 'assistant'
    && typeof message.reasoning_content === 'string'
    && message.reasoning_content.trim().length > 0
  ))
  if (!activeTurnHasReasoning) return messages
  return messages.map((message, index) => {
    if (index <= lastUserIndex || message?.role !== 'assistant' || message.providerReplay) return message
    if (typeof message.reasoning_content === 'string') return message
    return { ...message, reasoning_content: '' }
  })
}

export function prepareOutboundMessages({
  messages = [],
  profile = {},
  modelName = '',
  providerKind = '',
  providerId = '',
  baseUrl = '',
  ephemeralContext = '',
  retainReasoning = false,
  retainPromptStability = false,
} = {}) {
  const providerKeys = activeProviderKeys({ profile, providerKind, providerId })
  const replayContext = providerReplayContext({ config: { modelName, providerId, baseUrl }, profile })
  const sanitizedRaw = removeOrphanToolResults((Array.isArray(messages) ? messages : [])
    .filter((message) => message && typeof message === 'object' && !isDisplayOnly(message))
    .map((message) => sanitizeMessage(message, providerKeys, {
      retainReasoning, replayContext,
      retainPromptStability: retainPromptStability && (providerKind || profile.kind) === 'anthropic',
    })))
  const sanitized = retainReasoning ? ensureActiveTurnReasoningContent(sanitizedRaw) : sanitizedRaw
  const withContext = appendEphemeralContext(sanitized, ephemeralContext)
  const visionSafe = profile?.supportsVision === true
    ? withContext
    : replaceUnsupportedVisionContent({ messages: withContext, modelName }).messages
  return normalizeModelContentForEndpoint(visionSafe, profile)
}

export const _testing = Object.freeze({
  activeProviderKeys,
  appendEphemeralContext,
  isDisplayOnly,
  removeOrphanToolResults,
  sanitizeMessage,
})
