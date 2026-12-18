import assert from 'node:assert/strict'

const effortOrder = ['none', 'minimal', 'low', 'medium', 'high', 'ultra', 'xhigh', 'max']

function normalize(value) {
  return String(value ?? '').trim().toLowerCase()
}

function resolveEffort(cap, requested) {
  const levels = cap.effortLevels ?? []
  if (cap.thinkingMode === 'none' || !levels.length) return undefined
  const key = normalize(requested)
  const direct = levels.find(level => normalize(level) === key)
  if (direct) return direct

  const alias = cap.effortAlias?.[key]
  const mapped = levels.find(level => normalize(level) === normalize(alias))
  const rank = effortOrder.indexOf(key)
  const fallback = levels.findLast(level => {
    const index = effortOrder.indexOf(normalize(level))
    return index >= 0 && index < rank
  })
  const selected = mapped ?? fallback ?? levels[0]
  console.warn('budget.effort', { model: cap.modelId, requested: key, selected })
  return selected
}

function envTokens(value, minimum) {
  if (!normalize(value)) return undefined
  const count = Number(value)
  return Number.isSafeInteger(count) && count >= minimum ? count : undefined
}

function insufficientSpace() {
  const error = new RangeError('可用输出预算不足，请用 /compact 压缩上下文，或用 /effort low 降低思考强度。')
  error.code = 'CONTEXT_LENGTH_EXCEEDED'
  error.status = 413
  error.modelRequestOutcome = 'not_sent'
  error.retryable = false
  throw error
}

function planThinking(cap, effort, maxTokens) {
  if (!effort) return { thinkingParams: {}, estimatedThinkingTokens: 0 }
  if (cap.thinkingMode === 'fixed_budget') {
    const requested = cap.effortToBudget?.[effort] ?? (cap.defaults?.maxOutputTokens ?? maxTokens) / 2
    const budget = Math.max(1, Math.floor(Math.min(requested, maxTokens * 7 / 10)))
    if (maxTokens - budget < 256) insufficientSpace()
    assert(Number.isSafeInteger(budget) && budget < maxTokens && maxTokens - budget >= 256)
    return {
      thinkingParams: { thinking: { type: 'enabled', budget_tokens: budget } },
      estimatedThinkingTokens: budget,
    }
  }
  assert(['adaptive', 'effort_only'].includes(cap.thinkingMode))
  const thinkingParams = cap.thinkingMode === 'adaptive'
    ? { thinking: { type: 'adaptive' }, output_config: { effort } }
    : { reasoning_effort: effort }
  return { thinkingParams, estimatedThinkingTokens: Math.floor(maxTokens * 0.4) }
}

export function planBudget(cap, inputTokens, effort, override = {}, env = process.env) {
  const safetyMargin = envTokens(env.AGENT_BUDGET_SAFETY_MARGIN, 0) ?? cap.defaults?.safetyMargin ?? 4096
  const estimatedInputTokens = Math.ceil(inputTokens)
  assert(Number.isSafeInteger(estimatedInputTokens) && inputTokens >= 0)
  assert(Number.isSafeInteger(safetyMargin) && safetyMargin >= 0)
  const available = cap.contextWindow - estimatedInputTokens - safetyMargin
  const maxTokens = Math.floor(Math.min(
    cap.maxOutputTokens, available, override.maxTokens ?? Infinity,
    envTokens(env.AGENT_MAX_OUTPUT_TOKENS, 1) ?? Infinity,
  ))
  if (maxTokens < 512) insufficientSpace()
  assert(Number.isSafeInteger(maxTokens) && maxTokens > 0 && maxTokens <= cap.maxOutputTokens)
  assert(estimatedInputTokens + maxTokens + safetyMargin <= cap.contextWindow)

  const requested = override.effort ?? effort ?? (normalize(env.AGENT_EFFORT_LEVEL) || cap.defaults?.effort) ?? 'medium'
  const selected = resolveEffort(cap, requested)
  const level = override.reduceEffort ? lowerEffort(cap, selected) : selected
  const thinking = planThinking(cap, level, maxTokens)
  const percent = (100 * estimatedInputTokens / cap.contextWindow).toFixed(1)
  const detail = cap.thinkingMode === 'fixed_budget'
    ? `thinking_budget=${thinking.estimatedThinkingTokens} / max_tokens=${maxTokens} (${Math.round(100 * thinking.estimatedThinkingTokens / maxTokens)}%)`
    : `max_tokens=${maxTokens} thinking=${cap.thinkingMode}`
  const budgetSummary = `model=${cap.modelId} effort=${level ?? 'none'} ${detail} input≈${estimatedInputTokens} context=${cap.contextWindow} (${percent}%)`
  return {
    model: cap.modelId, contextWindow: cap.contextWindow, effort: level, safetyMargin,
    remainingTokens: available - maxTokens, estimatedInputTokens, maxTokens, ...thinking, budgetSummary,
  }
}

export function applyBudget(body, plan, field = 'max_tokens') {
  for (const name of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    if (name !== field) delete body[name]
  }
  const params = { ...plan.thinkingParams }
  if (params.output_config) params.output_config = { ...body.output_config, ...params.output_config }
  return Object.assign(body, { [field]: plan.maxTokens }, params)
}

function nonempty(value) {
  if (typeof value === 'string') return Boolean(value.trim())
  if (Array.isArray(value)) return value.some(nonempty)
  return Boolean(value && typeof value === 'object' && Object.keys(value).length)
}

