import { MODEL_PROVIDER_STOP_REASON_ERROR_CODE } from '../../../shared/modelProviderStopDiagnostic.js'
import { normalizeCacheReadUsage } from '../../../shared/modelUsage.js'
import { registerModelProviderAdapter } from '../../adapters/modelProviderRegistry.js'
import { applyLegacyOutputLimit } from '../../adapters/modelWireBudget.js'
import { normalizeCompatibleFinishReason } from '../../adapters/modelProviderResponse.js'

/**
 * The OpenAI Responses wire protocol (`POST /responses`) as a registered
 * adapter, so the rest of the pipeline needs no knowledge of it.
 *
 * The differences from chat-completions are structural, not cosmetic:
 *  - only leading system messages form the stable `instructions` prefix;
 *  - turns become typed `input` items (input_text / input_image /
 *    function_call / function_call_output) instead of role+content blobs;
 *  - tools are flat (`{type:'function', name, description, parameters}`);
 *  - the stream is event-typed (`response.output_text.delta`,
 *    `response.function_call_arguments.delta`, `response.completed`).
 */
const KIND = 'openai-responses'

function textOf(part) {
  if (typeof part === 'string') return part
  if (!part || typeof part !== 'object') return ''
  return String(part.text || part.content || '')
}

function inputParts(content) {
  const parts = Array.isArray(content) ? content : [{ type: 'text', text: content }]
  return parts.flatMap((part) => {
    if (typeof part === 'string') return [{ type: 'input_text', text: part }]
    if (part?.type === 'image_url' || part?.type === 'input_image') {
      const url = part.image_url?.url || part.image_url || part.url || ''
      return url ? [{ type: 'input_image', image_url: url }] : []
    }
    if (part?.type === 'text' || part?.text) return [{ type: 'input_text', text: textOf(part) }]
    return []
  })
}

/** Pipeline messages (OpenAI-flavoured) → Responses input items. */
export function toResponsesInput(messages = []) {
  const instructionLines = []
  const input = []
  let leading = true
  for (const message of messages) {
    if (!message) continue
    if (leading && message.role === 'system') {
      const text = inputParts(message.content).map(part => part.text).filter(Boolean).join('\n')
      if (text) instructionLines.push(text)
      continue
    }
    leading = false
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: String(message.tool_call_id || ''), output: textOf(message.content) })
      continue
    }
    if (message.role === 'assistant') {
      const text = textOf(message.content)
      if (text) input.push({ role: 'assistant', content: [{ type: 'output_text', text }] })
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        input.push({
          type: 'function_call',
          call_id: String(call?.id || ''),
          name: String(call?.function?.name || ''),
          arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call?.function?.arguments || {}),
        })
      }
      continue
    }
    const content = inputParts(message.content)
    const role = ['system', 'developer'].includes(message.role) ? message.role : 'user'
    if (content.length > 0) input.push({ role, content })
  }
  return { instructions: instructionLines.join('\n\n'), input }
}

export function buildOpenAIResponsesRequest({ config = {}, messages = [], stream = false, tools = [], toolChoice, profile = {}, budgetContext, deferSerialization } = {}) {
  const { instructions, input } = toResponsesInput(messages)
  const headers = { 'Content-Type': 'application/json', ...(config.headers || {}) }
  if (config.apiKey && !headers.Authorization && !headers.authorization) headers.authorization = `Bearer ${config.apiKey}`
  const body = {
    model: config.modelName,
    input,
    stream: !!stream,
  }
  if (!budgetContext) applyLegacyOutputLimit(body, config.maxTokens, 'openai-responses')
  if (instructions) body.instructions = instructions
  if (Number.isFinite(config.temperature)) body.temperature = config.temperature
  if (Array.isArray(tools) && tools.length > 0 && profile.supportsTools) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.function?.name,
      description: tool.function?.description || '',
      parameters: tool.function?.parameters || { type: 'object', properties: {} },
    }))
    if (toolChoice === 'none') body.tool_choice = 'none'
  }
  const base = stripTrailingSlashes(config.baseUrl)
  const url = /\/responses$/u.test(base) ? base : `${stripV1(base)}/v1/responses`
  return { url, init: { method: 'POST', headers, body: deferSerialization ? body : JSON.stringify(body) } }
}

