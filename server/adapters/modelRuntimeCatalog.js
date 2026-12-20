import { createHash } from 'node:crypto'
import { mergeModelCapability } from './modelCapabilityRegistry.js'
export { snapshotCapability } from './modelCapabilityRegistry.js'
import { isMagpieToolRoute, resolveEndpointProfile } from '../utils/endpointProfile.js'
import { createScanFlights } from '../utils/scanFlights.js'
import { nativeWebSearchDeclared } from '../utils/nativeWebSearch.js'
import { buildVisibleModelCatalog, parseRemoteModelCatalog } from '../utils/modelCatalog.js'
import { maskOutboundUrl } from '../utils/urlDisplay.js'
import {
  MODEL_CONFIG_MISSING_CODE,
  MODEL_CONFIG_MISSING_MESSAGE,
} from './modelProxyErrors.js'
import {
  getModelProviders,
  loadModelConfig,
  parseModelList,
  resolveModelConfigForModel,
} from './modelProviderConfig.js'

function profileForRuntimeConfig(config = {}, env = process.env) {
  return resolveEndpointProfile({
    baseUrl: config.baseUrl,
    modelName: config.modelName,
    env,
    overrides: config.profileOverrides || {},
    modelProfiles: config.modelProfiles || null,
  })
}

const catalogLookups = new WeakMap()
const CATALOG_TTL_MS = 30_000
const CATALOG_RETRY_MS = 3_000
const MAX_CATALOG_ENTRIES = 128

// The physical request belongs to all current readers. Its timeout is
// independent of cancellation by an individual turn.
async function probeCatalog(scope, fetchImpl, signal) {
  const { baseUrl, modelName, magpie } = scope
  const deadline = AbortSignal.any([AbortSignal.timeout(1500), signal])
  try {
    let response
    if (magpie) {
      response = await fetchImpl(baseUrl.replace(/\/$/u, '') + '/models', {
        redirect: 'error', signal: deadline,
      })
    } else {
      const { fetchModelOutbound } = await import('./modelEndpoint.js')
      const url = new URL(baseUrl)
      url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses|messages|models)$/i, '')
      url.pathname = (url.pathname === '/' ? '/v1' : url.pathname) + '/models'
      response = await fetchModelOutbound(url.href, { headers: scope.headers, signal: deadline }, {
        config: { baseUrl }, maxRedirects: 0,
        fetchImpl: fetchImpl === globalThis.fetch ? undefined : fetchImpl,
      })
    }
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.byteLength
      if (bytes > 512 * 1024 || deadline.aborted) return null
      chunks.push(chunk)
    }
    const catalog = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const entries = (catalog.data ?? catalog.models)?.filter(row => (row?.id || row?.name) === modelName)
    if (entries?.length !== 1) return null
    const row = entries[0]
    if (magpie && typeof row.magpie_label !== 'string') return null
    const limits = parseRemoteModelCatalog({ data: [row] }).remoteModelProfiles[modelName]
    if (limits?.contextWindow) row.context_length ??= limits.contextWindow
    if (limits?.maxOutputTokens) row.max_output_tokens ??= limits.maxOutputTokens
    const bounds = [row.context_window, row.context_length, row.max_input_tokens].filter(n => n != null)
    const validWindow = bounds.length && bounds.every(n => Number.isSafeInteger(n) && n >= 1024)
    return {
      row,
      window: validWindow ? Math.min(65536, ...bounds) : null,
      supportsNone: row.tool_call === true
        && Array.isArray(row.supported_parameters) && row.supported_parameters.includes('reasoning')
        && Array.isArray(row.reasoning_levels) && row.reasoning_levels.includes('none'),
    }
  } catch { return null }
}

function catalogLookup(fetchImpl) {
  if (catalogLookups.has(fetchImpl)) return catalogLookups.get(fetchImpl)
  const cache = new Map()
  const lookup = createScanFlights(async (scope, { signal }) => {
    if (signal.aborted) return null
    const key = JSON.stringify(scope)
    const cached = cache.get(key)
    if (cached && cached.expiresAt > Date.now()) return cached.result
    const result = await probeCatalog(scope, fetchImpl, signal)
    if (signal.aborted) return null
    cache.delete(key)
    if (cache.size >= MAX_CATALOG_ENTRIES) cache.delete(cache.keys().next().value)
    const ttl = result?.window || result?.row.max_output_tokens > 0 ? CATALOG_TTL_MS : CATALOG_RETRY_MS
    cache.set(key, { result, expiresAt: Date.now() + ttl })
    return result
  })
  catalogLookups.set(fetchImpl, lookup)
  return lookup
}

