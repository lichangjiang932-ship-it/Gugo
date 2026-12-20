import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildModelProviderRequest } from '../server/adapters/modelRequestBuilder.js'
import { callBackgroundModelWithTools } from '../server/adapters/modelInvocationRuntime.js'
import { getModelWireDiagnostics } from '../server/adapters/modelWireDiagnostics.js'
import { registerOpenAIResponsesAdapter } from '../server/llm/adapters/openaiResponses.js'
import { estimateContextTokens } from '../server/services/contextCompactionMetrics.js'

registerOpenAIResponsesAdapter()
const capability = {
  modelId: 'example', contextWindow: 32000, maxOutputTokens: 12000,
  thinkingMode: 'effort_only', effortLevels: ['low', 'high'],
}

function build(kind, budgetContext, maxTokens = 0, modelName = 'example', prompt = 'Read it.') {
  const baseUrl = 'https://example.test/v1'
  const request = buildModelProviderRequest({
    config: { modelName, baseUrl, maxTokens },
    profile: { kind, supportsTools: true },
    messages: [{ role: 'system', content: 'Use the tool.' }, { role: 'user', content: prompt }],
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
  test(kind + ' ' + model + ' serializes the complete budgeted vision request once', t => {
    const payload = Buffer.alloc(1024, 42).toString('base64')
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + payload } }
    const stringify = JSON.stringify
    let encodings = 0
    t.mock.method(JSON, 'stringify', (value, ...args) => {
      if (value?.messages || value?.contents || value?.input) encodings += 1
      return stringify(value, ...args)
    })
    const request = buildModelProviderRequest({
      config: { modelName: model, baseUrl: 'https://example.test/v1' },
      profile: { kind, supportsVision: true }, env: {},
      messages: [{ role: 'user', content: [image] }],
      budgetContext: { capability, effort: 'low' },
    })
    assert.equal(encodings, 1)
    assert.ok(request.init.body.includes(payload))
    const body = JSON.parse(request.init.body)
    assert.ok((body.generationConfig ?? body)[field] > 0)
  })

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

test('a visible target reaches the wire once and stays inside the configured total', () => {
  const plans = []
  const context = {
    capability: { ...capability, thinkingMode: 'fixed_budget', effortToBudget: { high: 4000 } },
    effort: 'high', desiredOutputTokens: 3000, onPlan: plan => plans.push(plan),
  }
  const body = build('anthropic', context, 9000)
  assert.equal(body.max_tokens, 7000)
  assert.equal(body.thinking.budget_tokens, 4000)
  assert.equal(plans[0].estimatedOutputTokens, 3000)
  assert.equal(build('anthropic', context, 6000).max_tokens, 6000)
  assert.equal(plans[1].estimatedThinkingTokens, 3000)
})

test('retry and configured caps use the smaller limit without modifying the override', () => {
  const override = Object.freeze({ maxTokens: 5000, effort: 'low' })
  const context = { capability, effort: 'high', override }
  assert.equal(build('openai-compatible', context, '3000').max_tokens, 3000)
  const retry = build('openai-compatible', context, 7000)
  assert.equal(retry.max_tokens, 5000)
  assert.equal(retry.reasoning_effort, 'low')
})

test('overfull input propagates the planner error before publishing a plan', () => {
  const small = { ...capability, contextWindow: 4100 }
  assert.ok(build('anthropic', { capability: small }).max_tokens >= 512)
  assert.throws(() => build('anthropic', {
    capability: small, locale: 'en', onPlan: assert.fail,
  }, 0, 'example', 'large input '.repeat(3000)), { code: 'CONTEXT_LENGTH_EXCEEDED', message: /output budget/i })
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

test('subagent background requests allocate custom model reasoning inside explicit caps', async () => {
  const modelName = 'custom-reasoner'
  const env = {
    MODEL_BASE_URL: 'http://127.0.0.1:3425/v1', MODEL_NAME: modelName, MODEL_API_KEY: 'test',
    AGENT_EFFORT_LEVEL: 'high', AGENT_DESIRED_OUTPUT_TOKENS: '4096', MODEL_MAX_TOKENS: '30000',
  }
  const requests = []
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ data: [{
      id: modelName, context_length: 128000, max_output_tokens: 64000, reasoning_levels: ['low', 'high'],
    }] })
    requests.push(JSON.parse(init.body))
    return Response.json({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] })
  }
  for (const maxTokens of [undefined, 9000]) {
    await callBackgroundModelWithTools({
      budgetScope: { userId: 'budget-test', sessionId: 'subagent' }, env, modelName, maxTokens, fetchImpl,
      messages: [{ role: 'user', content: 'Summarize.' }], tools: [],
    })
  }
  assert.deepEqual(requests.map(body => body.max_tokens), [20480, 9000])
  assert.ok(requests.every(body => body.reasoning_effort === 'high'))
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
