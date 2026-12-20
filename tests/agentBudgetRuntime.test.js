import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { resolve } from 'node:path'
import { sessionBudget } from '../server/adapters/agentBudgetRuntime.js'
import { callStreamingModelWithTools, callBackgroundModelWithTools } from '../server/adapters/modelInvocationRuntime.js'
import { createTurnModelRequestRunner } from '../server/services/turnModelRequestRuntime.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { TurnEngine } from '../server/services/TurnEngine.js'
import { createUser } from '../server/db.js'
import { getTurnCheckpoint } from '../server/services/turnCheckpointStore.js'
import { hasOnlyPrivateDraftWork, validDraftBudgetCheckpoint } from '../server/services/turnFailedRetryPolicy.js'
import { failedRetryCheckpointState } from '../server/services/turnFailedRetryCheckpoint.js'
import { listTurnArtifacts } from '../server/services/turnArtifactStore.js'
import { upsertSession } from '../server/services/sessionStore.js'
import { createTestTurnEnginePersistence } from './helpers/turnEnginePersistence.js'

const modelName = 'group/deepseek'
const env = {
  GUGO_HOME: resolve('tests/fixtures/empty-capability-home'), MODEL_NAME: modelName,
  MODEL_BASE_URL: 'http://127.0.0.1:3425/v1', MODEL_API_KEY: 'test-key', AGENT_EFFORT_LEVEL: 'high',
}
const prompt = 'Explain rainbows briefly.'
const exhausted = { reasoning_content: 'planning' }
const done = { content: 'Refraction and dispersion.' }
createUser({ id: 'budget-user', email: 'budget-user@example.invalid' })

function fixture(sessionId, outputs, options = {}) {
  const requests = [], checkpoints = [], events = []
  const scope = { userId: 'budget-user', sessionId, turnId: 'turn-' + sessionId }
  upsertSession({ id: sessionId, userId: scope.userId, title: 'Budget test' })
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/models')) return Response.json({ data: [{
      id: modelName, magpie_label: 'mock', context_length: options.window || 64000, max_output_tokens: 8192,
      reasoning_levels: options.levels || ['low', 'medium', 'high'],
    }] })
    assert.equal(url, env.MODEL_BASE_URL + '/chat/completions')
    const body = JSON.parse(init.body)
    requests.push(body)
    const delta = outputs.shift()
    assert.ok(delta, 'unexpected extra model call')
    const frame = { choices: [{ index: 0, delta, finish_reason: delta === done ? 'stop' : 'length' }] }
    if (!body.stream) return Response.json({ choices: [{ message: delta, finish_reason: frame.choices[0].finish_reason }] })
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  const runModel = createTurnModelRequestRunner({
    ...scope, modelName, modelRuntimeEnv: env, prepareAttachments: async () => [], publishActivity: async () => {},
    runModel: req => (options.background ? callBackgroundModelWithTools : callStreamingModelWithTools)({ ...req, fetchImpl }),
    streamSnapshot: () => ({ assistantText: '', checkpointSequence: 0, previousStreamSequence: 0 }),
    emitEvent: async (type, payload) => events.push({ type, payload }),
  })
  const run = state => runToolsLoop({
    job: { id: scope.turnId, origin: 'chat', ...scope, prompt, userPrompt: prompt, modelName },
    messages: options.messages || [{ role: 'user', content: prompt }], step: { id: 'step', kind: 'chat' },
    toolSpecs: [], intentMode: 'answer', maxIters: 5, runModel, enableToolHooks: false,
    contextWindow: 64000, semanticSummary: false, loadCheckpoint: async () => state ? { state } : null,
    saveCheckpoint: async data => { checkpoints.push(structuredClone(data)); return true },
  })
  return { run, requests, checkpoints, events, fetchImpl, scope }
}

