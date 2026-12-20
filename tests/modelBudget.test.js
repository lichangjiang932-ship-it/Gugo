import assert from 'node:assert/strict'
import test from 'node:test'
import { extractUsage } from '../server/adapters/modelProviderResponse.js'
import { applyBudget, classifyResponse, nextBudgetOverride, planBudget, recoveryReasoningWindow } from '../server/adapters/modelBudget.js'

const cap = {
  modelId: 'gpt-5', contextWindow: 40000, maxOutputTokens: 8192,
  thinkingMode: 'effort_only', effortLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
  defaults: { effort: 'medium' },
}

test('model limits, safety margin and summary use the supplied capability', () => {
  const plan = planBudget(cap, 1000, undefined, { maxTokens: 16000 }, {})
  assert.equal(plan.safetyMargin, 4096)
  assert.equal(plan.remainingTokens, 40000 - 1000 - 4096 - 8192)
  assert.equal(plan.estimatedInputTokens, 1000)
  assert.match(plan.budgetSummary, /model=gpt-5 effort=medium max_tokens=8192 .*input≈1000 context=40000 \(2.5%\)/)
  const body = { model: cap.modelId, max_completion_tokens: 16000 }
  assert.equal(applyBudget(body, plan), body)
  assert.deepEqual(body, { model: cap.modelId, max_tokens: 8192, reasoning_effort: 'medium' })
})

test('the reserved short-step retry respects exact model levels, repetition and explicit character guards', () => {
  const maxOnly = { ...cap, effortLevels: ['max'] }
  assert.equal(planBudget(cap, 100, 'high', { reduceEffort: true }, {}).effort, 'medium')
  assert.equal(planBudget(maxOnly, 100, 'max', { reduceEffort: true }, {}).effort, 'max')
  assert.equal(recoveryReasoningWindow(12000, maxOnly, 'limit', {}), 15000)
  assert.equal(recoveryReasoningWindow(12000, maxOnly, 'repetition', {}), 12000)
  assert.equal(recoveryReasoningWindow(12000, maxOnly, 'limit', { MODEL_EXECUTION_REASONING_MAX_CHARS: '13000' }), 12999)
  assert.equal(recoveryReasoningWindow(12000, maxOnly, 'limit', { MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS: '12000' }), 12000)
  assert.equal(recoveryReasoningWindow(12000, cap, 'limit', {}), 12000)
})

test('environment limits apply to overrides and explicit effort wins over environment', () => {
  const env = { AGENT_EFFORT_LEVEL: 'low', AGENT_MAX_OUTPUT_TOKENS: '2000', AGENT_BUDGET_SAFETY_MARGIN: '0' }
  const plan = planBudget(cap, 38000, undefined, {}, env)
  assert.equal(plan.effort, 'low')
  assert.equal(plan.safetyMargin, 0)
  assert.equal(plan.remainingTokens, 0)
  assert.equal(planBudget(cap, 0, 'high', { maxTokens: 3000 }, env).maxTokens, 2000)
  assert.equal(planBudget(cap, 0, 'high', {}, env).effort, 'high')
  assert.equal(planBudget(cap, 0, 'high', { effort: 'MEDIUM' }, env).effort, 'medium')
})

test('small windows scale the default reserve and respect explicit margins', () => {
  for (const contextWindow of [1024, 2048, 4096, 8192]) {
    const small = { ...cap, contextWindow, defaults: { safetyMargin: 4096 } }
    const plan = planBudget(small, 256, 'low', {}, {})
    assert.equal(plan.safetyMargin, contextWindow / 8)
    assert.equal(plan.maxTokens + plan.safetyMargin + 256, contextWindow)
    assert.throws(() => planBudget(small, contextWindow - 511, 'low', {}, {}), { code: 'CONTEXT_LENGTH_EXCEEDED' })
    assert.throws(() => planBudget(small, 256, 'low', {}, { AGENT_BUDGET_SAFETY_MARGIN: String(contextWindow) }),
      { code: 'CONTEXT_LENGTH_EXCEEDED' })
  }
})

