import { normalizeTurnLocale } from '../../shared/turnLocale.js'
import { authenticateRequest } from '../middleware.js'
import { readJson, sendJson } from '../utils.js'
import { getSession, isSessionIdOccupied } from '../services/sessionStore.js'
import { buildUserModelEnv } from '../services/modelProviderStore.js'
import { getModelProviders, loadModelConfig, parseModelList } from '../adapters/modelProviderConfig.js'
import { resolveModelProviderRuntimeKey } from '../utils/modelProviderRuntimeBinding.js'

function allowedModel(userId, input, env) {
  const runtimeEnv = buildUserModelEnv({ userId, env })
  const modelName = input.modelName?.trim() || loadModelConfig(runtimeEnv).modelName
  const modelProviderId = input.modelProviderId?.trim() || ''
  const key = resolveModelProviderRuntimeKey(modelProviderId, runtimeEnv)
  const providers = getModelProviders(runtimeEnv)
  if (providers.length) {
    const matches = providers.filter(provider =>
      (!key || provider.id === key) && provider.baseUrl && provider.models.includes(modelName))
    if (matches.length !== 1) return null
    return { modelName, modelProviderId: modelProviderId || matches[0].id }
  }

  // A single legacy endpoint may expose several names without a provider ID.
  const names = parseModelList(runtimeEnv.MODEL_NAMES || runtimeEnv.MODEL_NAME)
  if (key || !names.includes(modelName) || !loadModelConfig(runtimeEnv).configured) return null
  return { modelName, modelProviderId }
}

export async function handleAgentBudgetRequest(req, res, { env = process.env, sessionBudget } = {}) {
  const locale = normalizeTurnLocale(req.headers['accept-language']?.split(/[,;]/, 1)[0])
  const english = locale === 'en'
  const fail = (status, error) => sendJson(res, status, { ok: false, error })
  const userId = authenticateRequest(req)
  if (!userId) return fail(401, english ? 'Please sign in first.' : '请先登录')
  if (req.method !== 'GET' && req.method !== 'POST') return fail(405, english ? 'Method not allowed.' : '不支持的请求方法')

  const writing = req.method === 'POST'
  let input
  try {
    input = writing ? await readJson(req) : Object.fromEntries(new URL(req.url, 'http://localhost').searchParams)
  } catch (error) {
    if (error.statusCode === 413) return fail(413, english ? 'Request body too large.' : '请求体过大')
    return fail(400, english ? 'Invalid request format.' : '请求格式错误')
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || ['sessionId', 'modelName', 'modelProviderId'].some(field =>
      input[field] !== undefined && typeof input[field] !== 'string')) {
    return fail(400, english ? 'Invalid session or model parameters.' : '会话或模型参数格式错误')
  }
  if (writing && (typeof input.effort !== 'string' || !input.effort.trim())) {
    return fail(400, english ? 'Specify a reasoning effort level.' : '请指定思考强度')
  }

  const sessionId = input.sessionId?.trim() || ''
  const effort = writing ? input.effort.trim() : undefined
  try {
    if (sessionId && !getSession({ userId, sessionId })) {
      const draftId = /^(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|session-\d{13}-[a-z0-9]{1,16})$/iu
      if (!draftId.test(sessionId) || isSessionIdOccupied({ sessionId })) return fail(404, english ? 'Session not found.' : '会话不存在')
    }
    const model = allowedModel(userId, input, env)
    if (!model) return fail(400, english ? 'Select a configured model and provider.' : '请选择已配置的模型和服务商')
    const run = sessionBudget ?? (await import('../adapters/agentBudgetRuntime.js')).sessionBudget
    const result = await run({ userId, sessionId, ...model, effort, env, ...(english ? { locale } : {}) })
    return sendJson(res, result.ok ? 200 : 400, result)
  } catch (error) {
    if (error.code === 'CONTEXT_LENGTH_EXCEEDED' && error.modelRequestOutcome === 'not_sent') return fail(413, error.message)
    if (error.statusCode === 400) return fail(400, error.message)
    return fail(500, english ? 'Unable to load the model budget.' : '无法获取模型预算')
  }
}