test('wire budget is based on the models endpoint and normal output is never retried', async () => {
  const f = fixture('normal', [done])
  const result = await f.run()
  assert.equal(result.text, done.content)
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].max_tokens, 8192)
  assert.equal(f.requests[0].reasoning_effort, 'high')
  const info = await sessionBudget({ ...f.scope, modelName, env, fetchImpl: f.fetchImpl })
  assert.ok(info.plan.estimatedInputTokens > 0)
  assert.match(info.plan.budgetSummary, /model=.*effort=.*max_tokens=.*input≈.*context=.*%/)
})

test('non-streaming agent calls use the same registry, effort recovery and output bound', async () => {
  const f = fixture('background', [exhausted, done], { background: true })
  assert.equal((await f.run()).text, done.content)
  assert.deepEqual(f.requests.map(body => body.reasoning_effort), ['high', 'medium'])
  assert.ok(f.requests.every(body => body.stream === false && body.max_tokens === 8192))
})

test('reasoning-only length responses have distinct fenced requests and open the breaker on the third failure', async () => {
  const f = fixture('breaker', [exhausted, exhausted, exhausted])
  const result = await f.run()
  assert.deepEqual(f.requests.map(body => body.reasoning_effort), ['high', 'medium', 'low'])
  assert.ok(f.requests.every(body => body.max_tokens === 8192))
  assert.equal(result.code, 'AGENT_BUDGET_EXHAUSTED')
  assert.equal(result.reason, 'reasoning_exhausted')
  assert.match(result.partialText, /model=group\/deepseek effort=low max_tokens=8192/)
  assert.doesNotMatch(result.partialText, /\/compact/)
  assert.equal(new Set(f.checkpoints.map(item => item.modelInvocation?.id).filter(Boolean)).size, 3)
  assert.equal(f.checkpoints.at(-1).budget.modelCalls, 3)
  assert.ok(f.events.some(item => item.type === 'turn.attempt' && item.payload.resetStreaming))
  const saved = f.checkpoints.find(item => item.modelInvocation?.response?.budgetFailure?.attempt === 1)
  assert.ok(saved)
  const resumed = fixture('breaker', [done])
  assert.equal((await resumed.run(saved)).text, done.content)
  assert.deepEqual(resumed.requests.map(body => body.reasoning_effort), ['low'])
})

test('a fixed-effort endpoint already at the ceiling stops without prompt-only retries', async () => {
  const f = fixture('fixed-max', [exhausted], { levels: ['max'] })
  const result = await f.run()
  assert.equal(result.reason, 'reasoning_exhausted')
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].reasoning_effort, 'max')
  assert.match(result.partialText, /max_tokens=8192 type=reasoning_exhausted/)
  assert.doesNotMatch(result.partialText, /\/compact|\/effort/)
})

test('truncated text is replaced and an explicit effort setting is isolated to its session', async () => {
  const f = fixture('setting', [{ content: 'cut' }, { content: 'cut again' }, done])
  const input = { ...f.scope, modelName, env, fetchImpl: f.fetchImpl }
  await assert.rejects(sessionBudget({ ...input, effort: 'ultra' }), { statusCode: 400 })
  await sessionBudget({ ...input, effort: 'medium' })
  assert.equal((await f.run()).text, done.content)
  assert.deepEqual(f.requests.map(body => body.reasoning_effort), ['medium', 'medium', 'low'])
  assert.equal((await sessionBudget({ ...input, sessionId: 'separate' })).effort, 'high')
})

test('TurnEngine publishes each budget before generation, and the terminal diagnostic contains no partial draft', async () => {
  const f = fixture('terminal', [{ content: 'discard me' }, exhausted, exhausted])
  const engine = new TurnEngine({
    persistence: createTestTurnEnginePersistence(),
    runModel: request => {
      assert.equal(request.budgetScope.locale, 'en')
      return callStreamingModelWithTools({ ...request, userId: null, modelName, env, fetchImpl: f.fetchImpl })
    },
  })
  await engine.startTurn({ ...f.scope, content: prompt, locale: 'en' })
  await engine.waitForTurn(f.scope)
  const events = await engine.listEvents({ ...f.scope, after: -1, limit: 500 })
  const last = events.at(-1)
  const budgets = events.filter(event => event.payload?.phase === 'wire_prepared')
  assert.equal(budgets.length, 3, JSON.stringify(last.payload).slice(0, 320))
  assert.match(budgets[0].payload.budgetSummary, /input≈[1-9]/)
  assert.equal(last.type, 'turn.failed')
  assert.equal(last.payload.code, 'AGENT_BUDGET_EXHAUSTED')
  assert.match(last.payload.partialText, /model=group\/deepseek effort=medium max_tokens=8192.*\/effort low/)
  assert.doesNotMatch(last.payload.partialText, /discard me/)
})