function stripTrailingSlashes(value) {
  let text = String(value || '')
  while (text.endsWith('/')) text = text.slice(0, -1)
  return text
}

function stripV1(base) {
  return base.endsWith('/v1') ? base.slice(0, -3) : base
}

function usageFrom(raw) {
  if (!raw) return null
  const prompt = Number(raw.input_tokens)
  const completion = Number(raw.output_tokens)
  const usage = {}
  if (Number.isFinite(prompt)) usage.promptTokens = Math.floor(prompt)
  Object.assign(usage, normalizeCacheReadUsage({ promptTokens: usage.promptTokens, cacheHitTokens: raw.input_tokens_details?.cached_tokens }))
  if (Number.isFinite(completion)) usage.completionTokens = Math.floor(completion)
  const thinking = raw.output_tokens_details?.reasoning_tokens
  if (Number.isSafeInteger(thinking) && thinking >= 0) usage.reasoningTokens = thinking
  const total = Number(raw.total_tokens)
  if (Number.isFinite(total)) usage.totalTokens = Math.floor(total)
  else if (usage.promptTokens !== undefined) usage.totalTokens = usage.promptTokens + (usage.completionTokens || 0)
  return Object.keys(usage).length > 0 ? usage : null
}

function finishReasonOf(response, status = response?.status || 'completed') {
  const hasCalls = (Array.isArray(response?.output) ? response.output : []).some((item) => item?.type === 'function_call')
  const incomplete = typeof status === 'string' && status.trim().toLowerCase() === 'incomplete'
  const detail = response?.incomplete_details?.reason
  const reason = typeof detail === 'string' ? detail.trim() : ''
  try {
    if (!incomplete) return normalizeCompatibleFinishReason(status, hasCalls)
    if (!reason) return normalizeCompatibleFinishReason('missing_incomplete_reason')
    // Neither a generic incomplete marker nor a success alias proves a token limit.
    const finishReason = normalizeCompatibleFinishReason(reason, hasCalls)
    if (finishReason !== 'length' || !/^(?:length|max_tokens|max_output_tokens)$/iu.test(reason)) {
      return normalizeCompatibleFinishReason('invalid_incomplete_reason')
    }
    return finishReason
  } catch (error) {
    if (error?.code === MODEL_PROVIDER_STOP_REASON_ERROR_CODE) error.providerKind = KIND
    throw error
  }
}

function responseToolCall(item, previous) {
  return {
    id: String(item.call_id || previous?.id || item.id || ''),
    type: 'function',
    function: {
      name: String(item.name || previous?.function.name || ''),
      arguments: String(item.arguments ?? previous?.function.arguments ?? ''),
    },
  }
}

export function parseOpenAIResponsesResponse(data = {}) {
  const output = Array.isArray(data.output) ? data.output : []
  const texts = []
  const toolCalls = []
  for (const item of output) {
    if (item?.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part?.type === 'output_text' || part?.type === 'text') texts.push(String(part.text || ''))
      }
    }
    if (item?.type === 'function_call') toolCalls.push(responseToolCall(item))
  }
  return {
    content: texts.join(''),
    toolCalls,
    usage: usageFrom(data.usage),
    finishReason: finishReasonOf(data),
  }
}

export function createOpenAIResponsesStreamState() {
  return { finishReason: null, toolCalls: new Map(), readyCalls: new Map(), ambiguousTools: false,
    finalToolCalls: [], usage: null, finished: false }
}

function unverifiedResponsesStream() {
  return Object.assign(new Error('模型流未提供可核实的终止事件或完整工具批次。'), {
    code: 'MODEL_STREAM_TRUNCATED', retryable: false,
  })
}

function completeToolCall(item, previous) {
  if ((item.status != null && item.status !== 'completed')
    || (Object.hasOwn(item, 'arguments') && typeof item.arguments !== 'string')
    || (previous?.itemId && item.id && previous.itemId !== item.id)
    || (previous?.callId && item.call_id && previous.callId !== item.call_id)
    || (previous?.function.name && item.name && previous.function.name !== item.name)) return null
  const call = responseToolCall(item, previous)
  if (!call.id.trim() || !call.function.name.trim()) return null
  try {
    const args = JSON.parse(call.function.arguments)
    return args && typeof args === 'object' && !Array.isArray(args) ? call : null
  } catch { return null }
}