function readCatalog(input, config, fetchImpl, magpie) {
  const scope = {
    magpie,
    runtimeProvider: config.providerId || '',
    userId: input.catalogUserId ?? input.userId ?? null,
    providerId: input.catalogProviderId ?? input.modelProviderId ?? config.providerId ?? null,
    revision: input.modelConfigRevision ?? null,
    baseUrl: config.baseUrl,
    modelName: config.modelName,
  }
  if (!magpie) {
    const headers = { ...config.headers }
    if (config.apiKey && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${config.apiKey}`
    }
    // Both scanFlights and the TTL cache serialize scope. Keep credentials out of their keys.
    scope.authDigest = createHash('sha256').update(JSON.stringify(headers)).digest('hex')
    Object.defineProperty(scope, 'headers', { value: headers })
  }
  return catalogLookup(fetchImpl)(scope, { userId: scope.userId, signal: input.signal })
}

// Publish after the shared lookup, once for each live reader including cache hits.
function reportNativeWebSearch(input, modelName, row) {
  if (row && !input.signal?.aborted) {
    input.onNativeWebSearch?.({ modelName, enabled: nativeWebSearchDeclared(row) })
  }
}

/** @returns {Promise<import('./modelCapabilityRegistry.js').ModelCapability>} */
export async function resolveModelCapability(input = {}, fetchImpl = input.fetchImpl ?? globalThis.fetch) {
  const { config, profile } = resolveContextProfile(input)
  const magpie = isMagpieToolRoute(config.baseUrl, config.modelName)
  const provider = config.providerId || (magpie ? 'magpie' : undefined)
  let result
  if (config.modelName && config.baseUrl && !input.signal?.aborted) {
    try {
      result = await readCatalog(input, config, fetchImpl, magpie)
    } catch { /* Cancelled readers use their own local defaults. */ }
  }
  const row = input.signal?.aborted ? null : result?.row
  reportNativeWebSearch(input, config.modelName, row)
  const officialDeepSeek = /^https:\/\/api\.deepseek\.com(?:\/|$)/i.test(config.baseUrl)
    && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'].includes(config.modelName)
  if (!officialDeepSeek) return mergeModelCapability(config.modelName, provider, profile, row)

  // DeepSeek /models may only advertise IDs. Explicit catalog levels take precedence.
  // https://api-docs.deepseek.com/guides/thinking_mode
  const advertised = row?.effort_levels ?? row?.reasoning_levels ?? row?.effortLevels
  const cap = mergeModelCapability(config.modelName, provider, profile, {
    ...row, effort_levels: advertised ?? ['none', 'low', 'high', 'max'],
  })
  if (advertised == null) {
    cap.source = 'snapshot'
    if (cap.effortLevels.includes('high')) cap.defaults.effort = 'high'
  }
  cap.deepSeekThinking = true
  return cap
}

// Context discovery remains limited to the selected loopback route.
export async function getTurnContextWindow(input = {}, fetchImpl = globalThis.fetch) {
  const { config, profile } = resolveContextProfile(input)
  const fallback = profile.contextWindow
  if (input.signal?.aborted || !isMagpieToolRoute(config.baseUrl, config.modelName)) return fallback
  if (profile.contextWindowSource !== 'local_default' || profile.kind !== 'openai-compatible') return fallback
  const env = input.env || process.env
  try {
    const result = await readCatalog(input, config, fetchImpl, true)
    reportNativeWebSearch(input, config.modelName, result?.row)
    if (!result?.window || input.signal?.aborted) return fallback
    if (result.supportsNone
      && !String(env.MODEL_REASONING_EFFORT || '').trim() && env.GUGO_ADAPTIVE_TOOL_EFFORT !== '0') {
      input.onActionProfile?.({ model: config.modelName, baseUrl: config.baseUrl, effort: 'none' })
    }
    return result.window
  } catch { return fallback }
}

export function getToolMaxRounds(env = process.env) {
  // 工具调用轮数上限。★ 默认 0 = 不限制。
  //
  // 循环本来就会在模型停止调工具时自然退出,想让它停随时点「停止生成」。
  // 以前默认 5,读一个中等项目光探索就吃满,模型被硬切在半路只留一句
  // 「让我继续」—— 用户消耗了上游资源却拿不到结论。Claude Code / Codex / openworker
  // 都不设这种硬顶。
  //
  // 仍然允许显式配一个正数(1..1000)来封顶,给受控/演示环境用;
  // 设 0 或不设 = 无限制。前端另有一个极高的死循环护栏。
  const raw = Number(env.TOOL_MAX_ROUNDS)
  if (!Number.isFinite(raw) || raw <= 0) return 0
  if (raw > 1000) return 0
  return Math.floor(raw)
}

export function hasVisionContent(messages = []) {
  return messages.some((message) =>
    Array.isArray(message?.content) &&
    message.content.some((part) => part?.type === 'image_url' || part?.type === 'input_image' || part?.image_url)
  )
}

// ★ DEFAULT_MODEL_CONTEXT_WINDOW / parseContextWindowMap 已移入
// server/utils/endpointProfile.js —— 上下文窗口的解析(含按模型映射、
// 本地/云端默认值、下限)现在只有那一处实现,避免两边漂移。

function resolveContextProfile({ modelName, modelProviderId = '', env = process.env } = {}) {
  const runtimeEnv = env && typeof env === 'object' ? env : process.env
  const selectedModel = String(modelName || runtimeEnv.MODEL_NAME || '').trim()
  const requestedProviderId = String(modelProviderId || '').trim()
  const config = resolveModelConfigForModel({
    modelName: selectedModel,
    providerId: requestedProviderId,
    env: runtimeEnv,
  })
  if (requestedProviderId && !config.configured) {
    throw Object.assign(
      new Error('所选模型 Provider 无法从当前运行时环境解析。'),
      {
        code: 'MODEL_PROVIDER_BINDING_MISSING',
        statusCode: 409,
        retryable: false,
        providerId: requestedProviderId,
        modelName: selectedModel || null,
      },
    )
  }
  // ★ 交给端点画像统一解析。
  //
  // 原来默认值是 1_000_000 —— 用户没配 MODEL_CONTEXT_WINDOWS 时,压缩阈值
  // 被算成 80 万 token,对着一个 8k 窗口的本地模型**主动压缩永远不会触发**,
  // 直接一头撞进上游的 400。而且原来还有 `>= 4096` 的硬下限,
  // 真有 2k/4k 窗口的小模型也配不下去。
  // 现在本地默认 8192、云端默认 128k,且允许配到 1024。
  return { config, profile: profileForRuntimeConfig(config, runtimeEnv) }
}

export function getModelContextWindow(input = {}) {
  return resolveContextProfile(input).profile.contextWindow
}

export function supportsVisionModel(modelName = '', env = process.env, baseUrl = '', overrides = {}) {
  return resolveEndpointProfile({ baseUrl, modelName, env, overrides }).supportsVision
}

/**
 * 这个模型能不能用 function calling。
 * 口径和 supportsVisionModel 对齐:白名单一旦设置就是精确名单,
 * 没设置则回落到端点画像的推断(见 endpointProfile.js 的 KIND_CAPABILITIES)。
 */
export function supportsToolsModel(modelName = '', env = process.env, baseUrl = '') {
  return resolveEndpointProfile({ baseUrl, modelName, env }).supportsTools
}

export function getModelStatus(env = process.env) {
  const config = loadModelConfig(env)
  if (!config.configured) {
    return {
      ok: true,
      configured: false,
      code: MODEL_CONFIG_MISSING_CODE,
      message: MODEL_CONFIG_MISSING_MESSAGE,
      toolMaxRounds: getToolMaxRounds(env),
    }
  }

  const status = {
    ok: true,
    configured: true,
    modelName: config.modelName,
    baseUrlMasked: maskOutboundUrl(config.baseUrl),
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    toolMaxRounds: getToolMaxRounds(env),
  }

  const models = getVisibleModels(env, config.modelName, config.providerId)
  if (models.length) {
    status.models = models
    const activeModel = models.find((model) => model.active) || models[0]
    status.contextWindow = activeModel.contextWindow
    status.contextWindowSource = activeModel.contextWindowSource
    status.contextWindowEstimated = activeModel.contextWindowEstimated
    if (activeModel.contextWindowSourceUrl) status.contextWindowSourceUrl = activeModel.contextWindowSourceUrl
    if (activeModel.contextWindowVerifiedAt) status.contextWindowVerifiedAt = activeModel.contextWindowVerifiedAt
    if (activeModel.maxOutputTokens) status.maxOutputTokens = activeModel.maxOutputTokens
  }
  return status
}

let diagnosticsRuntimePromise = null

async function loadDiagnosticsRuntime() {
  diagnosticsRuntimePromise ||= Promise.all([
    import('./modelSystemDiagnostics.js'),
    import('./modelRequestBuilder.js'),
  ]).then(([diagnostics, requestBuilder]) => diagnostics.createModelSystemDiagnostics({
    loadModelConfig,
    getModelStatus,
    supportsStreamUsage: requestBuilder.supportsStreamUsage,
  }))
  return diagnosticsRuntimePromise
}

export async function getSystemDiagnostics(options = {}) {
  const runDiagnostics = await loadDiagnosticsRuntime()
  return runDiagnostics(options)
}

export function getVisibleModels(env = process.env, defaultModel = '', defaultProviderId = '') {
  const providers = getModelProviders(env)
  const providerModelEntries = providers.flatMap((provider) => provider.models.map((name) => ({
    name,
    provider: provider.id,
    providerLabel: provider.label,
  })))
  const names = providerModelEntries.length
    ? providerModelEntries.map((entry) => entry.name)
    : parseModelList(env.MODEL_NAMES || defaultModel)
  return buildVisibleModelCatalog({
    names,
    defaultModel,
    defaultProviderId,
    providerModelEntries,
    resolveProfile: (name, providerId) => profileForRuntimeConfig(
      resolveModelConfigForModel({ modelName: name, providerId, env }),
      env,
    ),
  })
}

export function pickAllowedModel({ requestedModel, requestedProviderId = '', config, env }) {
  const models = getVisibleModels(env, config.modelName)
  const normalizedProviderId = String(requestedProviderId || '').trim()
  if (!requestedModel) return config.modelName
  const allowed = models.some((item) => (
    item.name === requestedModel
    && (!normalizedProviderId || item.provider === normalizedProviderId)
  ))
  if (!allowed) {
    const providerHint = normalizedProviderId ? `（Provider: ${normalizedProviderId}）` : ''
    throw new Error(`模型 ${requestedModel}${providerHint} 不在后端允许列表中`)
  }
  return requestedModel
}
