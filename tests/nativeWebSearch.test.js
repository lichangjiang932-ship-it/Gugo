import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-search-turn-'))
process.env.APP_DATA_DIR = dir
process.env.APP_DB_PATH = path.join(dir, 'app.db')
process.env.CREDENTIAL_KEY_PATH = path.join(dir, '.credentials.key')
process.env.GUGO_HOME = dir
const { createUser, closeDb } = await import('../server/db.js')
const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/jobTools.js')
const { configureWebSearch } = await import('../server/services/webSearchService.js')
const { agentContextWindow } = await import('../server/adapters/agentBudgetRuntime.js')
const { createTurnLoopExecutionRuntime } = await import('../server/services/turnLoopExecutionRuntime.js')
const { buildOpenAICompatibleRequest } = await import('../server/adapters/modelRequestBuilder.js')
const { buildOpenAIResponsesRequest } = await import('../server/llm/adapters/openaiResponses.js')
const { hasNativeWebSearch, resolveNativeWebSearch } = await import('../server/utils/nativeWebSearch.js')
const modelName = 'group/deepseek'
const job = {
  id: 'lookup', sessionId: 'lookup-session', userId: 'configured', modelName, modelProviderId: 'gateway', modelConfigRevision: 2,
  origin: 'chat', prompt: 'Search the web for recent public news.',
}
const specs = SERVER_TOOL_SPECS.filter(spec => ['search_tools', 'web_search', 'fetch_url'].includes(spec.function.name))
for (const id of ['configured', 'empty', 'disabled']) createUser({ id, email: id + '@example.com' })
for (const userId of ['configured', 'disabled']) {
  configureWebSearch({ userId, provider: 'tavily', enabled: userId === 'configured', apiKey: 'mock', config: {} })
}
test.after(() => {
  closeDb()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function discover(patch, userId = job.userId) {
  let observation
  const calls = []
  await agentContextWindow({
    modelName, catalogUserId: userId, catalogProviderId: job.modelProviderId,
    modelConfigRevision: job.modelConfigRevision, signal: new AbortController().signal,
    onNativeWebSearch: value => { observation = value },
    env: { MODEL_NAME: modelName, MODEL_BASE_URL: 'http://127.0.0.1:3425/v1', GUGO_HOME: dir },
    fetchImpl: async url => {
      calls.push(url)
      return Response.json({ data: [{ id: modelName, magpie_label: 'mock', ...patch }] })
    },
  })
  assert.deepEqual(calls, ['http://127.0.0.1:3425/v1/models'])
  return resolveNativeWebSearch({ ...job, userId, turnId: job.id }, observation)
}

async function chat(nativeWebSearch, options = {}, calls = []) {
  const requests = []
  await runToolsLoop({
    signal: new AbortController().signal, toolSpecs: specs, step: { id: 'step', kind: 'chat' },
    messages: [{ role: 'user', content: job.prompt }], enableToolHooks: false, maxIters: 5,
    ...options,
    job: { ...job, ...options.job, nativeWebSearch },
    runModel: async ({ messages, tools }) => {
      requests.push({ tools: [...tools], names: tools.map(tool => tool.function.name),
        system: messages.filter(message => message.role === 'system').map(message => message.content).join('\n') })
      const next = calls.shift()
      if (!next) return { content: 'Done.' }
      const [name, args] = next
      return { content: '', toolCalls: [{ id: 'call-' + requests.length, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] }
    },
  })
  assert.ok(requests.length)
  return requests
}

test('native search requires an explicit declaration scoped to this live model binding', async () => {
  const capability = await discover({ capabilities: { native_web_search: true } })
  assert.equal(hasNativeWebSearch(capability, job), true)
  for (const change of [{ userId: 'empty' }, { sessionId: 'other' }, { id: 'other' },
    { modelName: 'other' }, { modelProviderId: 'other' }, { modelConfigRevision: 3 }]) {
    const changed = { ...job, ...change }
    assert.equal(hasNativeWebSearch(capability, changed), false)
    assert.equal(resolveNativeWebSearch({ ...changed, turnId: changed.id }, undefined, capability), null)
  }
  assert.equal(hasNativeWebSearch(undefined, job), false)
  for (const patch of [
    { tool_call: true, native_endpoints: ['/v1/responses'], supported_parameters: ['tools', 'web_search_options'] },
    { native_web_search: 'true' }, { native_web_search: true, capabilities: { native_web_search: false } },
    { id: 'another-model', native_web_search: true },
  ]) assert.equal(hasNativeWebSearch(await discover(patch), job), false)
})

test('shared catalog facts reach concurrent and cached readers independently of signal identity', async () => {
  let probes = 0
  const input = {
    modelName, catalogUserId: job.userId, catalogProviderId: job.modelProviderId,
    modelConfigRevision: job.modelConfigRevision,
    env: { MODEL_NAME: modelName, MODEL_BASE_URL: 'http://127.0.0.1:3425/v1', GUGO_HOME: dir },
    fetchImpl: async () => {
      probes++
      return Response.json({ data: [{ id: modelName, magpie_label: 'test', context_length: 8192, native_web_search: true }] })
    },
  }
  async function read(signal) {
    const observed = []
    await agentContextWindow({ ...input, signal, onNativeWebSearch: value => observed.push(value) })
    return observed
  }
  const expected = [{ modelName, enabled: true }]
  const controller = new AbortController()
  const results = await Promise.all([read(controller.signal), read(new AbortController().signal)])
  assert.deepEqual(results, [expected, expected])
  controller.abort()
  assert.deepEqual(await read(controller.signal), [])
  assert.deepEqual(await read(), expected)
  assert.equal(probes, 1)
})

test('cold recovery uses a bound host checkpoint, honors withdrawal and rechecks tool permissions', async () => {
  const scope = { userId: job.userId, sessionId: job.sessionId, turnId: job.id }
  async function boot(restoredCheckpointState, nativeWebSearchObservation) {
    let saved
    const run = createTurnLoopExecutionRuntime({ deps: {
      supportsAtomicCheckpointState: true,
      runtimeCore: { checkpoint: { load: async () => saved } },
      modelRequestRunnerFactory: () => assert.fail,
      runLoop: async options => {
        await options.saveCheckpoint({ nativeWebSearch: { enabled: true, injected: true } })
        return options.job.nativeWebSearch
      },
    } })
    const capability = await run({
      scope, modelName, modelProviderId: job.modelProviderId, modelConfigRevision: job.modelConfigRevision,
      signal: new AbortController().signal, content: job.prompt, promptContext: {}, state: {},
      managedAttachments: [], restoredCheckpointState, nativeWebSearchObservation,
      emitter: async (type, payload, { checkpointState }) => {
        assert.equal(type, 'turn.checkpoint')
        saved = { eventSequence: 1, state: JSON.parse(JSON.stringify(checkpointState)) }
        return { sequence: 1 }
      },
    })
    assert.deepEqual(saved.state.nativeWebSearch, capability ?? null)
    return { capability, state: saved.state }
  }
  const first = await boot(null, { modelName, enabled: true })
  assert.equal(first.capability.enabled, true)
  assert.equal(first.capability.injected, undefined)
  const cold = await boot(first.state)
  assert.deepEqual(cold.capability, first.capability)
  const [request] = await chat(cold.capability)
  assert.ok(!request.names.includes('web_search'))
  assert.match(request.system, /select:web_search/)
  const [restricted] = await chat(cold.capability, { toolsConfig: { disabled: ['web_search'] } })
  assert.doesNotMatch(restricted.system, /select:web_search|native web search/)
  const revoked = await boot(first.state, { modelName, enabled: false })
  assert.equal(revoked.capability, undefined)
  assert.equal((await boot(revoked.state)).capability, undefined)
  assert.equal((await boot({})).capability, undefined)
})

test('native lookup defers the external API until discovery and an explicit call', async t => {
  const capability = await discover({ native_web_search: true })
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }])
  const outbound = t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [] }))
  const [first] = await chat(capability)
  assert.match(first.system, /native web search first/)
  assert.match(first.system, /select:web_search/)
  assert.ok(!first.names.includes('web_search'))
  assert.ok(first.names.includes('fetch_url'))
  assert.equal(outbound.mock.callCount(), 0)
  const requests = await chat(capability, { approvalMode: 'bypass' }, [
    ['search_tools', { query: 'select:web_search' }], ['web_search', { query: 'public news' }],
  ])
  assert.ok(requests[1].names.includes('web_search'))
  assert.equal(outbound.mock.callCount(), 1)
  assert.equal(JSON.parse(outbound.mock.calls[0].arguments[1].body).query, 'public news')
})

