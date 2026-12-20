import { randomUUID } from 'node:crypto'
import { normalizeTurnLocale } from '../../shared/turnLocale.js'
import { buildUserModelEnv } from '../services/modelProviderStore.js'
import { logger } from '../utils/logger.js'
import { getModelProviders, resolveModelConfigForModel } from './modelProviderConfig.js'
import { resolveModelCapability } from './modelRuntimeCatalog.js'
import { planBudget } from './modelBudget.js'

// Only display data and explicit effort overrides live here. Durable retry
// state is part of the owning turn checkpoint, never shared across turns.
const sessions = new Map()
const warming = new WeakSet()

function stateFor(owner, sessionId, config) {
  const key = JSON.stringify([owner, sessionId, config.providerId || 'default', config.modelName])
  const state = sessions.get(key) || { revision: '', effort: undefined }
  sessions.delete(key)
  sessions.set(key, state)
  if (sessions.size > 1024) sessions.delete(sessions.keys().next().value)
  return state
}

function selectedEffort(state, cap, env, actionProfile, config) {
  if (cap.effortLevels.includes(state.effort)) return state.effort
  const configured = String(env.AGENT_EFFORT_LEVEL || env.MODEL_REASONING_EFFORT || '').trim()
  if (configured) return configured
  if (actionProfile?.model === config.modelName && actionProfile.baseUrl === config.baseUrl
    && env.GUGO_ADAPTIVE_TOOL_EFFORT !== '0' && cap.effortLevels.includes(actionProfile.effort)) return actionProfile.effort
  return cap.defaults.effort
}

export async function sessionBudget({ userId, sessionId = '', modelName, modelProviderId, effort, locale, env = process.env, fetchImpl }) {
  const runtime = buildUserModelEnv({ userId, env })
  const config = resolveModelConfigForModel({ modelName, providerId: modelProviderId, env: runtime })
  const cap = await resolveModelCapability({ userId, modelName: config.modelName, modelProviderId, env: runtime, fetchImpl })
  const state = stateFor(userId, sessionId, config)
  if (effort !== undefined) {
    const selected = cap.effortLevels.find(level => level.toLowerCase() === effort.trim().toLowerCase())
    if (!selected) {
      const english = normalizeTurnLocale(locale) === 'en'
      const message = cap.effortLevels.length
        ? (english ? 'Available reasoning levels: ' : '可选思考档位为 ') + cap.effortLevels.join(', ')
        : (english ? 'This model does not support reasoning effort selection.' : '该模型不支持选择思考档位。')
      throw Object.assign(new Error(message), { statusCode: 400 })
    }
    state.effort = selected
    state.revision = randomUUID()
    state.plan = undefined
  }
  const level = selectedEffort(state, cap, runtime, null, config)
  const plan = state.plan || planBudget(cap, 0, level, { outputLimit: config.maxTokens || undefined, locale }, runtime)
  return { ok: true, model: cap.modelId, effort: cap.effortLevels.includes(level) ? level : plan.effort || 'none',
    effortLevels: cap.effortLevels, plan, source: state.plan ? state.source : cap.source }
}

export function warmBudgetCatalog(env) {
  if (!env || warming.has(env)) return
  warming.add(env)
  const providers = getModelProviders(env)
  if (!providers.length && env.MODEL_NAME && env.MODEL_BASE_URL) {
    void resolveModelCapability({ modelName: env.MODEL_NAME, env }).catch(() => {})
  }
  for (const provider of providers) {
    if (!provider.baseUrl || !provider.models.length) continue
    void resolveModelCapability({ modelProviderId: provider.id, modelName: provider.models[0], env })
      .catch(() => {}) // Selected requests resolve the profile independently.
  }
}

export async function agentContextWindow(input) {
  const cap = await resolveModelCapability(input)
  const config = resolveModelConfigForModel({ modelName: cap.modelId, providerId: input.modelProviderId, env: input.env })
  if (cap.effortLevels.length === 1 && cap.effortLevels[0] === 'max') {
    input.onActionProfile?.({ model: cap.modelId, fixedEffort: 'max' })
  } else if (cap.source === 'api' && cap.effortLevels.includes('none')) {
    input.onActionProfile?.({ model: cap.modelId, baseUrl: config.baseUrl, effort: 'none' })
  }
  return cap.contextWindow
}

export async function requestBudgetContext({ config, env, scope, actionProfile, retry, signal, fetchImpl, onReceipt }) {
  const capability = await resolveModelCapability({
    env, signal, modelName: config.modelName, modelProviderId: config.providerId === 'default' ? '' : config.providerId,
    catalogUserId: scope.userId, catalogProviderId: config.providerId || scope.modelProviderId,
    modelConfigRevision: scope.revision, fetchImpl,
  })
  const ceilings = [config.maxTokens, env.AGENT_MAX_OUTPUT_TOKENS].map(Number)
    .filter(limit => Number.isSafeInteger(limit) && limit > 0)
  const state = stateFor(scope.userId, scope.sessionId, config)
  const revision = state.revision
  const sameBinding = retry?.model === config.modelName && retry.provider === (config.providerId || '')
  const effortChanged = sameBinding && Boolean(revision) && retry.revision !== revision
  const matching = sameBinding && !effortChanged
  return {
    capability, locale: scope.locale, effort: selectedEffort(state, capability, env, actionProfile, config),
    override: matching ? retry.override : {},
    onPlan(plan) {
      if (revision === state.revision) {
        state.plan = plan
        state.source = capability.source
      }
      logger.info('budget.plan', { model: plan.model, inputTokens: plan.estimatedInputTokens,
        maxTokens: plan.maxTokens, thinking: plan.thinkingParams, summary: plan.budgetSummary })
      onReceipt({ plan, revision, provider: config.providerId || '', effortLevels: capability.effortLevels,
        ...(capability.deepSeekThinking ? { deepSeekThinking: true } : {}),
        maxOutputTokens: Math.min(capability.maxOutputTokens, ...ceilings), attempt: effortChanged ? 0 : (retry?.attempt ?? 0) })
    },
  }
}
