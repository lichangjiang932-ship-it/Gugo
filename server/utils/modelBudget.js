import assert from 'node:assert/strict'
import { normalizeTurnLocale } from '../../shared/turnLocale.js'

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

function insufficientSpace(locale) {
  const error = new RangeError(normalizeTurnLocale(locale) === 'en'
    ? 'Insufficient output budget. Use /compact to shorten the context or /effort low to reduce reasoning effort.'
    : '可用输出预算不足，请用 /compact 压缩上下文，或用 /effort low 降低思考强度。')
  error.code = 'CONTEXT_LENGTH_EXCEEDED'
  error.status = 413
  error.modelRequestOutcome = 'not_sent'
  error.retryable = false
  throw error
}

const MAX_EFFORT_OUTPUT = 128 * 1024
const MAX_THINKING_SHARE = 0.8
const MAX_VISIBLE_TARGET_SHARE = 0.8
const MAX_FIXED_THINKING_SHARE = 0.7
const thinkingAllowances = new Map([
  ['minimal', 1024], ['low', 2048], ['medium', 8192],
  ['high', 16384], ['ultra', 24576], ['xhigh', 24576],
])

function allocateOutput(cap, effort, ceiling, override, env) {
  const level = normalize(effort)
  const desired = envTokens(override.desiredOutputTokens, 1)
    ?? envTokens(env.AGENT_DESIRED_OUTPUT_TOKENS, 1)
  // At max effort target 128 Ki combined tokens. Keep at least one fifth
  // available for visible content and tool arguments in the estimate.
  const fullEffort = level === 'max' || level === 'persistent'
  const fixed = cap.thinkingMode === 'fixed_budget'
  const thinkingLimit = Math.floor(ceiling * (fixed ? MAX_FIXED_THINKING_SHARE : MAX_THINKING_SHARE))
  const nominalAllowance = fullEffort ? Math.floor(MAX_EFFORT_OUTPUT * MAX_THINKING_SHARE) : thinkingAllowances.get(level)
  const allowance = nominalAllowance == null ? undefined : Math.min(nominalAllowance, thinkingLimit)
  // Clamp each target before combining them. The wire ceiling already includes
  // the remaining context, provider limits and any smaller retry override.
  const visibleTarget = desired ?? (fullEffort ? MAX_EFFORT_OUTPUT - nominalAllowance : allowance ? 8192 : undefined)
  const desiredOutputTokens = visibleTarget == null ? undefined
    : Math.min(visibleTarget, Math.floor(ceiling * MAX_VISIBLE_TARGET_SHARE))
  let requestedThinking = 0
  if (effort && level !== 'none') {
    if (fixed) {
      const fallback = cap.defaults?.maxOutputTokens ? cap.defaults.maxOutputTokens / 2 : ceiling / 2
      requestedThinking = cap.effortToBudget?.[effort] ?? (nominalAllowance >= 16384 ? allowance : fallback)
    } else {
      requestedThinking = allowance ?? (desiredOutputTokens ? Math.ceil(desiredOutputTokens * 2 / 3) : ceiling * 0.4)
    }
    requestedThinking = Math.min(requestedThinking, thinkingLimit)
  }
  // Retry overrides already specify a combined total. Never add reasoning twice.
  let maxTokens = ceiling
  if (desiredOutputTokens && override.maxTokens == null) {
    // Leave enough room for the provider's fixed budget under the 70% guard.
    const minimumTotal = fixed ? Math.ceil(requestedThinking * 10 / 7) : 512
    maxTokens = Math.min(ceiling, Math.max(512, minimumTotal, desiredOutputTokens + Math.ceil(requestedThinking)))
  }
  // On a tight request keep the 40% estimate, then give extra space to
  // reasoning once the visible target fits. Fixed defaults follow the model.
  const target = fixed && !desired ? undefined : desiredOutputTokens
  if (target) {
    const room = Math.max(maxTokens * 0.4, maxTokens - target)
    requestedThinking = Math.min(requestedThinking, room)
  }
  return { maxTokens, desiredOutputTokens, requestedThinking }
}