test('native preference never opts a request into a provider-hosted search tool or search options', async () => {
  const capability = await discover({ native_web_search: true })
  const [request] = await chat(capability)
  for (const build of [buildOpenAICompatibleRequest, buildOpenAIResponsesRequest]) {
    const wire = build({
      config: { modelName, baseUrl: 'http://127.0.0.1:3425/v1' },
      profile: { kind: 'openai-compatible', supportsTools: true },
      messages: [{ role: 'system', content: request.system }, { role: 'user', content: job.prompt }],
      tools: request.tools,
    })
    const body = JSON.parse(wire.init.body)
    assert.match(wire.init.body, /native web search first/)
    assert.ok(body.tools.length > 0)
    assert.ok(body.tools.every(tool => tool.type === 'function' && (tool.name ?? tool.function.name) !== 'web_search'))
    assert.equal(Object.keys(body).some(key => /search|browsing|grounding/i.test(key)), false)
  }
})

test('missing or disabled fallback is absent from both initial and deferred tool sets', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected network'))
  for (const userId of ['empty', 'disabled']) {
    const capability = await discover({ native_web_search: true }, userId)
    const requests = await chat(capability, { job: { ...job, userId } }, [['search_tools', { query: 'select:web_search' }]])
    assert.match(requests[0].system, /native web search first/)
    assert.doesNotMatch(requests[0].system, /web_search/)
    assert.ok(requests.every(request => !request.names.includes('web_search')))
  }
  assert.equal(outbound.mock.callCount(), 0)
})

