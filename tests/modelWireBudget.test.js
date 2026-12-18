import assert from 'node:assert/strict'
import test from 'node:test'
import { buildModelProviderRequest } from '../server/adapters/modelRequestBuilder.js'
import { getModelWireDiagnostics } from '../server/adapters/modelWireDiagnostics.js'
import { registerOpenAIResponsesAdapter } from '../server/llm/adapters/openaiResponses.js'
import { estimateContextTokens } from '../server/services/contextCompactionMetrics.js'

registerOpenAIResponsesAdapter()
const capability = {
  modelId: 'example', contextWindow: 32000, maxOutputTokens: 12000,
  thinkingMode: 'effort_only', effortLevels: ['low', 'high'],
}

function build(kind, budgetContext, maxTokens = 0, modelName = 'example') {
  const baseUrl = 'https://example.test/v1'
  const request = buildModelProviderRequest({
    config: { modelName, baseUrl, maxTokens },
    profile: { kind, supportsTools: true },
    messages: [{ role: 'system', content: 'Use the tool.' }, { role: 'user', content: 'Read it.' }],
    tools: [{ type: 'function', function: { name: 'read', description: 'Read a file' } }],
    env: { AGENT_MAX_OUTPUT_TOKENS: '10000', AGENT_EFFORT_LEVEL: 'low' },
    actionProfile: { model: modelName, baseUrl, effort: 'none' },
    budgetContext,
  })
  assert.equal(getModelWireDiagnostics(request).bodyBytes, Buffer.byteLength(request.init.body))
  return JSON.parse(request.init.body)
}

for (const [kind, model, field] of [
  ['openai-compatible', 'example', 'max_tokens'],
  ['openai-compatible', 'gpt-5', 'max_completion_tokens'],
  ['openai-responses', 'example', 'max_output_tokens'],
  ['anthropic', 'example', 'max_tokens'],
  ['gemini', 'example', 'maxOutputTokens'],
]) {
  test(`${kind} ${field} budgets mapped system, messages and tools once before diagnostics`, () => {
    const plans = []
    const cap = kind === 'anthropic' ? { ...capability, thinkingMode: 'fixed_budget' } : capability
    const body = build(kind, {
      capability: cap, effort: 'high', onPlan: plan => plans.push(plan),
    }, 0, model)
    assert.equal(plans.length, 1)
    const [plan] = plans
    const system = body.system ?? body.instructions ?? body.systemInstruction
    const messages = body.messages ?? body.input ?? body.contents
    const input = system ? [{ role: 'system', content: system }, ...messages] : messages
    assert.ok(body.tools.length)
    assert.equal(plan.estimatedInputTokens, estimateContextTokens(input, body.tools))
    assert.equal(plan.maxTokens, 10000)
    assert.equal((body.generationConfig ?? body)[field], plan.maxTokens)
    if (field !== 'max_tokens') assert.equal(body.max_tokens, undefined)
    if (kind === 'openai-compatible') assert.equal(body.reasoning_effort, 'high')
    else assert.equal(body.reasoning_effort, undefined)
    if (kind === 'openai-responses') assert.equal(body.reasoning.effort, 'high')
    if (kind === 'gemini') assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'HIGH')
    if (kind === 'anthropic') assert.equal(body.thinking.budget_tokens, plan.estimatedThinkingTokens)
  })
}

test('retry and configured caps use the smaller limit without modifying the override', () => {
  const override = Object.freeze({ maxTokens: 5000, effort: 'low' })
  const context = { capability, effort: 'high', override }
  assert.equal(build('openai-compatible', context, '3000').max_tokens, 3000)
  const retry = build('openai-compatible', context, 7000)
  assert.equal(retry.max_tokens, 5000)
  assert.equal(retry.reasoning_effort, 'low')
})

test('overfull input propagates the planner error before publishing a plan', () => {
  assert.throws(() => build('anthropic', {
    capability: { ...capability, contextWindow: 4100 }, onPlan: assert.fail,
  }), { code: 'CONTEXT_LENGTH_EXCEEDED' })
})

test('a max-only control request uses a bounded first allowance and leaves room for output recovery', () => {
  const cap = { ...capability, effortLevels: ['max'], defaults: { effort: 'max', maxOutputTokens: 24576 }, maxOutputTokens: 393216 }
  const tools = [{ type: 'function', function: { name: 'draft_text', parameters: {
    type: 'object', properties: { text: { type: 'string', maxLength: 1600 } },
  } } }]
  const send = override => JSON.parse(buildModelProviderRequest({
    config: { modelName: 'example', baseUrl: 'https://example.test/v1' },
    profile: { kind: 'openai-compatible', supportsTools: true },
    messages: [{ role: 'user', content: 'Create a page.' }], tools, budgetContext: { capability: cap, override },
  }).init.body)
  assert.equal(send().max_tokens, 24576)
  tools[0].function.parameters.properties.text.maxLength = 1300
  assert.equal(send().max_tokens, 24576)
  assert.equal(send().tools[0].function.parameters.properties.text.maxLength, 1300)
  assert.equal(send({ maxTokens: 3000 }).max_tokens, 3000)
})

test('legacy requests retain protocol defaults and action effort independently of Agent env', () => {
  const chat = build('openai-compatible')
  assert.equal(chat.max_tokens, undefined)
  assert.equal(chat.reasoning_effort, 'none')
  assert.equal(build('openai-compatible', undefined, 600, 'gpt-5').max_completion_tokens, 600)
  assert.equal(build('anthropic').max_tokens, 8192)
  assert.equal(build('openai-responses').max_output_tokens, 8192)
  assert.equal(build('gemini').generationConfig.maxOutputTokens, undefined)
  assert.equal(build('gemini', undefined, 600).generationConfig.maxOutputTokens, 600)
})
