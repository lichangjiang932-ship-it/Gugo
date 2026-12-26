import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { classifyResponse } from '../server/adapters/modelBudget.js'
import { callStreamingModelWithTools } from '../server/adapters/modelInvocationRuntime.js'
import { runToolLoop } from '../server/services/toolLoopRuntime.js'

import {
  buildOpenAIResponsesRequest,
  consumeOpenAIResponsesStreamPayload,
  createOpenAIResponsesStreamState,
  finishOpenAIResponsesStream,
  parseOpenAIResponsesResponse,
  registerOpenAIResponsesAdapter,
  toResponsesInput,
} from '../server/llm/adapters/openaiResponses.js'
import { hasModelProviderAdapter } from '../server/adapters/modelProviderRegistry.js'
import { buildModelProviderRequest } from '../server/adapters/modelRequestBuilder.js'
import { consumeNativeProviderStreamPayload, parseNativeProviderResponse } from '../server/adapters/nativeModelProviders.js'

const CONFIG = { baseUrl: 'https://gw.example/v1', modelName: 'gpt-5.1', apiKey: 'sk-1' }

test('the adapter registers itself under the protocol name the config uses', () => {
  assert.equal(registerOpenAIResponsesAdapter(), true, 'first registration wins')
  assert.equal(registerOpenAIResponsesAdapter(), false, 'registering twice is a no-op')
  assert.equal(hasModelProviderAdapter('openai-responses'), true)
})

test('system messages become instructions and turns become typed input items', () => {
  const { instructions, input } = toResponsesInput([
    { role: 'system', content: 'be terse' },
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
    { role: 'assistant', content: 'ok', tool_calls: [{ id: 'c1', function: { name: 'read', arguments: '{"p":"a"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'file body' },
  ])
  assert.equal(instructions, 'be terse')
  assert.deepEqual(input[0], { role: 'user', content: [{ type: 'input_text', text: 'look' }, { type: 'input_image', image_url: 'data:image/png;base64,AA' }] })
  assert.deepEqual(input[1], { role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] })
  assert.deepEqual(input[2], { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{"p":"a"}' })
  assert.deepEqual(input[3], { type: 'function_call_output', call_id: 'c1', output: 'file body' })
})

test('Responses preserves the stable instructions prefix, ordered control messages and measured cache usage', () => {
  const messages = [{ role: 'system', content: 'identity' }, { role: 'system', content: 'rules' }, { role: 'user', content: 'fix' }]
  const prefix = toResponsesInput(messages)
  const next = toResponsesInput([...messages, { role: 'system', content: 'verify' }, { role: 'assistant', content: 'ok' }])
  assert.equal(next.instructions, 'identity\n\nrules')
  assert.deepEqual(next.input[0], prefix.input[0])
  assert.deepEqual(next.input[1], { role: 'system', content: [{ type: 'input_text', text: 'verify' }] })
  const response = { status: 'completed', output: [], usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 72 }, output_tokens: 3 } }
  const state = createOpenAIResponsesStreamState()
  consumeOpenAIResponsesStreamPayload({ type: 'response.completed', response }, state)
  for (const usage of [parseOpenAIResponsesResponse(response).usage, state.usage]) {
    assert.equal(usage.cacheHitTokens, 72)
    assert.equal(usage.cacheMissTokens, 28)
    assert.equal(usage.totalTokens, 103)
  }
})

test('the request targets /responses with a flat tool schema', () => {
  const { url, init } = buildOpenAIResponsesRequest({
    config: { ...CONFIG, maxTokens: 256, temperature: 0.2 },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ function: { name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } } }],
    profile: { supportsTools: true },
    stream: true,
  })
  assert.equal(url, 'https://gw.example/v1/responses')
  assert.equal(init.headers.authorization, 'Bearer sk-1')
  const body = JSON.parse(init.body)
  assert.equal(body.stream, true)
  assert.equal(body.max_output_tokens, 256)
  assert.equal(body.temperature, 0.2)
  assert.deepEqual(body.tools, [{ type: 'function', name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } }])
  // An endpoint already naming /responses is not doubled up.
  assert.equal(buildOpenAIResponsesRequest({ config: { ...CONFIG, baseUrl: 'https://gw.example/v1/responses' }, messages: [] }).url, 'https://gw.example/v1/responses')
})

