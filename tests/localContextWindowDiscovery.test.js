import assert from 'node:assert/strict'
import test from 'node:test'

import {
  discoverLmStudioEndpoint,
  lmStudioCatalogUrl,
  parseLmStudioCatalog,
} from '../server/adapters/lmStudioNative.js'
import { buildProviderOverrides, normalizeReadinessEntry } from '../server/services/modelProviderConfig.js'
import { getModelContextWindow, getTurnContextWindow } from '../server/adapters/modelRuntimeCatalog.js'
import { resolveEndpointProfile } from '../server/utils/endpointProfile.js'

const CATALOG = {
  data: [
    { id: 'prism-ml/bonsai-27b', state: 'loaded', max_context_length: 32768, loaded_context_length: 8192 },
    { id: 'qwen/qwen3.5-9b', state: 'not-loaded', max_context_length: 131072, loaded_context_length: null },
    { id: 'broken-model', state: 'loaded', max_context_length: null, loaded_context_length: null },
  ],
}

const modelNameForProbe = 'group/isolated'
const probeEnv = { MODEL_NAME: modelNameForProbe, MODEL_BASE_URL: 'http://127.0.0.1:3425/v1' }
const probeInput = { modelName: modelNameForProbe, env: probeEnv, userId: 'owner', modelConfigRevision: 1 }

function catalogResponse(modelName = modelNameForProbe) {
  return Response.json({ data: [{
    id: modelName, magpie_label: 'Test', context_length: 32768, max_input_tokens: 16384,
    tool_call: true, supported_parameters: ['reasoning'], reasoning_levels: ['none'],
  }] })
}

test('concurrent local discovery shares only catalog facts and respects each caller’s action policy', async () => {
  let calls = 0
  const fetchImpl = async () => { calls += 1; return catalogResponse() }
  const actions = []
  const input = { ...probeInput, onActionProfile: value => actions.push(value) }
  const values = await Promise.all([
    getTurnContextWindow(input, fetchImpl),
    getTurnContextWindow({ ...input, env: { ...probeEnv, MODEL_REASONING_EFFORT: 'high' } }, fetchImpl),
  ])
  assert.deepEqual(values, [16384, 16384])
  assert.equal(calls, 1)
  assert.deepEqual(actions, [{ model: modelNameForProbe, baseUrl: probeEnv.MODEL_BASE_URL, effort: 'none' }])
  assert.equal(await getTurnContextWindow(input, fetchImpl), 16384)
  assert.equal(actions.length, 2)
  assert.equal(await getTurnContextWindow({ ...input, env: { ...probeEnv, MODEL_CONTEXT_WINDOW: '4096' } }, fetchImpl), 4096)
  assert.equal(calls, 1)
  for (const change of [
    { userId: 'other' }, { modelConfigRevision: 2 }, { modelName: 'group/other' },
    { userId: null, catalogUserId: 'bound-owner', catalogProviderId: 'one' },
    { userId: null, catalogUserId: 'bound-owner', catalogProviderId: 'two' },
    { env: { ...probeEnv, MODEL_BASE_URL: 'http://localhost:3425/v1' } },
  ]) await getTurnContextWindow({ ...probeInput, ...change }, fetchImpl)
  assert.equal(calls, 7)
  assert.equal(await getTurnContextWindow(input, async () => Response.json({ data: [] })), 8192)
})

test('local discovery backs off after failure and expires successful catalog evidence', async (t) => {
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    if (calls === 1) throw new Error('unavailable')
    return calls === 2 ? catalogResponse() : Response.json({ data: [] })
  }
  const read = () => getTurnContextWindow(probeInput, fetchImpl)
  assert.equal(await read(), 8192)
  assert.equal(await read(), 8192)
  assert.equal(calls, 1)
  now += 5000
  assert.equal(await read(), 16384)
  assert.equal(await read(), 16384)
  assert.equal(calls, 2)
  now += 30000
  assert.equal(await read(), 8192)
  assert.equal(calls, 3)
})

