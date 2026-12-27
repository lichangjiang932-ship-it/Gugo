import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const tmp = fs.realpathSync.native(os.tmpdir())
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'gugo-generated-error-')))
process.env.APP_DATA_DIR = root
process.env.APP_DB_PATH = path.join(root, 'app.db')
process.env.GUGO_LOAD_DOTENV = '0'
// All provider traffic is supplied by explicit fetch stubs below; permit mocked public endpoint profiles.
process.env.GUGO_PURE_LOCAL_MODE = '0'

const { callBackgroundModel, callBackgroundModelWithTools, callStreamingModelWithTools } =
  await import('../server/adapters/modelInvocationRuntime.js')
const { streamModelProviderEvents } = await import('../server/adapters/modelStreamingTransport.js')
const { buildModelProviderRequest } = await import('../server/adapters/modelRequestBuilder.js')
const { isRetryableError } = await import('../server/utils/modelRetry.js')
const { isForcedToolChoiceCompatibilityError } = await import('../server/services/loop/runtimeState.js')
const { isAutoRecoverableModelStreamInterruption } = await import('../server/services/turnStreamTimeoutRecovery.js')
const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/toolLoopRuntime.js')
const { createUser, closeDb } = await import('../server/db.js')
const { upsertSession } = await import('../server/services/sessionStore.js')

const env = { MODEL_NAME: 'generated-error-fixture', MODEL_BASE_URL: 'https://compatible.example/v1' }
const messages = [{ role: 'user', content: 'Complete the requested file.' }]
const tools = [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } }]
const frame = payload => `data: ${JSON.stringify(payload)}

`
const sse = (...chunks) => new Response(chunks.map(frame).join(''), { headers: { 'content-type': 'text/event-stream' } })
const usage = { prompt_tokens: 19, completion_tokens: 3, total_tokens: 22 }

test.after(() => {
  closeDb()
  assert.equal(path.dirname(root), tmp)
  assert.match(path.basename(root), /^gugo-generated-error-[a-zA-Z0-9]+$/u)
  fs.rmSync(root, { recursive: true, force: true })
})

function providerFailure(status) {
  return { error: status === 429
    ? { status, code: 'rate_limit_exceeded', message: 'Rate limit exceeded' }
    : { status, code: 'unsupported_value', message: 'tool_choice for a specific function is unsupported' } }
}

const cases = [
  { label: 'text-429', deltas: [{ content: 'Retained prefix.' }], status: 429, text: 'Retained prefix.' },
  { label: 'reasoning-429', deltas: [{ reasoning_content: 'synthetic reasoning progress' }], status: 429 },
  { label: 'tool-400', deltas: [{ tool_calls: [{ index: 0, id: 'partial', function: { name: 'write_file', arguments: '{"path":' } }] }], status: 400 },
  { label: 'tool-422', deltas: [{ tool_calls: [{ index: 0, id: 'complete-proposal', function: { name: 'write_file', arguments: '{"path":"never.txt"}' } }] }], status: 422 },
  { label: 'usage-429', deltas: [{}], status: 429 },
]