test('a non-streaming payload is parsed into the pipeline response shape', () => {
  const parsed = parseOpenAIResponsesResponse({
    status: 'completed',
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'message', content: [{ type: 'output_text', text: 'hello ' }, { type: 'output_text', text: 'world' }] },
      { type: 'function_call', call_id: 'c9', name: 'read', arguments: '{"p":"a"}' },
    ],
    usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 },
  })
  assert.equal(parsed.content, 'hello world')
  assert.deepEqual(parsed.toolCalls, [{ id: 'c9', type: 'function', function: { name: 'read', arguments: '{"p":"a"}' } }])
  assert.deepEqual(parsed.usage, { promptTokens: 7, completionTokens: 2, totalTokens: 9 })
  assert.equal(parsed.finishReason, 'tool_calls')
  assert.equal(parseOpenAIResponsesResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }).finishReason, 'length')
  assert.throws(() => parseOpenAIResponsesResponse({ status: 'incomplete' }), {
    code: 'MODEL_PROVIDER_STOP_REASON_ERROR', stopReason: 'missing_incomplete_reason', retryable: false,
  })
  assert.throws(() => parseOpenAIResponsesResponse({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } }), {
    code: 'MODEL_PROVIDER_STOP_REASON_ERROR', stopReason: 'content_filter', retryable: false,
  })
})

test('the stream accumulates tool arguments and finishes exactly once', () => {
  const state = createOpenAIResponsesStreamState()
  assert.deepEqual(consumeOpenAIResponsesStreamPayload({ type: 'response.output_text.delta', delta: 'he' }, state), [{ type: 'text', delta: 'he' }])
  assert.deepEqual(consumeOpenAIResponsesStreamPayload({ type: 'response.reasoning_summary_text.delta', delta: 'why' }, state), [{ type: 'reasoning', delta: 'why' }])
  assert.deepEqual(consumeOpenAIResponsesStreamPayload({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'c9', name: 'read' } }, state), [])
  consumeOpenAIResponsesStreamPayload({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"p"' }, state)
  consumeOpenAIResponsesStreamPayload({ type: 'response.function_call_arguments.delta', output_index: 0, delta: ':"a"}' }, state)
  const ready = consumeOpenAIResponsesStreamPayload({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } }, state)
  assert.equal(ready.length, 1)
  assert.equal(ready[0].type, 'tool_call_ready')
  assert.equal(ready[0].toolCall.function.arguments, '{"p":"a"}')
  const done = consumeOpenAIResponsesStreamPayload({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } }, state)
  assert.deepEqual(done.map((event) => event.type), ['usage', 'tool_calls'])
  assert.deepEqual(done[1].toolCalls, [ready[0].toolCall])
  assert.equal(done[1].finishReason, 'tool_calls')
  assert.deepEqual(finishOpenAIResponsesStream(state), [], 'a completed stream does not finish twice')
  // An unknown event type is ignored rather than guessed at.
  assert.deepEqual(consumeOpenAIResponsesStreamPayload({ type: 'response.in_progress' }, state), [])
})

test('the pipeline routes the protocol through this adapter, not the compatible path', () => {
  const built = buildModelProviderRequest({
    config: { ...CONFIG, profileOverrides: { kind: 'openai-responses' } },
    messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: 'hi' }],
    stream: false,
    env: {},
  })
  assert.match(built.url, /\/responses$/u, 'responses goes to /responses, not /chat/completions')
  const parsed = parseNativeProviderResponse({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }, 'openai-responses')
  assert.equal(parsed.content, 'ok')
  const state = { kind: 'openai-responses' }
  const nativeState = consumeNativeProviderStreamPayload({ type: 'response.output_text.delta', delta: 'x' }, { ...createOpenAIResponsesStreamState(), kind: 'openai-responses' })
  assert.deepEqual(nativeState, [{ type: 'text', delta: 'x' }])
  assert.ok(state)
})

const terminalEnv = {
  // An existing file has no child settings or credentials; never use the real home.
  GUGO_HOME: fileURLToPath(new URL('../package.json', import.meta.url)),
  MODEL_PROVIDERS: 'fixture',
  MODEL_PROVIDER_FIXTURE_BASE_URL: 'http://127.0.0.1:1234/v1',
  MODEL_PROVIDER_FIXTURE_MODELS: 'responses-fixture',
  MODEL_PROVIDER_FIXTURE_PROFILE: JSON.stringify({ kind: 'openai-responses', supportsTools: true, supportsStreaming: true }),
}

const outputText = (delta) => ({ type: 'response.output_text.delta', delta })
const outputItem = (type, item) => ({ type: `response.output_item.${type}`, output_index: 1, item })
const functionItem = { type: 'function_call', call_id: 'fc1', name: 'read_file' }
const readSpec = { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }
const incomplete = (reason, output) => ({ type: 'response.incomplete', response: {
  status: 'incomplete', incomplete_details: { reason }, usage: { input_tokens: 7, output_tokens: 3 }, output,
} })