function planThinking(cap, effort, maxTokens, requestedThinking, locale) {
  if (!effort) return { thinkingParams: {}, estimatedThinkingTokens: 0 }
  if (cap.thinkingMode === 'fixed_budget') {
    if (!requestedThinking) return { thinkingParams: { thinking: { type: 'disabled' } }, estimatedThinkingTokens: 0 }
    const budget = Math.max(1, Math.floor(Math.min(requestedThinking, maxTokens * 7 / 10)))
    if (maxTokens - budget < 256) insufficientSpace(locale)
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
  const estimatedThinkingTokens = Math.floor(Math.min(requestedThinking, maxTokens * MAX_THINKING_SHARE, maxTokens - 256))
  return { thinkingParams, estimatedThinkingTokens }
}

export function planBudget(cap, inputTokens, effort, override = {}, env = process.env) {
  // A static 4K reserve can consume the entire window of a local model.
  const safetyMargin = envTokens(env.AGENT_BUDGET_SAFETY_MARGIN, 0)
    ?? Math.min(cap.defaults?.safetyMargin ?? 4096, Math.floor(cap.contextWindow / 8))
  const estimatedInputTokens = Math.ceil(inputTokens)
  assert(Number.isSafeInteger(estimatedInputTokens) && inputTokens >= 0)
  assert(Number.isSafeInteger(safetyMargin) && safetyMargin >= 0)
  const available = cap.contextWindow - estimatedInputTokens - safetyMargin
  const ceiling = Math.floor(Math.min(
    cap.maxOutputTokens, available, override.maxTokens ?? Infinity, override.outputLimit ?? Infinity,
    envTokens(env.AGENT_MAX_OUTPUT_TOKENS, 1) ?? Infinity,
  ))
  if (ceiling < 512) insufficientSpace(override.locale)

  const requested = override.effort ?? effort ?? (normalize(env.AGENT_EFFORT_LEVEL) || cap.defaults?.effort) ?? 'medium'
  const selected = resolveEffort(cap, requested)
  const level = override.reduceEffort ? lowerEffort(cap, selected) : selected
  const { maxTokens, desiredOutputTokens, requestedThinking } = allocateOutput(cap, level, ceiling, override, env)
  assert(Number.isSafeInteger(maxTokens) && maxTokens > 0 && maxTokens <= cap.maxOutputTokens)
  assert(estimatedInputTokens + maxTokens + safetyMargin <= cap.contextWindow)
  const thinking = planThinking(cap, level, maxTokens, requestedThinking, override.locale)
  const estimatedOutputTokens = maxTokens - thinking.estimatedThinkingTokens
  const percent = (100 * estimatedInputTokens / cap.contextWindow).toFixed(1)
  const detail = cap.thinkingMode === 'fixed_budget'
    ? `thinking_budget=${thinking.estimatedThinkingTokens} / max_tokens=${maxTokens} (${Math.round(100 * thinking.estimatedThinkingTokens / maxTokens)}%)`
    : `max_tokens=${maxTokens} thinking=${cap.thinkingMode}`
  const allocation = `output≈${estimatedOutputTokens} thinking≈${thinking.estimatedThinkingTokens}`
  const budgetSummary = `model=${cap.modelId} effort=${level ?? 'none'} ${detail} ${allocation} input≈${estimatedInputTokens} context=${cap.contextWindow} (${percent}%)`
  return {
    model: cap.modelId, contextWindow: cap.contextWindow, effort: level, safetyMargin,
    desiredOutputTokens, estimatedOutputTokens,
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
  if (['tool_use', 'tool_call', 'function_call', 'refusal'].includes(block?.type)) return true
  if (['thinking', 'reasoning', 'redacted_thinking'].includes(block?.type)) return false
  if (Array.isArray(block?.content)) return block.content.some(hasOutput)
  return nonempty(block?.text)
}

function onlyReasoningUsage(usage) {
  const output = Number(usage?.completionTokens ?? usage?.output_tokens ?? usage?.completion_tokens)
  const thinking = Number(usage?.reasoningTokens ?? usage?.output_tokens_details?.reasoning_tokens
    ?? usage?.completion_tokens_details?.reasoning_tokens)
  if (!Number.isSafeInteger(thinking) || thinking <= 0) return false
  return Number.isNaN(output) || (Number.isSafeInteger(output) && output >= thinking && output - thinking <= 1)
}

export function classifyResponse(resp) {
  const data = resp?.response ?? resp
  const choice = data?.choices?.[0]
  const finish = data?.incomplete_details?.reason ?? data?.finishReason ?? data?.finish_reason
    ?? choice?.finish_reason ?? data?.stop_reason
  const lengthStop = ['length', 'max_tokens', 'max_output_tokens'].includes(finish)
  // Some compatible endpoints finish with stop after returning only thoughts.
  // Never infer a retry from a disconnection, refusal or an unknown status.
  if (!lengthStop && !['stop', 'completed', 'end_turn'].includes(finish)) return 'normal'

  const sources = [data, choice, choice?.message, choice?.delta, data.message].filter(Boolean)
  const blocks = sources.flatMap(item => [item.content, item.output, item.text, item.output_text]).flat()
  if (blocks.some(hasOutput) || sources.some(item =>
    item.toolCalls?.length || item.tool_calls?.length || nonempty(item.function_call) || nonempty(item.refusal))) {
    return lengthStop ? 'output_truncated' : 'normal'
  }
  if (blocks.some(block => ['thinking', 'reasoning', 'redacted_thinking'].includes(block?.type))
    || sources.some(item => item.hasNativeReasoning || item.reasoningChars > 0 || onlyReasoningUsage(item.usage)
      || [item.reasoning, item.reasoningContent, item.reasoning_content, item.thinking].some(nonempty))) {
    return 'reasoning_exhausted'
  }
  return lengthStop ? 'other_error' : 'normal'
}

function lowerEffort(cap, effort) {
  if (cap.deepSeekThinking && cap.effortLevels.includes('none')) return 'none'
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
    return capability.defaults?.maxOutputTokens ?? MAX_EFFORT_OUTPUT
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
  const english = normalizeTurnLocale(locale) === 'en'
  const index = effortLevels.indexOf(plan.effort)
  const contextBound = plan.remainingTokens === 0
  const action = index > 0 ? '/effort ' + effortLevels[0] : contextBound ? '/compact' : null
  const reasoning = kind === 'reasoning_exhausted'
  const detail = 'model=' + plan.model + ' effort=' + (plan.effort || 'none') + ' max_tokens=' + plan.maxTokens + ' type=' + kind
  const next = english
    ? (action ? 'Try ' + action + '.' : 'Choose a model with lower reasoning effort or a larger output allowance.')
    : (action ? '请使用 ' + action + ' 后重试。' : '请切换到支持更低思考强度或更大输出预算的模型。')
  const message = english
    ? (reasoning ? 'Reasoning exhausted the output budget.' : 'Output was truncated.') + ' ' + detail + '. ' + next
    : (reasoning ? '推理耗尽了输出预算。' : '输出达到长度上限。') + detail + '。' + next
  return Object.assign(new Error(message), { code: 'AGENT_BUDGET_EXHAUSTED', kind, retryable: false })
}

// Each attempt starts from the plan that produced the latest response.
export function nextBudgetOverride(cap, plan, kind, attempt) {
  if (![1, 2].includes(attempt) || !['reasoning_exhausted', 'output_truncated'].includes(kind)) return null
  if (kind === 'reasoning_exhausted' && cap.deepSeekThinking && plan.effort === 'none') return null
  let { effort, maxTokens } = plan
  if (kind === 'reasoning_exhausted' || attempt === 2) {
    effort = lowerEffort(cap, effort)
  }
  if (kind === 'output_truncated' || attempt === 2 || effort === plan.effort) {
    maxTokens = Math.min(Math.ceil(maxTokens * 1.25), cap.maxOutputTokens, plan.maxTokens + (plan.remainingTokens ?? Infinity))
  }
  // An unchanged pure-reasoning retry cannot recover the missing answer.
  if (kind === 'reasoning_exhausted' && effort === plan.effort && maxTokens === plan.maxTokens) return null
  return { effort, maxTokens }
}
