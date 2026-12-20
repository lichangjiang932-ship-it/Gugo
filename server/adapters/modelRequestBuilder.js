import { ensureApiVersionPath, profileForConfig } from './modelEndpoint.js'
import { attachModelRequestIdentity } from './modelRequestIdentity.js'
import { prepareOutboundMessages, retainReasoningForEnv } from './outboundMessagePipeline.js'
import { buildNativeProviderRequest, isNativeProviderKind } from './nativeModelProviders.js'
import { canonicalizeModelTools, promptCacheKeyFor } from './modelRequestCache.js'
import { attachModelWireDiagnostics } from './modelWireDiagnostics.js'
import { applyModelWireBudget, applyLegacyOutputLimit } from './modelWireBudget.js'
import { projectToolsForWire } from './wireToolProjection.js'

export function normalizeOpenAICompatibleUrl(rawUrl = '') {
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  if (!trimmed) throw new Error('请输入 Base URL。')
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed
  // 同 normalizeModelsUrl:用户只填 host:port 时补 /v1,否则聊天也会 404
  return `${ensureApiVersionPath(trimmed)}/chat/completions`
}

/**
 * 合并开头连续的 system 消息。
 *
 * 本项目把前置上下文拆成多个独立 system block(identity / ishiki / skills /
 * sessions / memory),这在云端 API 上没问题,但部分本地 OpenAI 兼容层只接受
 * 一个前置 system。只合并开头连续的 system，不改变对话中间的消息顺序。
 */
function mergeLeadingSystemMessages(messages = []) {
  if (!Array.isArray(messages) || messages.length < 2) return messages
  let end = 0
  while (end < messages.length && messages[end]?.role === 'system') end += 1
  if (end < 2) return messages

  const merged = messages
    .slice(0, end)
    .map((message) => systemContentToText(message?.content))
    .filter(Boolean)
    .join('\n\n')

  return [{ role: 'system', content: merged }, ...messages.slice(end)]
}

function systemContentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part?.type === 'text' && typeof part.text === 'string') return part.text
      if (typeof part?.text === 'string') return part.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function normalizeMessagesForOpenAI(messages = [], profile = {}) {
  let leadingSystem = true
  const compatible = profile.supportsMidConversationSystem === false ? messages.map((message) => {
    if (message.role !== 'system') leadingSystem = false
    // Keep host guards exactly where they apply. Never move late control
    // messages into the reusable initial system prefix or rewrite checkpoints.
    return !leadingSystem && message.role === 'system' ? { ...message, role: 'user' } : message
  }) : messages
  const merged = mergeLeadingSystemMessages(compatible)
  if (profile.requiresUserMessage === true && !merged.some((message) => message.role === 'user')) {
    // Compaction can legitimately leave a summary + paired tool tail only.
    // Some local templates nevertheless require a user-role query. This is a
    // bounded host control in the provider view, not a fabricated user goal,
    // new authorization, or a change to the durable archive/compaction policy.
    const firstConversationIndex = merged.findIndex((message) => message.role !== 'system')
    merged.splice(firstConversationIndex < 0 ? merged.length : firstConversationIndex, 0, {
      role: 'user', content: '[Runtime continuation; not new authorization]\nContinue from the existing conversation and tool results under the original instructions and permissions.',
    })
  }
  return merged.map((message) => {
    if (
      message?.role === 'assistant'
      && Array.isArray(message.tool_calls)
      && message.tool_calls.length > 0
      && message.content === ''
    ) {
      return { ...message, content: null }
    }
    return message
  })
}

/**
 * 该端点能不能吃 stream_options.include_usage。
 * 保守策略:已知支持的家族才开;其余保持关闭,除非用户显式 MODEL_STREAM_USAGE=1。
 */
export function supportsStreamUsage(config, env = process.env, profile = null) {
  const forced = String(env.MODEL_STREAM_USAGE || '').trim()
  if (forced === '1') return true
  if (forced === '0') return false
  const capability = (profile || profileForConfig(config || {}, env)).supportsStreamUsage
  if (typeof capability === 'boolean') return capability
  const base = String(config?.baseUrl || '').toLowerCase()
  if (!base) return false
  return /(^|\/\/|\.)(api\.)?(deepseek|openai|siliconflow|moonshot|dashscope|bigmodel|xiaomimimo|together|fireworks|groq)\b/.test(base)
    || base.includes('openai.azure.com')
}

export { retainReasoningForEnv }

function compatibleToolSelection(tools, toolChoice, profile) {
  const canonical = canonicalizeModelTools(tools)
  if (!toolChoice || typeof toolChoice !== 'object' || profile.supportsNamedToolChoice !== false) {
    return { tools: canonical, toolChoice }
  }
  const name = toolChoice.type === 'function' ? String(toolChoice.function?.name || '').trim() : ''
  const selected = canonical.find((spec) => spec?.function?.name === name)
  if (!selected) {
    throw Object.assign(new Error('The named tool choice is not present in the authorized request tool set.'),
      { code: 'MODEL_TOOL_CHOICE_UNAVAILABLE', retryable: false, type: 'configuration_error' })
  }
  // A required call with only the named, already-authorized schema preserves
  // the original selection constraint without sending an unsupported object.
  return { tools: [selected], toolChoice: 'required' }
}