test('an unknown model without an API gets conditional guidance and custom executors keep their tools', async () => {
  const capability = await discover({}, 'empty')
  const options = { job: { ...job, userId: 'empty' } }
  const [request] = await chat(capability, options)
  assert.match(request.system, /only if actually available/)
  assert.doesNotMatch(request.system, /web_search/)
  assert.ok(request.names.includes('fetch_url'))
  const [custom] = await chat(capability, { ...options, executeTool: async () => ({ ok: true }) })
  assert.ok(custom.names.includes('web_search'))
})

test('unknown capabilities retain a configured fallback, and restrictions take precedence', async () => {
  const [unknown] = await chat(await discover({}))
  assert.ok(unknown.names.includes('web_search'))
  assert.match(unknown.system, /native web search if available/)
  const capability = await discover({ native_web_search: true })
  const [direct] = await chat(capability, { toolsConfig: { allowed: ['web_search'] } })
  assert.ok(direct.names.includes('web_search'))
  assert.doesNotMatch(direct.system, /select:web_search/)
  for (const options of [{ approvalMode: 'plan' }, { job: { ...job, userPrompt: 'Do not use tools.' } },
    { toolsConfig: { disabled: ['web_search'] } },
    { toolsConfig: { allowed: ['fetch_url', 'search_tools'] } }]) {
    const [restricted] = await chat(capability, options)
    assert.ok(!restricted.names.includes('web_search'))
    assert.doesNotMatch(restricted.system, /native web search|select:web_search/)
  }
})