function hasOutput(block) {
  if (typeof block === 'string') return nonempty(block)
  if (['tool_use', 'tool_call', 'function_call'].includes(block?.type)) return true
  if (['thinking', 'reasoning', 'redacted_thinking'].includes(block?.type)) return false
  if (Array.isArray(block?.content)) return block.content.some(hasOutput)
  return nonempty(block?.text)
}

export function classifyResponse(resp) {
  const choice = resp?.choices?.[0]
  const finish = resp?.finishReason ?? resp?.finish_reason ?? choice?.finish_reason
    ?? resp?.stop_reason ?? resp?.incomplete_details?.reason
  if (!['length', 'max_tokens', 'max_output_tokens'].includes(finish)) return 'normal'

  const sources = [resp, choice, choice?.message, resp.message].filter(Boolean)
  const blocks = sources.flatMap(item => [item.content, item.output, item.text, item.output_text]).flat()
  if (blocks.some(hasOutput) || sources.some(item =>
    item.toolCalls?.length || item.tool_calls?.length || nonempty(item.function_call))) return 'output_truncated'
  if (blocks.some(block => ['thinking', 'reasoning', 'redacted_thinking'].includes(block?.type))
    || sources.some(item => item.hasNativeReasoning || item.reasoningChars > 0 || item.usage?.reasoningTokens > 0
      || [item.reasoning, item.reasoningContent, item.reasoning_content, item.thinking].some(nonempty))) {
    return 'reasoning_exhausted'
  }
  return 'other_error'
}

function lowerEffort(cap, effort) {
  const index = cap.effortLevels?.indexOf(effort)
  return index > 0 ? cap.effortLevels[index - 1] : effort
}

// A local pre-action cancellation already has a single reserved retry. When
// a route only supports max, it cannot lower effort. Give that attempt up to
// 25% more room within the operator's hard guard, never on repetition.
export function recoveryReasoningWindow(chars, capability, recovery, env) {
  if (recovery !== 'limit' || !(chars > 0) || capability?.effortLevels?.length !== 1
    || capability.effortLevels[0] !== 'max' || String(env.MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()) return chars
  const hard = Number(env.MODEL_EXECUTION_REASONING_MAX_CHARS ?? env.MODEL_REASONING_MAX_CHARS)
  const ceiling = Number.isSafeInteger(hard) && hard > 0 ? hard - 1 : Infinity
  return Math.max(chars, Math.min(ceiling, Math.floor(chars * 1.25)))
}

// Schema maxLength constrains the emitted string, not the reasoning tokens
// charged by the provider before that string. Keep the budgets independent.
export function initialStepLimit(capability, tools) {
  if (capability.effortLevels.length !== 1 || capability.effortLevels[0] !== 'max' || tools?.length !== 1) return undefined
  const tool = tools[0]?.function
  if (['manage_todos', 'set_deliverables', 'draft_text'].includes(tool?.name)) {
    return capability.defaults?.maxOutputTokens
  }
  return undefined
}

export function draftReasoningWindow(chars, capability, tools, env) {
  if (!capability || !(chars > 0) || tools?.[0]?.function?.name !== 'draft_text'
    || String(env.MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()) return chars
  const allowance = initialStepLimit(capability, tools)
  if (!allowance) return chars
  // A max-only route cannot use a lower effort on a second attempt. Allow
  // this request to reach the budgeted response while retaining hard stops.
  const hard = Number(env.MODEL_EXECUTION_REASONING_MAX_CHARS ?? env.MODEL_REASONING_MAX_CHARS)
  const ceiling = Number.isSafeInteger(hard) && hard > 0 ? hard - 1 : Infinity
  return Math.max(chars, Math.min(ceiling, capability.maxOutputTokens * 3, allowance * 3))
}

export function budgetStopError({ plan, kind, effortLevels }, locale) {
  const index = effortLevels.indexOf(plan.effort)
  const contextBound = plan.remainingTokens === 0
  const action = index > 0 ? '/effort ' + effortLevels[0] : contextBound ? '/compact' : null
  const reasoning = kind === 'reasoning_exhausted'
  const detail = 'model=' + plan.model + ' effort=' + (plan.effort || 'none') + ' max_tokens=' + plan.maxTokens
  const next = locale === 'en'
    ? (action ? 'Try ' + action + '.' : 'Choose a model with lower reasoning effort or a larger output allowance.')
    : (action ? '请使用 ' + action + ' 后重试。' : '请切换到支持更低思考强度或更大输出预算的模型。')
  const message = locale === 'en'
    ? (reasoning ? 'Reasoning exhausted the output budget.' : 'Output was truncated.') + ' ' + detail + '. ' + next
    : (reasoning ? '推理耗尽了输出预算。' : '输出达到长度上限。') + detail + '。' + next
  return Object.assign(new Error(message), { code: 'AGENT_BUDGET_EXHAUSTED', kind, retryable: false })
}

// Each attempt starts from the plan that produced the latest response.
export function nextBudgetOverride(cap, plan, kind, attempt) {
  if (![1, 2].includes(attempt) || !['reasoning_exhausted', 'output_truncated'].includes(kind)) return null
  let { effort, maxTokens } = plan
  if (kind === 'reasoning_exhausted' || attempt === 2) {
    effort = lowerEffort(cap, effort)
  }
  if (kind === 'output_truncated' || attempt === 2 || effort === plan.effort) {
    maxTokens = Math.min(Math.ceil(maxTokens * 1.25), cap.maxOutputTokens, plan.maxTokens + (plan.remainingTokens ?? Infinity))
  }
  return { effort, maxTokens }
}