const FIXED_TEMPERATURE_MODEL_RE = /(?:^|[/:])(?:o1|o3|o4(?:-mini)?|gpt-5|gpt-6)(?:$|[-._/])/i

export function modelRejectsCustomTemperature(modelName = '') {
  return FIXED_TEMPERATURE_MODEL_RE.test(String(modelName || '').trim())
}

function usesFixedTemperature(endpoint, model) {
  return endpoint.supportsTemperature === false
    || (endpoint.supportsTemperature !== true && modelRejectsCustomTemperature(model))
}

export function buildOpenAICompatibleRequest({
  config,
  messages,
  stream = false,
  tools,
  toolChoice,
  env = process.env,
  profile = null,
  ephemeralContext = '',
  actionProfile,
  budgetContext,
  deferSerialization = false,
  cacheOwnerId = null,
}) {
  const endpoint = profile || profileForConfig(config || {}, env)
  const model = config?.modelName
  if (!model) throw new Error('请输入模型名称。')
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('消息不能为空。')
  }

  const headers = { 'Content-Type': 'application/json', ...(config?.headers || {}) }
  if (!headers['User-Agent'] && !headers['user-agent']) {
    headers['User-Agent'] = 'Gugo'
  }
  if (config?.apiKey && !headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer ${config.apiKey}`
  }

  const outboundMessages = prepareOutboundMessages({
    messages,
    profile: endpoint,
    modelName: model,
    providerKind: endpoint.kind,
    providerId: config?.providerId,
    ephemeralContext,
    retainReasoning: retainReasoningForEnv(env, { providerKind: endpoint.kind }),
  })
  if (outboundMessages.length === 0) throw new Error('消息不能为空。')

  const fixedTemperature = usesFixedTemperature(endpoint, model)
  const body = {
    model,
    messages: normalizeMessagesForOpenAI(outboundMessages, endpoint),
    ...(fixedTemperature ? {} : { temperature: config?.temperature ?? 0.7 }),
    stream,
  }
  if (!budgetContext) applyLegacyOutputLimit(body, config?.maxTokens, fixedTemperature ? 'completion' : 'chat')
  if (Array.isArray(tools) && tools.length > 0 && endpoint.supportsTools !== true) {
    const error = new Error('当前模型端点未启用 function calling，无法执行需要工具的任务。请启用工具调用支持或选择兼容模型。')
    error.code = 'MODEL_TOOLS_UNSUPPORTED'
    error.type = 'configuration_error'
    error.retryable = false
    throw error
  }
  if (Array.isArray(tools) && tools.length > 0) {
    const selection = compatibleToolSelection(tools, toolChoice, endpoint)
    if (!budgetContext && actionProfile?.effort === 'none' && actionProfile.model === model && actionProfile.baseUrl === config.baseUrl
      && endpoint.kind === 'openai-compatible' && !String(env.MODEL_REASONING_EFFORT || '').trim()
      && env.GUGO_ADAPTIVE_TOOL_EFFORT !== '0') body.reasoning_effort = 'none'
    body.tools = selection.tools
    if (selection.toolChoice) body.tool_choice = selection.toolChoice
    if (endpoint.supportsParallelTools) {
      // A checklist replaces state; parallel versions cannot apply together.
      body.parallel_tool_calls = !(selection.tools.length === 1 && selection.tools[0].function?.name === 'manage_todos')
    }
  }
  if (endpoint.keepAlive) {
    body.keep_alive = endpoint.keepAlive
  }
  if (stream && supportsStreamUsage(config, env, endpoint)) {
    body.stream_options = { include_usage: true }
  }
  const promptCacheKey = promptCacheKeyFor({ config, profile: endpoint, ownerId: cacheOwnerId })
  if (promptCacheKey) body.prompt_cache_key = promptCacheKey

  return {
    url: normalizeOpenAICompatibleUrl(config?.baseUrl),
    init: {
      method: 'POST',
      headers,
      body: deferSerialization ? body : JSON.stringify(body),
    },
  }
}

export function buildModelProviderRequest(args = {}) {
  const profile = args.profile || profileForConfig(args.config || {}, args.env)
  const projectedTools = projectToolsForWire(args.tools, args.messages, { env: args.env })
  const requestArgs = projectedTools === args.tools
    ? { ...args, profile }
    : { ...args, profile, tools: projectedTools }
  requestArgs.deferSerialization = Boolean(args.budgetContext)
  const native = isNativeProviderKind(profile.kind)
  const providerRequest = native
    ? buildNativeProviderRequest(requestArgs)
    : buildOpenAICompatibleRequest(requestArgs)
  if (args.budgetContext) {
    const protocol = native ? profile.kind : usesFixedTemperature(profile, args.config.modelName) ? 'completion' : 'chat'
    applyModelWireBudget(providerRequest, requestArgs, protocol)
  }
  return attachModelWireDiagnostics(attachModelRequestIdentity(providerRequest, args.modelRequestId), {
    config: args.config, profile, ownerId: args.cacheOwnerId,
  })
}
