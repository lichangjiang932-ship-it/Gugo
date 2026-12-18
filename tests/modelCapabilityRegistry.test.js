import assert from 'node:assert/strict'
import test from 'node:test'
import { applyModelWireBudget } from '../server/adapters/modelWireBudget.js'
import { resolve } from 'node:path'
import {
  getModelContextWindow, getTurnContextWindow, resolveModelCapability, snapshotCapability,
} from '../server/adapters/modelRuntimeCatalog.js'

const home = resolve('tests/fixtures/empty-capability-home')
const modelName = 'group/deepseek'
const env = {
  GUGO_HOME: home, MODEL_NAME: modelName,
  MODEL_BASE_URL: 'http://127.0.0.1:3425/v1', MODEL_API_KEY: 'test-key',
}
const input = { env, modelName, userId: 'owner', modelConfigRevision: 1 }
const row = {
  id: modelName, magpie_label: 'Step-5-Preview · routing group',
  context_window: 1000000, context_length: 1000000, max_input_tokens: 1000000,
  max_output_tokens: 393216, reasoning_levels: ['max'], supported_parameters: ['tools', 'tool_choice', 'reasoning'],
}

test('snapshots match exact model ids under custom provider names and return independent copies', () => {
  const group = snapshotCapability(modelName, 'magpie')
  assert.deepEqual(group.effortLevels, row.reasoning_levels)
  assert.equal(group.defaults.effort, 'max')
  assert.equal(group.maxOutputTokens, row.max_output_tokens)
  assert.equal(group.contextWindow, row.context_length)
  assert.equal(snapshotCapability('claude-opus-4-7', 'private').thinkingMode, 'adaptive')
  assert.equal(snapshotCapability('claude-sonnet-4-6').effortToBudget.high, 16000)
  assert.equal(snapshotCapability('qwen3-235b').effortToBudget.medium, 8192)
  assert.equal(snapshotCapability('gpt-5', 'custom').provider, 'custom')
  const deepseek = snapshotCapability('deepseek-reasoner')
  deepseek.effortAlias.medium = 'changed'
  assert.equal(snapshotCapability('deepseek-reasoner').effortAlias.medium, 'high')
  for (const id of ['constructor', '__proto__', 'gpt-5-custom', 'group/other']) {
    assert.equal(snapshotCapability(id, 'magpie'), null)
  }
})

test('Magpie shares a bounded probe with turn discovery and refreshes the exact advertised levels', async t => {
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    return Response.json({ data: [calls.length === 1 ? row : {
      ...row, max_output_tokens: 8192, reasoning_levels: ['none', 'high'],
    }] })
  }
  const [cap, window] = await Promise.all([
    resolveModelCapability(input, fetchImpl), getTurnContextWindow(input, fetchImpl),
  ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, env.MODEL_BASE_URL + '/models')
  assert.equal(calls[0].options.headers, undefined)
  assert.equal(calls[0].options.redirect, 'error')
  assert.equal(window, 65536)
  assert.equal(cap.contextWindow, 1000000)
  assert.equal(cap.source, 'api')
  cap.effortLevels.push('invalid')
  assert.deepEqual((await resolveModelCapability(input, fetchImpl)).effortLevels, ['max'])
  now += 30001
  const next = await resolveModelCapability(input, fetchImpl)
  assert.equal(next.maxOutputTokens, 8192)
  assert.deepEqual(next.effortLevels, ['none', 'high'])
  assert.ok(next.effortLevels.includes(next.defaults.effort))
  for (const change of [{ userId: 'other' }, { catalogProviderId: 'two' }, { modelConfigRevision: 2 }]) {
    await resolveModelCapability({ ...input, ...change }, fetchImpl)
  }
  assert.equal(calls.length, 5)
})

test('custom provider applies partial API bounds over model snapshot and isolates credentials', async () => {
  const providerEnv = {
    GUGO_HOME: home, MODEL_PROVIDERS: 'proxy', MODEL_PROVIDER_PROXY_MODELS: 'gpt-5',
    MODEL_PROVIDER_PROXY_BASE_URL: 'https://example.com/v1', MODEL_PROVIDER_PROXY_API_KEY: 'one',
  }
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push([url, options.headers.Authorization])
    return Response.json({ data: [{ id: 'gpt-5', max_output_tokens: 8192 }] })
  }
  const read = key => resolveModelCapability({
    modelProviderId: 'proxy', modelName: 'gpt-5', fetchImpl,
    env: { ...providerEnv, MODEL_PROVIDER_PROXY_API_KEY: key },
  })
  const cap = await read('one')
  assert.equal(cap.source, 'api')
  assert.equal(cap.maxOutputTokens, 8192)
  assert.equal(cap.contextWindow, 400000)
  assert.equal(cap.thinkingMode, 'effort_only')
  await read('one')
  await read('two')
  assert.deepEqual(calls, [['https://example.com/v1/models', 'Bearer one'], ['https://example.com/v1/models', 'Bearer two']])
})

test('unknown model inherits the endpoint window and fails closed on thinking', async () => {
  const unknown = { modelName: 'unknown', env: { GUGO_HOME: home, MODEL_BASE_URL: 'https://example.com/v1' } }
  const cap = await resolveModelCapability(unknown, async () => { throw new Error('offline') })
  assert.equal(cap.source, 'fallback')
  assert.equal(cap.contextWindow, getModelContextWindow(unknown))
  assert.ok(cap.contextWindow > 5000 + cap.defaults.safetyMargin)
  assert.equal(cap.thinkingMode, 'none')
  assert.deepEqual(cap.effortLevels, [])
  assert.equal(cap.maxOutputTokens, 4096)
})

test('duplicate or unmarked group rows fall back, explicit empty levels disable thinking', async () => {
  for (const data of [[row, row], [{ ...row, magpie_label: null }], []]) {
    const cap = await resolveModelCapability(input, async () => Response.json({ data }))
    assert.equal(cap.source, 'snapshot')
  }
  const cap = await resolveModelCapability(input, async () => Response.json({ data: [{
    ...row, reasoning_levels: [], context_length: 32000,
  }] }))
  assert.equal(cap.thinkingMode, 'none')
  assert.equal(cap.defaults.effort, undefined)
  assert.equal(cap.contextWindow, 32000)
})

test('DeepSeek direct Flash has real effort controls even with an ID-only catalog', async () => {
  const id = 'deepseek-flash'
  const resolveFlash = (host, levels, revision) => resolveModelCapability({
    modelName: id, env: { ...env, MODEL_NAME: id, MODEL_BASE_URL: host }, modelConfigRevision: revision,
  }, async () => Response.json({ data: [{ id, reasoning_levels: levels }] }))
  const host = 'https://api.deepseek.com'
  const capability = await resolveFlash(host, undefined, 1)
  assert.deepEqual(capability.effortLevels, ['none', 'low', 'high', 'max'])
  assert.equal(capability.defaults.effort, 'high')
  for (const effort of capability.effortLevels) {
    const request = { init: { body: JSON.stringify({ messages: [], reasoning_effort: 'high' }) } }
    applyModelWireBudget(request, { budgetContext: { capability, effort }, config: {}, env: {} }, 'chat')
    const body = JSON.parse(request.init.body)
    assert.equal(body.thinking.type, effort === 'none' ? 'disabled' : 'enabled')
    assert.equal(body.reasoning_effort, effort === 'none' ? undefined : effort)
  }
  assert.deepEqual((await resolveFlash(host, ['low', 'high'], 2)).effortLevels, ['low', 'high'])
  assert.deepEqual((await resolveFlash('https://example.com', undefined, 3)).effortLevels, [])
})