test('8K and 16K windows clamp visible targets and reasoning to the effective ceiling', () => {
  for (const contextWindow of [8192, 16384]) {
    const input = 1025
    const ceiling = contextWindow - contextWindow / 8 - input
    for (const thinkingMode of ['adaptive', 'effort_only', 'fixed_budget']) {
      const model = { ...cap, contextWindow, thinkingMode, maxOutputTokens: 131072,
        effortLevels: ['high', 'max'], effortToBudget: { high: 65536, max: 131072 } }
      for (const effort of ['high', 'max']) {
        for (const override of [{}, { desiredOutputTokens: 100000 }, { maxTokens: 2049 }]) {
          const plan = planBudget(model, input, effort, override, {})
          const limit = override.maxTokens ?? ceiling
          assert.equal(plan.maxTokens, limit)
          assert.ok(plan.desiredOutputTokens > 0 && plan.desiredOutputTokens <= Math.floor(limit * 0.8))
          const share = thinkingMode === 'fixed_budget' ? 0.7 : 0.8
          assert.ok(plan.estimatedThinkingTokens <= Math.floor(limit * share))
          assert.equal(plan.estimatedThinkingTokens + plan.estimatedOutputTokens, limit)
          assert.ok(plan.estimatedOutputTokens >= 256)
        }
      }
    }
  }
})

test('local budget errors preserve rejection metadata and use the request locale', () => {
  const fixed = { ...cap, thinkingMode: 'fixed_budget', effortToBudget: { high: 16000 } }
  for (const maxTokens of [511, 512]) {
    for (const [locale, message] of [['en-US', /output budget.*compact/i], ['zh-CN', /输出预算不足.*compact/]]) {
      assert.throws(() => planBudget(fixed, 0, 'high', { maxTokens, locale }, {}), {
        code: 'CONTEXT_LENGTH_EXCEEDED', status: 413, modelRequestOutcome: 'not_sent', retryable: false, message,
      })
    }
  }
})

test('context and override must allow at least 512 output tokens', () => {
  for (const input of [39000, 40000 - 4096 - 511]) {
    assert.throws(() => planBudget(cap, input, 'low', {}, {}), { code: 'CONTEXT_LENGTH_EXCEEDED', message: /compact/ })
  }
  assert.throws(() => planBudget(cap, 0, 'low', { maxTokens: 511 }, {}), { code: 'CONTEXT_LENGTH_EXCEEDED' })
  const plain = { ...cap, thinkingMode: 'none', effortLevels: [] }
  const plan = planBudget(plain, 40000 - 4096 - 512, 'high', {}, {})
  assert.equal(plan.estimatedThinkingTokens, 0)
  assert.deepEqual(applyBudget({}, plan, 'max_completion_tokens'), { max_completion_tokens: 512 })
})

test('adaptive request uses model effort and preserves output format', () => {
  const plan = planBudget({ ...cap, thinkingMode: 'adaptive' }, 0, 'high', { maxTokens: 2000 }, {})
  assert.equal(plan.estimatedThinkingTokens, 800)
  const body = { output_config: { format: 'json' } }
  assert.deepEqual(applyBudget(body, plan, 'max_output_tokens'), {
    max_output_tokens: 2000, thinking: { type: 'adaptive' }, output_config: { effort: 'high', format: 'json' },
  })
})

test('fixed budgets respect both 70% and minimum visible output', () => {
  const fixed = { ...cap, thinkingMode: 'fixed_budget', maxOutputTokens: 16000,
    defaults: { maxOutputTokens: 4000 }, effortToBudget: { high: 16000, low: 256 } }
  const plan = planBudget(fixed, 0, 'high', {}, {})
  assert.deepEqual(plan.thinkingParams, { thinking: { type: 'enabled', budget_tokens: 11200 } })
  assert.match(plan.budgetSummary, /thinking_budget=11200 .*70%/)
  assert.equal(planBudget(fixed, 0, 'medium', {}, {}).estimatedThinkingTokens, 2000)
  assert.equal(planBudget(fixed, 0, 'low', { maxTokens: 512 }, {}).estimatedThinkingTokens, 256)
  assert.throws(() => planBudget(fixed, 0, 'high', { maxTokens: 512 }, {}), { code: 'CONTEXT_LENGTH_EXCEEDED' })
})