test('cancelling one waiter leaves its sibling live and last-waiter cancellation allows immediate retry', async () => {
  const signals = []
  const responses = []
  const fetchImpl = (_url, { signal }) => new Promise((resolve, reject) => {
    signals.push(signal)
    responses.push(resolve)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const first = new AbortController()
  const second = new AbortController()
  const read = signal => getTurnContextWindow({ ...probeInput, signal }, fetchImpl)
  const cancelled = read(first.signal)
  const survivor = read(second.signal)
  await Promise.resolve()
  assert.equal(signals.length, 1)
  first.abort()
  assert.equal(await cancelled, 8192)
  assert.equal(signals[0].aborted, false)
  second.abort()
  assert.equal(await survivor, 8192)
  assert.equal(signals[0].aborted, true)
  assert.equal(await read(first.signal), 8192)
  const third = new AbortController()
  const leaving = read(third.signal)
  const retry = read()
  await Promise.resolve()
  assert.equal(signals.length, 2)
  third.abort()
  assert.equal(await leaving, 8192)
  assert.equal(signals[1].aborted, false)
  responses[1](catalogResponse())
  assert.equal(await retry, 16384)
})

test('loopback Magpie groups use exact bounded catalog evidence, without exposing configured credentials', async () => {
  const modelName = 'group/test-fresh'
  const env = { MODEL_NAME: modelName, MODEL_BASE_URL: 'http://127.0.0.1:3425/v1', MODEL_API_KEY: 'test-only' }
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push([url, options])
    return Response.json({ data: [{ id: 'other', context_window: 2048 }, { id: modelName, context_window: 1048576, magpie_label: 'Test' }] })
  }
  const profile = resolveEndpointProfile({ baseUrl: env.MODEL_BASE_URL, modelName, env })
  assert.equal(profile.isLocal, true)
  assert.equal(profile.failoverEligible, false)
  assert.equal(profile.loopPolicyMode, 'light')
  assert.equal(profile.supportsStreamUsage, true)
  assert.equal(await getTurnContextWindow({ modelName, env }, fetchImpl), 65536)
  assert.equal(calls[0][0], 'http://127.0.0.1:3425/v1/models')
  assert.equal(calls[0][1].redirect, 'error')
  assert.ok(!calls[0][1].headers)
  assert.equal(await getTurnContextWindow({ modelName, env: { ...env, MODEL_CONTEXT_WINDOW: '4096' } }, fetchImpl), 4096)
  assert.equal(await getTurnContextWindow({ modelName, env: { ...env, MODEL_BASE_URL: 'http://127.0.0.1:3456/v1' } }, fetchImpl), 8192)
  assert.equal(calls.length, 1)
  for (const response of [Response.json({ data: [{ id: 'other', context_window: 100000 }] }),
    Response.json({ data: [{ id: modelName, context_window: 40000 }] }), new Response('x'.repeat(600000))]) {
    assert.equal(await getTurnContextWindow({ modelName, env }, async () => response), 8192)
  }
})

test('Magpie direct DeepSeek Flash matches group evaluation conditions without enabling provider fallback', async () => {
  const baseUrl = 'http://127.0.0.1:3425/v1'
  const modelName = 'workbuddy-ai/deepseek-v4.1-flash'
  const env = { MODEL_NAME: modelName, MODEL_BASE_URL: baseUrl }
  const profile = resolveEndpointProfile({ baseUrl, modelName, env })
  assert.equal(profile.isLocal, true)
  assert.equal(profile.loopPolicyMode, 'light')
  assert.equal(profile.failoverEligible, false)
  assert.equal(profile.supportsStreamUsage, true)
  const lookup = async () => Response.json({ data: [{ id: modelName, context_window: 1000000, magpie_label: 'Flash' }] })
  assert.equal(await getTurnContextWindow({ modelName, env }, lookup), 65536)
  const explicit = resolveEndpointProfile({ baseUrl, modelName, env, overrides: { loopPolicyMode: 'guided', supportsStreamUsage: false } })
  assert.equal(explicit.loopPolicyMode, 'guided')
  assert.equal(explicit.supportsStreamUsage, false)
  for (const other of ['workbuddy-ai/deepseek-v4.1-flash-custom', 'other/deepseek-v4.1-flash']) {
    assert.equal(resolveEndpointProfile({ baseUrl, modelName: other, env: {} }).loopPolicyMode, 'guided')
  }
})

test('the served window wins over the ceiling, and a missing window is no answer', () => {
  const parsed = parseLmStudioCatalog(CATALOG)
  // A loaded model states what it serves; the ceiling is only a fallback for a
  // model LM Studio would load with its default.
  assert.deepEqual(parsed.modelProfiles['prism-ml/bonsai-27b'], {
    contextWindow: 8192,
    source: 'lmstudio-api',
    basis: 'loaded',
  })
  assert.deepEqual(parsed.modelProfiles['qwen/qwen3.5-9b'], {
    contextWindow: 131072,
    source: 'lmstudio-api',
    basis: 'ceiling',
  })
  // A model the server says nothing usable about is left out rather than guessed.
  assert.equal(parsed.modelProfiles['broken-model'], undefined)
  assert.deepEqual(parsed.models, ['prism-ml/bonsai-27b', 'qwen/qwen3.5-9b'])

  assert.deepEqual(parseLmStudioCatalog(null), { models: [], modelProfiles: {} })
  assert.deepEqual(parseLmStudioCatalog({ data: 'nope' }), { models: [], modelProfiles: {} })
})

test('the catalog is read from the origin, and only for a local endpoint', () => {
  assert.equal(lmStudioCatalogUrl('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/api/v0/models')
  assert.equal(lmStudioCatalogUrl('http://localhost:1234/v1/'), 'http://localhost:1234/api/v0/models')

  const calls = []
  const fetchImpl = async (url) => {
    calls.push(String(url))
    return { ok: true, json: async () => CATALOG }
  }
  return (async () => {
    const found = await discoverLmStudioEndpoint({ baseUrl: 'http://127.0.0.1:1234/v1', fetchImpl })
    assert.equal(found.ok, true)
    assert.deepEqual(calls, ['http://127.0.0.1:1234/api/v0/models'])
    assert.equal(found.modelProfiles['prism-ml/bonsai-27b'].contextWindow, 8192)

    // A hosted endpoint is never asked for a local server's catalog.
    const cloud = await discoverLmStudioEndpoint({ baseUrl: 'https://api.example.com/v1', fetchImpl })
    assert.equal(cloud.ok, false)
    assert.equal(calls.length, 1)

    // A server that refuses, or answers with something else, is not an error.
    const refusing = await discoverLmStudioEndpoint({
      baseUrl: 'http://127.0.0.1:1234/v1',
      fetchImpl: async () => { throw new Error('ECONNREFUSED') },
    })
    assert.equal(refusing.ok, false)
    assert.match(refusing.error, /ECONNREFUSED/)
    const foreign = await discoverLmStudioEndpoint({
      baseUrl: 'http://127.0.0.1:8080/v1',
      fetchImpl: async () => ({ ok: true, json: async () => ({ object: 'list', data: [{ id: 'x' }] }) }),
    })
    assert.equal(foreign.ok, false, 'a bare model list is not a window report')
  })()
})

test('the observation keeps a usable window and drops anything else', () => {
  const revision = 5
  const base = { chat: true, tools: true, agent: true, mode: 'agent', checkedAt: 1789900000000, configRevision: revision }
  assert.equal(normalizeReadinessEntry({ ...base, contextWindow: 32768 }, revision).contextWindow, 32768)
  assert.equal(normalizeReadinessEntry({ ...base, contextWindow: -5 }, revision).contextWindow, undefined)
  assert.equal(normalizeReadinessEntry({ ...base, contextWindow: 12 }, revision).contextWindow, undefined)
  assert.equal(normalizeReadinessEntry({ ...base, contextWindow: 'x' }, revision).contextWindow, undefined)
})

test('a discovered window reaches compaction, and never displaces a configured one', () => {
  // What the provider test writes, projected the way a turn reads it.
  const overrides = JSON.parse(buildProviderOverrides({
    kind: 'lmstudio',
    contextWindow: null,
    modelProfiles: { 'by-hand': { contextWindow: 4096 } },
    modelReadiness: {
      'by-hand': { contextWindow: 32768, checkedAt: 1789900000000 },
      discovered: { contextWindow: 16384, checkedAt: 1789900000000 },
      silent: { checkedAt: 1789900000000 },
    },
  }))
  assert.equal(overrides.models['by-hand'].contextWindow, 4096, 'a window the reader typed is theirs')
  assert.equal(overrides.models.discovered.contextWindow, 16384)
  assert.equal(overrides.models.discovered.source, 'endpoint_discovered')
  assert.equal(overrides.models.silent, undefined, 'nothing observed, nothing claimed')

  const env = {
    MODEL_PROVIDERS: 'lm-studio',
    MODEL_PROVIDER_LM_STUDIO_LABEL: 'LM Studio',
    MODEL_PROVIDER_LM_STUDIO_BASE_URL: 'http://127.0.0.1:1234/v1',
    MODEL_PROVIDER_LM_STUDIO_MODELS: 'discovered,unknown',
    MODEL_PROVIDER_LM_STUDIO_PROFILE: JSON.stringify({ kind: 'lmstudio', ...overrides }),
    MODEL_NAME: 'discovered',
  }
  // End to end: the number the endpoint reported is what a turn will plan with.
  assert.equal(getModelContextWindow({ modelName: 'discovered', env }), 16384)
  const unknown = getModelContextWindow({ modelName: 'unknown', env })
  assert.equal(unknown, resolveEndpointProfile({
    baseUrl: 'http://127.0.0.1:1234/v1', modelName: 'unknown', env: {}, overrides: { kind: 'lmstudio' },
  }).contextWindow, 'a model nobody reported on keeps the conservative default')

  const profile = resolveEndpointProfile({
    baseUrl: 'http://127.0.0.1:1234/v1',
    modelName: 'discovered',
    env: {},
    overrides: overrides.models ? { models: overrides.models } : {},
  })
  assert.equal(profile.contextWindowSource, 'endpoint_discovered')
  assert.equal(profile.contextWindowEstimated, false, 'an observation outranks the local default')
})

test('the catalog is read over real HTTP, the way the settings probe does it', async () => {
  const { createServer } = await import('node:http')
  const seen = []
  const server = createServer((req, res) => {
    seen.push(req.url)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(CATALOG))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const found = await discoverLmStudioEndpoint({ baseUrl: `http://127.0.0.1:${port}/v1` })
    assert.equal(found.ok, true)
    assert.deepEqual(seen, ['/api/v0/models'])
    assert.equal(found.modelProfiles['prism-ml/bonsai-27b'].contextWindow, 8192)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