for (const fixture of cases) {
  test(`generated compatible SSE ${fixture.label} retains unknown outcome and prevents replay`, async () => {
    let requests = 0
    const retries = [], failovers = [], ready = [], progress = []
    await assert.rejects(callStreamingModelWithTools({
      messages, tools, env, modelRequestId: `mr-generated-${fixture.label}`,
      ...(fixture.status === 429 ? {} : { toolChoice: { type: 'function', function: { name: 'write_file' } } }),
      fetchImpl: async () => {
        requests++
        return sse(...fixture.deltas.map(delta => ({ choices: [{ delta }], usage })), providerFailure(fixture.status))
      },
      onRetry: event => retries.push(event), onFailover: event => failovers.push(event),
      onToolCallReady: event => ready.push(event), onToolCallProgress: event => progress.push(event),
    }), error => {
      assert.equal(error.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
      assert.equal(error.upstreamCode, providerFailure(fixture.status).error.code)
      assert.equal(error.upstreamStatus, fixture.status)
      assert.equal(error.modelRequestId, `mr-generated-${fixture.label}`)
      assert.equal(error.unsafeToReplay, true)
      assert.equal(error.requiresUserVerification, true)
      assert.equal(isRetryableError(error), false)
      assert.equal(isAutoRecoverableModelStreamInterruption(error), false)
      assert.equal(isForcedToolChoiceCompatibilityError(error), false)
      assert.equal(error.partialGeneration.usage.totalTokens, 22)
      assert.equal(error.partialGeneration.toolCalls, undefined)
      assert.equal(error.partialModelResult, undefined)
      if (fixture.text) assert.equal(error.partialGeneration.content, fixture.text)
      return true
    })
    assert.equal(requests, 1)
    assert.equal(retries.length, 0)
    assert.equal(failovers.length, 0)
    if (fixture.label === 'tool-422') assert.equal(ready.length, 1, 'an advisory complete proposal is not a terminal batch')
    if (fixture.label === 'tool-400') assert.ok(progress.length > 0)
  })
}

test('an Anthropic native text event before a structured error remains an unknown tracked request', async () => {
  let requests = 0
  await assert.rejects(callStreamingModelWithTools({
    messages, tools,
    env: { MODEL_BASE_URL: 'https://api.anthropic.com/v1', MODEL_NAME: 'claude-fixture', MODEL_API_KEY: 'fake-offline-key' },
    modelRequestId: 'mr-native-generated-late-error',
    fetchImpl: async () => {
      requests++
      return sse(
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Native retained prefix.' } },
        { type: 'error', ...providerFailure(429) },
      )
    },
  }), (error) => {
    assert.equal(error.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
    assert.equal(error.upstreamStatus, 429)
    assert.equal(error.partialGeneration.content, 'Native retained prefix.')
    assert.equal(error.unsafeToReplay, true)
    return true
  })
  assert.equal(requests, 1)
})

test('a confirmed pre-generation HTTP rate limit may still back off and complete', async () => {
  let requests = 0
  const result = await callStreamingModelWithTools({
    messages, tools, env, modelRequestId: 'mr-verified-http-rate-limit',
    fetchImpl: async () => {
      if (++requests === 1) return Response.json(providerFailure(429), { status: 429, headers: { 'retry-after': '0' } })
      return Response.json({ choices: [{ message: { content: 'Completed after a confirmed rejection.' }, finish_reason: 'stop' }] })
    },
  })
  assert.equal(requests, 2)
  assert.equal(result.content, 'Completed after a confirmed rejection.')
})

test('real tool loop cannot settle a partially generated forced-choice request and send compatibility fallback', async () => {
  const userId = 'generated-error-owner'
  const sessionId = 'generated-error-session'
  const turnId = 'generated-error-forced-choice'
  createUser({ id: userId, email: 'generated-error@example.invalid' })
  upsertSession({ id: sessionId, userId, title: 'Forced-choice outcome boundary' })
  const prompt = '/webpage 创建一个可下载的产品介绍网页'
  let modelCalls = 0
  let forcedRequests = 0
  let physicalRequests = 0
  let compatibilityFallbacks = 0
  let checkpoint = null
  let actualModelRequestId = null
  await assert.rejects(runToolsLoop({
    job: { id: turnId, userId, sessionId, origin: 'chat', prompt, userPrompt: prompt },
    step: { id: turnId, kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    skillId: 'webpage',
    toolSpecs: SERVER_TOOL_SPECS.filter(spec => spec.function.name !== 'manage_todos'),
    maxIters: 5, enableToolHooks: false,
    requestToolApproval: async () => assert.fail('a model proposal after failed stream must not reach approval'),
    executeTool: async () => assert.fail('no partial tool proposal may execute'),
    saveCheckpoint: async (state) => { checkpoint = structuredClone(state); return true },
    runModel: async (request) => {
      modelCalls++
      if (modelCalls === 1) return { content: '网页已经准备好了。', toolCalls: [], finishReason: 'stop' }
      if (request.toolChoice?.function?.name === 'create_html_app') {
        forcedRequests++
        actualModelRequestId = request.modelRequestId
        return callStreamingModelWithTools({
          messages: request.messages, tools: request.tools, toolChoice: request.toolChoice, env,
          modelRequestId: request.modelRequestId,
          fetchImpl: async () => {
            physicalRequests++
            return sse(
              { choices: [{ delta: { content: 'Partial result from accepted forced request.' } }] },
              providerFailure(400),
            )
          },
        })
      }
      compatibilityFallbacks++
      return { content: 'Unexpected compatibility fallback.', toolCalls: [], finishReason: 'stop' }
    },
  }), error => {
    assert.equal(error.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
    assert.equal(error.modelRequestId, actualModelRequestId)
    assert.equal(error.unsafeToReplay, true)
    return true
  })
  assert.equal(forcedRequests, 1)
  assert.equal(physicalRequests, 1)
  assert.equal(compatibilityFallbacks, 0)
  assert.equal(checkpoint.modelInvocation.status, 'in_flight')
  assert.equal(checkpoint.modelInvocation.id, actualModelRequestId)
  assert.match(checkpoint.modelInvocation.modelRequestDiagnostics.partialGeneration.content, /accepted forced request/)
})


test('single provider frame containing generation and 429 cannot authorize streaming or JSON replay', async () => {
  const shapes = [
    { choices: [{ text: 'Legacy completion' }] },
    { tool_calls: [{ id: 'mixed-call', function: { name: 'write_file', arguments: '{}' } }] },
    { function_call: { name: 'write_file', arguments: '{}' } },
    { answer: 'Generated answer' }, { generated_text: 'Generated text' }, { result: { text: 'Generated result' } },
    { text: 'Top-level text' }, { thinking: 'Top-level thinking' }, { reasoning_content: 'Top-level reasoning' },
    { raw: 'Generated raw output' }, { token: { text: 'Generated token' } }, { response: { text: 'Generated response' } },
    { usage: { completion_tokens: 3 } },
    { delta: { thinking: 'Native reasoning' } }, { delta: { partial_json: '{"path":' } },
    { content_block: { type: 'tool_use', id: 'native-call', name: 'write_file', input: {} } },
  ]
  for (const [index, shape] of shapes.entries()) {
    for (const invoke of [callStreamingModelWithTools, callBackgroundModelWithTools]) {
      let requests = 0
      const payload = { ...providerFailure(429), ...shape }
      await assert.rejects(invoke({ messages, tools, env, modelRequestId: `mr-mixed-${index}`,
        fetchImpl: async () => { requests++; return invoke === callStreamingModelWithTools ? sse(payload) : Response.json(payload) },
      }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', unsafeToReplay: true })
      assert.equal(requests, 1)
    }
  }
})

test('HTTP error without an error wrapper cannot hide generated content; clean forced rejection remains compatible', async () => {
  for (const invoke of [callStreamingModelWithTools, callBackgroundModelWithTools]) {
    let requests = 0
    await assert.rejects(invoke({ messages, tools, env, modelRequestId: 'mr-http-with-content',
      fetchImpl: async () => { requests++; return Response.json({
        code: 'rate_limit_exceeded', message: 'rate limit exceeded', content: 'Retained generated content',
      }, { status: 429 }) },
    }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', unsafeToReplay: true })
    assert.equal(requests, 1)

    await assert.rejects(invoke({ messages, tools, env, modelRequestId: 'mr-clean-http-forced-rejection',
      fetchImpl: async () => Response.json(providerFailure(400), { status: 400 }),
    }), error => {
      assert.equal(error.code, 'unsupported_value')
      assert.equal(error.status, 400)
      assert.equal(error.unsafeToReplay, undefined)
      assert.equal(isForcedToolChoiceCompatibilityError(error), true)
      return true
    })
  }
})

test('declared malformed JSON cannot become a fake completed background model response', async () => {
  for (const body of ['{"choices":', 'null', '[]', '42', '"not an envelope"', '{}']) {
    for (const invoke of [callBackgroundModelWithTools, callBackgroundModel]) {
      let requests = 0
      await assert.rejects(invoke({ messages, tools, env, modelRequestId: 'mr-malformed-background',
        fetchImpl: async () => { requests++; return new Response(body, { headers: { 'content-type': 'application/json' } }) },
      }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', upstreamCode: 'MODEL_STREAM_MALFORMED_FRAME', unsafeToReplay: true })
      assert.equal(requests, 1)
    }
  }
})

test('stream-disabled provider cannot emit raw malformed JSON as a successful text event', async () => {
  const events = []
  await assert.rejects(async () => {
    for await (const event of streamModelProviderEvents({
      config: { baseUrl: env.MODEL_BASE_URL, modelName: env.MODEL_NAME, profileOverrides: { supportsStreaming: false } },
      messages, tools, env, buildRequest: buildModelProviderRequest, modelRequestId: 'mr-malformed-stream-disabled',
      fetchImpl: async () => new Response('{"choices":', { headers: { 'content-type': 'application/json' } }),
    })) events.push(event)
  }, { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', upstreamCode: 'MODEL_STREAM_MALFORMED_FRAME', unsafeToReplay: true })
  assert.equal(events.length, 0)
})

test('explicit text/plain non-JSON response remains supported in background and non-streaming fallback', async () => {
  const fetchImpl = async () => new Response('Plain successful response.', { headers: { 'content-type': 'text/plain' } })
  const background = await callBackgroundModelWithTools({ messages, tools, env, modelRequestId: 'mr-plain', fetchImpl })
  assert.equal(background.content, 'Plain successful response.')
  const events = []
  for await (const event of streamModelProviderEvents({
    config: { baseUrl: env.MODEL_BASE_URL, modelName: env.MODEL_NAME, profileOverrides: { supportsStreaming: false } },
    messages, tools, env, buildRequest: buildModelProviderRequest, modelRequestId: 'mr-plain-fallback', fetchImpl,
  })) events.push(event)
  assert.equal(events.find(event => event.type === 'text')?.delta, 'Plain successful response.')
  assert.equal(events.at(-1)?.finishReason, 'stop')
})


test('in-band structured rejection after a redirect does not prove the original POST was rejected', async () => {
  for (const invoke of [callStreamingModelWithTools, callBackgroundModelWithTools]) {
    for (const status of [429, 400, 422]) {
      const methods = []
      await assert.rejects(invoke({ messages, tools, env, modelRequestId: `mr-redirect-inband-${status}`,
        fetchImpl: async (_url, init) => {
          methods.push(init.method)
          if (methods.length === 1) return new Response(null, { status: 303, headers: { location: '/v1/result' } })
          return invoke === callStreamingModelWithTools ? sse(providerFailure(status)) : Response.json(providerFailure(status))
        },
      }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', upstreamCode: 'MODEL_REDIRECT_OUTCOME_UNPROVEN', unsafeToReplay: true })
      assert.deepEqual(methods, ['POST', 'GET'])
    }
  }
})

test('malformed or oversized HTTP error bodies cannot authorize a structured-rejection retry', async () => {
  for (const invoke of [callStreamingModelWithTools, callBackgroundModelWithTools]) {
    let requests = 0
    await assert.rejects(invoke({ messages, tools, env, modelRequestId: 'mr-malformed-http',
      fetchImpl: async () => { requests++; return new Response('{"error":', { status: 429, headers: { 'content-type': 'application/json' } }) },
    }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', upstreamCode: 'MODEL_STREAM_MALFORMED_FRAME', unsafeToReplay: true })
    assert.equal(requests, 1)
    requests = 0
    let cancelled = false
    await assert.rejects(invoke({ messages, tools, env, modelRequestId: 'mr-oversize-http',
      fetchImpl: async () => {
        requests++
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1)) },
          cancel() { cancelled = true },
        }), { status: 429, headers: { 'content-type': 'application/json' } })
      },
    }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', upstreamCode: 'MODEL_STREAM_LIMIT_EXCEEDED', unsafeToReplay: true })
    assert.equal(requests, 1)
    assert.equal(cancelled, true)
  }
})


test('hard reasoning ceiling cannot hang on an unconfirmed reader cancellation or authorize replay', { timeout: 2_000 }, async () => {
  let requests = 0
  let cancelled = false
  let aborted = false
  await assert.rejects(callStreamingModelWithTools({
    messages, tools, env: { ...env, MODEL_EXECUTION_REASONING_MAX_CHARS: '5' },
    modelRequestId: 'mr-unconfirmed-reasoning-stop',
    fetchImpl: async (_url, init) => {
      requests++
      init.signal.addEventListener('abort', () => { aborted = true }, { once: true })
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: { reasoning_content: '0123456789' } }] }))) },
        cancel() { cancelled = true; return new Promise(() => {}) },
      }), { headers: { 'content-type': 'text/event-stream' } })
    },
  }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', upstreamCode: 'MODEL_STREAM_REASONING_STOP_UNCONFIRMED', unsafeToReplay: true })
  assert.equal(requests, 1)
  assert.equal(cancelled, true)
  assert.equal(aborted, true)
})