test('a settled draft budget stop can resume the owned HTML once without repeating the head', async () => {
  const f = fixture('page-retry', [exhausted, exhausted, exhausted], { levels: ['max'] })
  const parts = {
    page_head: '<!doctype html><html><head><title>Scene</title></head><body>',
    page_body: '<svg viewBox="0 0 90 60">', page_section_1: '<rect width="90" height="60"/>',
    page_section_2: '<circle r="20"/>', page_section_3: '</svg>', page_section_4: '<style>circle{fill:red}</style>',
    page_end: '</body></html>',
  }
  const proposed = []
  let planPrompt
  let resumed = false
  function call(name, args) {
    proposed.push(args.key || name)
    return { content: '', toolCalls: [{ id: 'step-' + proposed.length, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] }
  }
  const engine = new TurnEngine({
    persistence: createTestTurnEnginePersistence(),
    toolSpecs: SERVER_TOOL_SPECS, runLoop: runToolsLoop,
    resolveToolImplementationRevisions: () => ({ version: 1, connectorRevision: null, mcpTools: [],
      builtinRevision: 'sha256-' + (resumed ? 'a' : 'b').repeat(64) }),
    scheduleMemoryExtraction: () => {},
    readApprovalMode: () => 'bypass',
    resolveModelBinding: () => ({ providerId: null, modelName, configRevision: null, env }),
    getContextWindow: ({ onActionProfile }) => {
      onActionProfile({ model: modelName, fixedEffort: 'max' })
      return 64000
    },
    runModel: async request => {
      const tool = request.tools?.length === 1 && request.tools[0].function
      assert.ok(request.tools?.length || proposed.length, 'expected mounted draft tool')
      if (tool?.name === 'manage_todos' && !proposed.length) {
        planPrompt = request.messages.map(message => message.content).join(' ')
        return call('manage_todos', {
          todos: [{ content: '制作页面', activeForm: '制作页面', status: 'in_progress' }],
          update: '先搭建页面，再核对成品。', next_tool: 'draft_text',
        })
      }
      if (tool?.name === 'draft_text') {
        const key = tool.parameters.properties.key.enum[0]
        if (key === 'page_body' && !resumed) return callStreamingModelWithTools({ ...request, userId: null, modelName, env, fetchImpl: f.fetchImpl })
        return call('draft_text', { key, text: parts[key] })
      }
      const last = request.messages.findLast(m => m.role === 'tool')
      if (last?.name === 'draft_text') return call('create_html_app', { title: 'Scene', html: '@draft(' + Object.keys(parts).join(',') + ')' })
      if (last?.name === 'create_html_app') return call('set_deliverables', { artifact_ids: [JSON.parse(last.content).artifactId] })
      if (last?.name === 'set_deliverables') return call('manage_todos', { todos: [] })
      return { content: '页面已生成。', toolCalls: [] }
    },
  })
  await engine.startTurn({ ...f.scope, modelName, content: '用svg画一个鹈鹕骑自行车的html网站' })
  await engine.waitForTurn(f.scope)
  const events = () => engine.listEvents({ ...f.scope, after: -1, limit: 500 })
  const failure = (await events()).at(-1)
  assert.match(planPrompt, /Suggested page milestones/)
  assert.equal(failure.payload.incompleteReason, 'reasoning_exhausted', JSON.stringify(failure.payload).slice(0, 350))
  assert.equal(failure.payload.error.manualRetryable, true)
  assert.deepEqual(proposed, ['manage_todos', 'page_head'])
  assert.deepEqual(f.requests.map(body => body.tools[0].function.parameters.properties.text.maxLength), [1300, 910, 650])
  const checkpoint = getTurnCheckpoint(f.scope)
  assert.equal(validDraftBudgetCheckpoint(checkpoint, failure.sequence, f.scope), true)
  const migrated = failedRetryCheckpointState(checkpoint.state, { manualRetry: true }, failure.payload)
  const log = await events()
  assert.equal(hasOnlyPrivateDraftWork(migrated, log, f.scope), true)
  for (const extra of [{ type: 'tool.started', payload: { name: 'write_file' } }, { type: 'turn.blocked' }]) {
    assert.equal(hasOnlyPrivateDraftWork(migrated, [...log, extra], f.scope), false)
  }
  assert.equal(hasOnlyPrivateDraftWork(migrated, log.filter(e => e.type !== 'tool.completed'), f.scope), false)
  assert.equal(validDraftBudgetCheckpoint(checkpoint, failure.sequence, { ...f.scope, userId: 'other' }), false)
  for (const patch of [{ toolCalls: [{ checkpointStatus: 'executing' }] }, { artifactIds: ['published'] },
    { modelInvocation: { ...checkpoint.state.modelInvocation, status: 'in_flight' } },
    { compactionCheckpoint: { modelInvocation: { status: 'in_flight' } } }]) {
    assert.equal(validDraftBudgetCheckpoint({ ...checkpoint, state: { ...checkpoint.state, ...patch } }, failure.sequence, f.scope), false)
  }
  resumed = true
  await engine.resumeTurn({ ...f.scope, retryFailed: true })
  await engine.waitForTurn(f.scope)
  const terminal = (await events()).at(-1)
  assert.equal(terminal.type, 'turn.completed', JSON.stringify(terminal.payload).slice(0, 350))
  assert.deepEqual(proposed.slice(0, 8), ['manage_todos', ...Object.keys(parts)])
  assert.equal(listTurnArtifacts(f.scope).length, 1)
})

test('changing effort while resuming a checkpoint starts a new allowance for that session', async () => {
  const f = fixture('effort-reset', [exhausted, exhausted, done])
  await f.run()
  const saved = f.checkpoints.find(item => item.modelInvocation?.response?.budgetFailure?.attempt === 1)
  await sessionBudget({ ...f.scope, modelName, env, fetchImpl: f.fetchImpl, effort: 'medium' })
  const resumed = fixture('effort-reset', [exhausted, done])
  const result = await resumed.run(saved)
  assert.equal(result.text, done.content)
  assert.deepEqual(resumed.requests.map(body => body.reasoning_effort), ['medium', 'low'])
})

test('wire overflow forces compaction and a recalculated plan before any generation', async () => {
  const messages = Array.from({ length: 36 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: 'prior-' + i + ' ' + 'abcde '.repeat(250),
  }))
  messages.push({ role: 'user', content: prompt })
  const f = fixture('compact', [done], { window: 16000, messages })
  const result = await f.run()
  assert.equal(result.text, done.content)
  assert.equal(f.requests.length, 1)
  assert.ok(f.requests[0].messages.length < messages.length)
  assert.ok(f.checkpoints.some(checkpoint => checkpoint.modelInvocation?.status === 'not_sent'))
  assert.ok(f.requests[0].messages.some(message => message.content === prompt))
  assert.ok(f.checkpoints.some(checkpoint => checkpoint.compactionCheckpoint?.recipes?.slice(1).some(recipe => recipe?.meta.compacted)))
  const { plan } = await sessionBudget({ ...f.scope, env, modelName, fetchImpl: f.fetchImpl })
  assert.ok(plan.maxTokens + plan.estimatedInputTokens + plan.safetyMargin <= 16000)
})