test('high effort reserves reasoning separately from visible output on custom routes', () => {
  const custom = { ...cap, modelId: 'custom', contextWindow: 128000, maxOutputTokens: 96000,
    effortLevels: ['none', 'high', 'ultra', 'xhigh', 'max'] }
  for (const [effort, tokens] of [['high', 16384], ['ultra', 24576], ['xhigh', 24576]]) {
    const plan = planBudget(custom, 500, effort, {}, {})
    assert.equal(plan.desiredOutputTokens, 8192)
    assert.equal(plan.estimatedOutputTokens, 8192)
    assert.equal(plan.estimatedThinkingTokens, tokens)
    assert.equal(plan.maxTokens, 8192 + tokens)
    assert.equal(plan.remainingTokens, 128000 - 500 - 4096 - plan.maxTokens)
    assert.deepEqual(plan.thinkingParams, { reasoning_effort: effort })
  }
  const large = { ...custom, contextWindow: 1000000, maxOutputTokens: 393216 }
  const max = planBudget(large, 55009, 'max', {}, {})
  assert.equal(max.maxTokens, 131072)
  assert.equal(max.estimatedThinkingTokens + max.estimatedOutputTokens, max.maxTokens)
  assert.equal(planBudget(custom, 500, 'max', {}, {}).maxTokens, 96000)
  assert.equal(planBudget(large, 980000, 'max', {}, {}).maxTokens, 15904)
  assert.equal(planBudget(large, 500, 'max', {}, { AGENT_MAX_OUTPUT_TOKENS: '60000' }).maxTokens, 60000)
  const off = planBudget(custom, 0, 'none', {}, { AGENT_DESIRED_OUTPUT_TOKENS: '3000' })
  assert.equal(off.maxTokens, 3000)
  assert.equal(off.estimatedThinkingTokens, 0)
})

test('fixed and adaptive allocations honor visible targets and combined limits', () => {
  const model = { ...cap, maxOutputTokens: 32000 }
  const fixed = { ...model, thinkingMode: 'fixed_budget', effortToBudget: { high: 12000 } }
  const target = { desiredOutputTokens: 6000 }
  const plan = planBudget(fixed, 0, 'high', target, { AGENT_DESIRED_OUTPUT_TOKENS: '2000' })
  assert.equal(plan.maxTokens, 18000)
  assert.equal(plan.thinkingParams.thinking.budget_tokens, 12000)
  const smallTarget = planBudget(fixed, 0, 'high', { desiredOutputTokens: 2000 }, {})
  assert.equal(smallTarget.maxTokens, Math.ceil(12000 * 10 / 7))
  assert.equal(smallTarget.thinkingParams.thinking.budget_tokens, 12000)
  const bounded = planBudget(fixed, 0, 'high', target, { AGENT_MAX_OUTPUT_TOKENS: '15000' })
  assert.equal(bounded.thinkingParams.thinking.budget_tokens, 9000)
  assert.equal(bounded.estimatedOutputTokens, 6000)
  const adaptive = { ...model, thinkingMode: 'adaptive' }
  const tight = planBudget(adaptive, 40000 - 4096 - 15000, 'high', target, {})
  assert.equal(tight.remainingTokens, 0)
  assert.equal(tight.estimatedThinkingTokens, 9000)
  assert.equal(tight.estimatedOutputTokens, 6000)
  assert.equal(planBudget(adaptive, 0, 'high', { ...target, maxTokens: 26000 }, {}).maxTokens, 26000)
})

test('aliases and unsupported levels warn once per adjustment', t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const deep = { ...cap, effortLevels: ['low', 'high', 'max'], effortAlias: { medium: 'high', xhigh: 'invalid' } }
  assert.equal(planBudget(deep, 0, 'medium', {}, {}).thinkingParams.reasoning_effort, 'high')
  assert.equal(planBudget(deep, 0, 'xhigh', {}, {}).effort, 'high')
  assert.equal(planBudget(cap, 0, 'ultra', {}, {}).effort, 'high')
  assert.equal(warn.mock.callCount(), 3)
})

