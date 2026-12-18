import assert from 'node:assert/strict'
import test from 'node:test'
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