test('a fixed-effort page_body call can finish after more than 3200 reasoning tokens and a delayed tool frame', async () => {
  const scope = { userId: 'budget-user', sessionId: 'fixed-draft', turnId: 'fixed-draft-test' }
  const calls = []
  const tool = { type: 'function', function: { name: 'draft_text', parameters: { type: 'object', properties: {
    key: { type: 'string', enum: ['page_body'] }, text: { type: 'string', maxLength: 1300 },
  } } } }
  const response = await callStreamingModelWithTools({
    env: { ...env, AGENT_EFFORT_LEVEL: 'max', MODEL_EXECUTION_REASONING_MAX_CHARS: '96000', MODEL_REASONING_LOOP_DETECTION: '0' },
    modelName, modelRequestId: 'mr_slow_page_body', budgetScope: scope, reasoningStepMaxChars: 12000,
    messages: [{ role: 'user', content: '用svg画一个鹈鹕骑自行车的html网站' }], tools: [tool],
    fetchImpl: async (url, init) => {
      if (url.endsWith('/models')) return Response.json({ data: [{ id: modelName, magpie_label: 'fixture',
        context_window: 1000000, max_output_tokens: 393216, reasoning_levels: ['max'] }] })
      const body = JSON.parse(init.body)
      calls.push(body)
      const frame = (delta, finish_reason = null) => new TextEncoder().encode('data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n')
      let timer
      return new Response(new ReadableStream({
        start(controller) {
          if (body.max_tokens <= 3200) {
            controller.enqueue(frame({ reasoning_content: 'budget spent' }, 'length'))
            controller.close()
            return
          }
          controller.enqueue(frame({ reasoning_content: 'x'.repeat(18000) }))
          timer = setTimeout(() => {
            const args = { key: 'page_body', text: '<svg viewBox="0 0 960 540">' }
            controller.enqueue(frame({ tool_calls: [{ index: 0, id: 'body', type: 'function',
              function: { name: 'draft_text', arguments: JSON.stringify(args) } }] }, 'tool_calls'))
            controller.close()
          }, 400)
        },
        cancel() { clearTimeout(timer) },
      }), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  assert.ok(calls[0].max_tokens > 3200)
  assert.equal(calls.length, 1)
  assert.equal(response.toolCalls[0].function.name, 'draft_text')
  assert.equal(response.budgetFailure, undefined)
})

test('an Agent receives the buffered end of a split response even after its local soft limit', async () => {
  const f = fixture('queued', [])
  const frames = [{ reasoning_content: 'a'.repeat(8500) }, { tool_calls: [{ index: 0, id: 'plan-1', type: 'function',
    function: { name: 'manage_todos', arguments: '{"todos":[]}' } }] }]
  let calls = 0
  const response = await callStreamingModelWithTools({
    env: { ...env, MODEL_REASONING_LOOP_DETECTION: '0', MODEL_EXECUTION_REASONING_MAX_CHARS: '96000' },
    modelName, modelRequestId: 'mr_queued_step', budgetScope: f.scope, reasoningStepMaxChars: 8000,
    messages: [{ role: 'user', content: prompt }],
    tools: [{ type: 'function', function: { name: 'manage_todos', parameters: { type: 'object' } } }],
    fetchImpl: async (url, init) => {
      if (url.endsWith('/models')) return f.fetchImpl(url, init)
      calls++
      return new Response(new ReadableStream({ start(controller) {
        frames.forEach((delta, index) => {
          const frame = { choices: [{ index: 0, delta, finish_reason: index === 1 ? 'tool_calls' : null }] }
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
        })
        controller.close()
      } }), { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  assert.equal(calls, 1)
  assert.equal(response.toolCalls[0].function.name, 'manage_todos')
})

test('overfull wire requests are blocked before a generation request', async () => {
  const messages = [{ role: 'user', content: 'large input '.repeat(3000) }]
  const f = fixture('overfull', [], { window: 4300, messages })
  await assert.rejects(f.run(), { code: 'CONTEXT_UNRECOVERABLE' })
  assert.equal(f.requests.length, 0)
})