function runNativeTerminalLoop(makeFrames, { toolSpecs = [], maxIters = 8, tracked = true,
  executeTool = async () => assert.fail('an unproven tool call must never be dispatched'),
} = {}) {
  registerOpenAIResponsesAdapter()
  const requests = []
  const responses = []
  const prompt = toolSpecs.length ? 'Read README.md and summarize the result.' : 'Explain both parts fully.'
  const run = runToolLoop({
    job: { id: 'responses-terminal', userId: 'responses-fixture', origin: 'chat', locale: 'en', prompt },
    step: { id: 'responses-terminal', kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    toolSpecs, intentMode: toolSpecs.length ? 'execute' : 'answer', maxIters, enableToolHooks: false,
    executeTool,
    runModel: async (request) => {
      const result = await callStreamingModelWithTools({
        ...request, userId: null, usageOwnerId: null, env: terminalEnv,
        modelRequestId: tracked ? request.modelRequestId || 'mr-native-responses-fixture' : null,
        fetchImpl: async (url, init) => {
          assert.equal(new URL(url).pathname, '/v1/responses', 'the real invocation must select the native adapter')
          const body = JSON.parse(init.body)
          assert.equal(body.stream, true)
          assert.ok(Array.isArray(body.input))
          requests.push(body)
          const frames = makeFrames(requests.length)
          const wire = frames.map((frame) => frame === '[DONE]' ? 'data: [DONE]\n\n' : `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
          return new Response(wire.join(''), {
            headers: { 'content-type': 'text/event-stream' },
          })
        },
      })
      responses.push(result)
      return result
    },
  })
  return { run, requests, responses }
}

for (const [name, stopReason, terminal] of [
  ['failed', 'failed', { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'Fixture failure.' } } }],
  ['content_filter', 'content_filter', incomplete('content_filter')],
  ['unrecognized reason', 'unrecognized_incomplete_reason', incomplete('unrecognized_incomplete_reason')],
  ['misleading success reason', 'invalid_incomplete_reason', incomplete('completed')],
  ['generic incomplete reason', 'invalid_incomplete_reason', incomplete('incomplete')],
  ['missing incomplete reason', 'missing_incomplete_reason', incomplete()],
]) {
  test(`native ${name} after text and tool input is a definitive provider stop`, async () => {
    const { run, requests } = runNativeTerminalLoop(() => [
      outputText('This is not a completed answer.'),
      outputItem('added', functionItem),
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"path":"README.md"}' },
      outputItem('done', { ...functionItem, status: 'completed', arguments: '{"path":"README.md"}' }),
      terminal,
    ], { toolSpecs: [readSpec] })
    await assert.rejects(run, {
      code: 'MODEL_PROVIDER_STOP_REASON_ERROR', providerKind: 'openai-responses', stopReason,
      modelRequestOutcome: 'failed', retryable: false,
    })
    assert.equal(requests.length, 1, 'a definitive failure must not reissue the request')
    assert.ok(requests[0].tools.some((tool) => tool.name === 'read_file'))
  })
}

test('native max_output_tokens retains partial text and usage for bounded continuation', async () => {
  const { run, requests, responses } = runNativeTerminalLoop((attempt) => attempt === 1
    ? [outputText('Part one. '), incomplete('max_output_tokens')]
    : [outputText('Part two.'), { type: 'response.completed', response: { status: 'completed' } }])
  const result = await run
  assert.equal(responses[0].nativeContent, true)
  assert.equal(responses[0].finishReason, 'length')
  assert.equal(responses[0].content, 'Part one. ')
  assert.deepEqual(responses[0].usage, { promptTokens: 7, completionTokens: 3, totalTokens: 10 })
  assert.equal(responses[1].finishReason, 'stop')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].instructions, requests[0].instructions)
  const controlIndex = requests[1].input.findIndex(item => item.role === 'system'
    && item.content.some(part => /\[BOUNDED OUTPUT CONTINUATION\]/u.test(part.text)))
  assert.ok(controlIndex > requests[1].input.findIndex(item => item.role === 'assistant'))
  assert.ok(controlIndex >= requests[0].input.length)
  assert.equal(result.text, 'Part one. Part two.')
  assert.equal(result.incomplete, undefined)
})

test('native max_output_tokens still refuses complete-looking and partial tool input', async () => {
  const { run, requests, responses } = runNativeTerminalLoop(() => [
    outputText('This is not a completed answer.'),
    outputItem('added', functionItem),
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"path":"README.md"}' },
    outputItem('done', { ...functionItem, status: 'completed', arguments: '{"path":"README.md"}' }),
    { type: 'response.output_item.added', output_index: 2, item: { ...functionItem, call_id: 'fc2' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"path":"read' },
    incomplete('max_output_tokens', [{ ...functionItem, status: 'completed', arguments: '{"path":"README.md"}' }]),
  ], { toolSpecs: [readSpec], maxIters: 1 })
  const result = await run
  assert.equal(responses[0].finishReason, 'length')
  assert.deepEqual(responses[0].toolCalls, [])
  assert.equal(result.code, 'MODEL_OUTPUT_TRUNCATED')
  assert.equal(result.incomplete, true)
  assert.equal(requests.length, 1, 'a token-limit terminal does not extend the loop budget')
})

const completedItem = (item, path) => ({ ...item, status: 'completed', arguments: JSON.stringify({ path }) })
const completed = (output) => ({ type: 'response.completed', response: { status: 'completed', output } })
const choice = (type, item, output_index) => ({ ...outputItem(type, item), output_index })

for (const snapshot of [true, false]) {
  test(`native completed tools execute from ${snapshot ? 'the authoritative output snapshot' : 'matched items in output index order'}`, async () => {
    const other = { ...functionItem, call_id: 'fc2' }
    const executed = []
    const { run, responses, requests } = runNativeTerminalLoop((attempt) => attempt === 1 ? [
      choice('added', functionItem, 2),
      choice('added', other, 1),
      choice('done', completedItem(functionItem, snapshot ? 'stale-preview.md' : 'README.md'), 2),
      choice('done', completedItem(other, 'guide.md'), 1),
      completed(snapshot ? [completedItem(functionItem, 'README.md')] : undefined),
    ] : [outputText('The fixture documents were read.'), completed([])], {
      toolSpecs: [readSpec],
      executeTool: async ({ args }) => { executed.push(args.path); return { ok: true, content: 'fixture content', path: args.path } },
    })
    const result = await run
    assert.equal(responses[0].finishReason, 'tool_calls')
    const expected = snapshot ? [[functionItem.call_id, 'README.md']] : [[other.call_id, 'guide.md'], [functionItem.call_id, 'README.md']]
    assert.deepEqual(responses[0].toolCalls.map(({ id, function: fn }) => [id, JSON.parse(fn.arguments).path]), expected)
    assert.deepEqual(executed.sort(), expected.map(([, path]) => path).sort())
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[1].input.filter((item) => item.type === 'function_call_output').map((item) => item.call_id), expected.map(([id]) => id))
    assert.equal(result.text, 'The fixture documents were read.')
  })
}

test('native completed with an empty output snapshot ignores even complete previews', async () => {
  const { run, responses, requests } = runNativeTerminalLoop(() => [
    outputText('This final answer has no tool calls.'),
    outputItem('added', functionItem), outputItem('done', completedItem(functionItem, 'README.md')),
    completed([]),
  ])
  assert.equal((await run).text, 'This final answer has no tool calls.')
  assert.deepEqual(responses[0].toolCalls, [])
  assert.equal(responses[0].finishReason, 'stop')
  assert.equal(requests.length, 1)
})

for (const [name, terminal] of [
  ['bare [DONE]', '[DONE]'],
  ['completed with no snapshot and an unpaired preview', completed()],
  ['completed with an incomplete snapshot item', completed([
    completedItem(functionItem, 'README.md'), { ...completedItem({ ...functionItem, call_id: 'fc2' }, 'guide.md'), status: 'incomplete' },
  ])],
]) {
  test(`native ${name} cannot commit even the complete part of a tool batch`, async () => {
    const { run, requests } = runNativeTerminalLoop(() => [
      outputText('This is not a verified final answer.'),
      outputItem('added', functionItem), outputItem('done', completedItem(functionItem, 'README.md')),
      choice('added', { ...functionItem, call_id: 'fc2' }, 2),
      terminal,
    ], { toolSpecs: [readSpec] })
    await assert.rejects(run, {
      code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', upstreamCode: 'MODEL_STREAM_TRUNCATED', unsafeToReplay: true, retryable: false,
    })
    assert.equal(requests.length, 1)
  })
}

test('native untracked EOF remains truncated with no canonical tool batch', async () => {
  const { run, responses, requests } = runNativeTerminalLoop(() => [
    outputText('This is not a verified final answer.'),
    outputItem('added', functionItem), outputItem('done', completedItem(functionItem, 'README.md')),
  ], { tracked: false, toolSpecs: [readSpec] })
  assert.equal((await run).code, 'MODEL_OUTPUT_TRUNCATED')
  assert.equal(responses[0].finishReason, 'truncated')
  assert.deepEqual(responses[0].toolCalls, [])
  assert.equal(requests.length, 1)
})

test('native Responses usage identifies thinking-only exhaustion even when no summary is returned', () => {
  const response = { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [],
    usage: { input_tokens: 88, output_tokens: 8192, output_tokens_details: { reasoning_tokens: 8192 } } }
  assert.equal(classifyResponse(parseOpenAIResponsesResponse(response)), 'reasoning_exhausted')
  const state = createOpenAIResponsesStreamState()
  consumeOpenAIResponsesStreamPayload({ type: 'response.incomplete', response }, state)
  assert.equal(state.usage.reasoningTokens, 8192)
  assert.equal(state.usage.totalTokens, 8280)
})
