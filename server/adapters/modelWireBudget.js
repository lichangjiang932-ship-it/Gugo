import { estimateContextTokens } from '../services/contextCompactionMetrics.js'
import { applyBudget, initialStepLimit, planBudget } from './modelBudget.js'

function outputField(protocol) {
  if (protocol === 'completion') return 'max_completion_tokens'
  if (protocol === 'openai-responses') return 'max_output_tokens'
  if (protocol === 'gemini') return 'maxOutputTokens'
  return 'max_tokens'
}

export function applyLegacyOutputLimit(body, maxTokens, protocol) {
  if (protocol === 'vision-assist') maxTokens = 600
  const limit = Number(maxTokens)
  const target = protocol === 'gemini' ? body.generationConfig : body
  if (Number.isFinite(limit) && limit > 0) target[outputField(protocol)] = limit
  else if (protocol === 'anthropic' || protocol === 'openai-responses') target[outputField(protocol)] = 8192
  return body
}

export function legacyBoostLimit(current, requested) {
  if (!(current > 0) || !Number.isFinite(requested) || requested <= 0) return current
  return Math.max(current, Math.min(Math.floor(requested), 32_000))
}

function estimateWireInput(body) {
  const messages = body.messages ?? body.input ?? body.contents ?? []
  const system = body.system ?? body.instructions ?? body.systemInstruction
  const input = system ? [{ role: 'system', content: system }, ...messages] : messages
  return estimateContextTokens(input, body.tools)
}

function applyProtocolBudget(body, plan, protocol) {
  const field = outputField(protocol)
  if (protocol === 'gemini') {
    const budget = plan.thinkingParams.thinking?.budget_tokens
    const thinkingParams = {}
    if (budget) thinkingParams.thinkingConfig = { thinkingBudget: budget }
    else if (plan.effort) thinkingParams.thinkingConfig = { thinkingLevel: plan.effort.toUpperCase() }
    applyBudget(body.generationConfig, { ...plan, thinkingParams }, field)
    return
  }
  applyBudget(body, plan, field)
  if (protocol === 'openai-responses' && body.reasoning_effort) {
    body.reasoning = { ...body.reasoning, effort: body.reasoning_effort }
    delete body.reasoning_effort
    delete body.temperature
  }
  if (protocol === 'anthropic' && body.thinking) delete body.temperature
}

export function applyModelWireBudget(request, { budgetContext, config, env, tools }, protocol) {
  const { capability, effort, override, onPlan } = budgetContext
  const limits = { ...override }
  limits.locale ??= budgetContext.locale
  limits.desiredOutputTokens ??= budgetContext.desiredOutputTokens ?? config.desiredOutputTokens
  const initial = limits.maxTokens == null ? initialStepLimit(capability, tools) : undefined
  const configured = Number(config.maxTokens)
  limits.outputLimit = Math.min(
    limits.outputLimit ?? Infinity, initial ?? Infinity,
    Number.isFinite(configured) && configured > 0 ? configured : Infinity,
  )
  // Keep the request identity used by registered adapters and replay state.
  // Built-ins defer encoding until after budgeting. Registered adapters may return JSON.
  const raw = request.init.body
  const body = typeof raw === 'string' ? JSON.parse(raw) : raw
  const plan = planBudget(capability, estimateWireInput(body), effort, limits, env)
  if (capability.deepSeekThinking && plan.effort && protocol !== 'openai-responses') {
    const enabled = plan.effort !== 'none'
    delete body.reasoning_effort
    plan.thinkingParams = { thinking: { type: enabled ? 'enabled' : 'disabled' } }
    if (!enabled) plan.estimatedThinkingTokens = 0
    else if (protocol === 'anthropic') plan.thinkingParams.output_config = { effort: plan.effort }
    else plan.thinkingParams.reasoning_effort = plan.effort
  }
  applyProtocolBudget(body, plan, protocol)
  request.init.body = JSON.stringify(body)
  onPlan?.(plan)
}