function collectToolEvent(data, state) {
  const { type, item, output_index: index } = data
  if (item && item.type !== 'function_call') return []
  const previous = state.toolCalls.get(index)
  if (type === 'response.output_item.added' && item && Number.isSafeInteger(index) && index >= 0 && !previous) {
    state.toolCalls.set(index, { ...responseToolCall({ ...item, arguments: '' }), itemId: item.id, callId: item.call_id })
    return []
  }
  if (!previous || state.readyCalls.has(index) || (data.item_id && previous.itemId && data.item_id !== previous.itemId)) {
    state.ambiguousTools = true
    return []
  }
  if (type === 'response.function_call_arguments.delta') previous.function.arguments += String(data.delta || '')
  if (type !== 'response.output_item.done' || !item) return []
  const toolCall = completeToolCall(item, previous)
  if (!toolCall) {
    state.ambiguousTools = true
    return []
  }
  state.readyCalls.set(index, toolCall)
  return [{ type: 'tool_call_ready', toolCall, index }]
}

function completedToolBatch(output, state) {
  // Even an empty final output list supersedes every advisory stream preview.
  const hasSnapshot = Array.isArray(output)
  if (hasSnapshot ? output.some((item) => typeof item?.type !== 'string' || !item.type)
    : state.ambiguousTools || state.readyCalls.size !== state.toolCalls.size) throw unverifiedResponsesStream()
  const calls = hasSnapshot
    ? output.filter((item) => item?.type === 'function_call').map((item) => completeToolCall(item))
    : [...state.readyCalls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)
  if (calls.some((call) => !call) || new Set(calls.map((call) => call.id)).size !== calls.length) throw unverifiedResponsesStream()
  return calls
}

export function consumeOpenAIResponsesStreamPayload(data = {}, state) {
  const events = []
  switch (data.type) {
    case 'response.output_text.delta':
      if (data.delta) events.push({ type: 'text', delta: String(data.delta) })
      return events
    case 'response.reasoning_summary_text.delta':
      if (data.delta) events.push({ type: 'reasoning', delta: String(data.delta) })
      return events
    case 'response.output_item.added':
    case 'response.output_item.done':
    case 'response.function_call_arguments.delta':
      return collectToolEvent(data, state)
    case 'response.completed':
    case 'response.incomplete':
    case 'response.failed':
    case 'error': {
      // Failure/incomplete event types are authoritative, even without status.
      const status = data.type === 'response.completed' ? undefined : data.type.replace(/^response\./u, '')
      state.finishReason = finishReasonOf(data.response, status)
      if (state.finishReason === 'stop' || state.finishReason === 'tool_calls') {
        state.finalToolCalls = completedToolBatch(data.response?.output, state)
        state.finishReason = state.finalToolCalls.length ? 'tool_calls' : 'stop'
      }
      const usage = usageFrom(data.response?.usage)
      if (usage) {
        state.usage = usage
        events.push({ type: 'usage', usage })
      }
      events.push(...finishOpenAIResponsesStream(state))
      return events
    }
    default:
      return events
  }
}

export function finishOpenAIResponsesStream(state, { requireFinishReason = false } = {}) {
  if (state.finished) return []
  if (requireFinishReason && !state.finishReason) throw unverifiedResponsesStream()
  state.finished = true
  const terminal = { finishReason: state.finishReason || 'stop', ...(state.usage ? { usage: state.usage } : {}) }
  return state.finishReason === 'tool_calls'
    ? [{ type: 'tool_calls', toolCalls: state.finalToolCalls, ...terminal }]
    : [{ type: 'finish', ...terminal }]
}

export const openAIResponsesAdapter = Object.freeze({
  buildRequest: buildOpenAIResponsesRequest,
  parseResponse: parseOpenAIResponsesResponse,
  extractUsage: (data) => usageFrom(data?.usage),
  createStreamState: () => createOpenAIResponsesStreamState(),
  consumeStreamPayload: consumeOpenAIResponsesStreamPayload,
  finishStream: finishOpenAIResponsesStream,
})

let registered = false

/** Idempotent: the LLM layer calls it once; tests may call it directly. */
export function registerOpenAIResponsesAdapter() {
  if (registered) return false
  registerModelProviderAdapter(KIND, openAIResponsesAdapter)
  registered = true
  return true
}