test('length classification prioritizes visible output and tool calls over reasoning', () => {
  const base = { finish_reason: 'length', content: [], reasoning: ['trace'] }
  assert.equal(classifyResponse(base), 'reasoning_exhausted')
  assert.equal(classifyResponse({ ...base, finish_reason: 'stop', content: 'done' }), 'normal')
  assert.equal(classifyResponse({ ...base, content: [{ type: 'text', text: 'hello' }] }), 'output_truncated')
  assert.equal(classifyResponse({ finishReason: 'length', toolCalls: [{}], reasoning: 'trace' }), 'output_truncated')
  assert.equal(classifyResponse({ choices: [{ finish_reason: 'length', message: { reasoning_content: 'trace' } }] }), 'reasoning_exhausted')
  assert.equal(classifyResponse({ stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: 'trace' }] }), 'reasoning_exhausted')
  assert.equal(classifyResponse({ finish_reason: 'length', content: '  ', reasoning: [] }), 'other_error')
})

test('a model pinned to its only effort level gets headroom on the first reasoning retry', () => {
  const only = { ...cap, effortLevels: ['max'] }
  const plan = planBudget(only, 200, 'max', { maxTokens: 2400 }, {})
  assert.deepEqual(nextBudgetOverride(only, plan, 'reasoning_exhausted', 1), { effort: 'max', maxTokens: 3000 })
})

test('retry steps use the last effective plan and stop after two retries', () => {
  const initial = planBudget(cap, 0, 'high', { maxTokens: 4000 }, {})
  for (const kind of ['reasoning_exhausted', 'output_truncated']) {
    const first = nextBudgetOverride(cap, initial, kind, 1)
    const exhausted = kind === 'reasoning_exhausted'
    assert.deepEqual(first, exhausted ? { effort: 'medium', maxTokens: 4000 } : { effort: 'high', maxTokens: 5000 })
    const latest = planBudget(cap, 0, 'high', first, {})
    assert.deepEqual(nextBudgetOverride(cap, latest, kind, 2),
      exhausted ? { effort: 'low', maxTokens: 5000 } : { effort: 'medium', maxTokens: 6250 })
    assert.equal(nextBudgetOverride(cap, latest, kind, 3), null)
  }
  for (const kind of ['normal', 'other_error']) assert.equal(nextBudgetOverride(cap, initial, kind, 1), null)
  const limited = planBudget(cap, 35000, 'none', {}, {})
  assert.deepEqual(nextBudgetOverride(cap, limited, 'output_truncated', 2), { effort: 'none', maxTokens: 904 })
})

test('usage-only reasoning exhaustion is distinct from partial tool output and ordinary truncation', () => {
  const usage = { input_tokens: 12, output_tokens: 8192, output_tokens_details: { reasoning_tokens: 8191 } }
  const data = { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage, output: [] }
  assert.equal(classifyResponse({ response: data }), 'reasoning_exhausted')
  assert.equal(classifyResponse({ finishReason: 'stop', reasoning: 'thought' }), 'reasoning_exhausted')
  assert.equal(classifyResponse({ finishReason: 'stop', refusal: 'declined', reasoning: 'thought' }), 'normal')
  assert.equal(classifyResponse({ finishReason: 'stop', reasoning: 'thought', toolCalls: [{}] }), 'normal')
  assert.equal(classifyResponse({ reasoning: 'thought' }), 'normal')
  assert.equal(classifyResponse({ finishReason: 'length', usage: extractUsage(data) }), 'reasoning_exhausted')
  assert.equal(classifyResponse({ ...data, output: [{ type: 'function_call' }] }), 'output_truncated')
  assert.equal(classifyResponse({ ...data, usage: { ...usage, output_tokens: 9000 } }), 'other_error')
  assert.equal(classifyResponse({ choices: [{ finish_reason: 'length', delta: { tool_calls: [{}] } }], usage }), 'output_truncated')
  const direct = { ...cap, deepSeekThinking: true, effortLevels: ['none', 'low', 'high', 'max'] }
  const plan = planBudget(direct, 0, 'max', {}, {})
  assert.equal(nextBudgetOverride(direct, plan, 'reasoning_exhausted', 1).effort, 'none')
  assert.equal(planBudget(direct, 0, 'max', { reduceEffort: true }, {}).effort, 'none')
})
