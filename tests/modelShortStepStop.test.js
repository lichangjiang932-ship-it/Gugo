import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'

import { callStreamingModelWithTools } from '../server/adapters/modelInvocationRuntime.js'
import { isExecutionShortStepStop } from '../server/adapters/modelShortStepStop.js'

const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
const messages = [{ role: 'user', content: 'Read the requested file.' }]
const modelRequestId = 'mr_short_step_fixture'
const env = {
  MODEL_NAME: 'short-step-fixture', MODEL_PROVIDERS: 'primary,backup',
  MODEL_PROVIDER_PRIMARY_BASE_URL: 'https://primary.example/v1', MODEL_PROVIDER_PRIMARY_MODELS: 'short-step-fixture',
  MODEL_PROVIDER_BACKUP_BASE_URL: 'https://backup.example/v1', MODEL_PROVIDER_BACKUP_MODELS: 'short-step-fixture',
  MODEL_FAILOVER_CROSS_PROVIDER: '1', MODEL_EXECUTION_REASONING_MAX_CHARS: '100', MODEL_REASONING_LOOP_DETECTION: '0',
}
const sseHeaders = { 'content-type': 'text/event-stream' }
const frame = (delta, finish_reason) => ({ choices: [{ delta, finish_reason }] })
const thought = 'Private thought for the fixture.'
const usage = { prompt_tokens: 10, completion_tokens: 5 }
const sse = (frames) => new TextEncoder().encode(frames.map((item) =>
  `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`).join(''))

function invoke(frames, { cancel, close, makeResponse, ...options } = {}) {
  const observed = { requests: [], cancels: [], retries: [], failovers: [], text: [], reasoning: [], bufferedProgress: [], ready: [], progress: [] }
  const completion = callStreamingModelWithTools({
    messages, tools, env, modelRequestId, reasoningStepMaxChars: 20,
    fetchImpl: async (url, init) => {
      observed.requests.push({ url: String(url), body: JSON.parse(init.body), signal: init.signal })
      assert.equal(observed.requests.length, 1, 'fixture requests must not retry or fail over')
      if (makeResponse) return makeResponse(init)
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(sse(frames))
          if (close) controller.close()
        },
        cancel(reason) {
          observed.cancels.push(reason)
          return cancel?.(reason)
        },
      }), { headers: sseHeaders })
    },
    onTextDelta: (delta) => observed.text.push(delta),
    onReasoningDelta: (delta) => observed.reasoning.push(delta),
    onBufferedReasoningProgress: (progress) => observed.bufferedProgress.push(progress),
    onToolCallReady: (call) => observed.ready.push(call),
    onToolCallProgress: (progress) => observed.progress.push(progress),
    onRetry: (event) => observed.retries.push(event),
    onFailover: (event) => observed.failovers.push(event),
    ...options,
  })
  return { completion, observed }
}

function assertSingleAttempt(observed) {
  assert.equal(observed.requests.length, 1)
  assert.match(observed.requests[0].url, /^https:\/\/primary\.example\//u)
  assert.deepEqual(observed.retries, [])
  assert.deepEqual(observed.failovers, [])
}

function assertUnknown(error) {
  assert.equal(error.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
  assert.equal(error.modelRequestId, modelRequestId)
  assert.equal(error.unsafeToReplay, true)
  assert.equal(isExecutionShortStepStop(error), false)
  assert.equal(isExecutionShortStepStop(error.cause), false)
  assert.equal(error.partialGeneration?.toolCalls, undefined)
  assert.equal(error.partialGeneration?.reasoning, undefined)
  return true
}

test('short-step cancellation is local, sends once, and publishes neither thought text nor a tool proposal', async () => {
  const { completion, observed } = invoke([
    frame({ reasoning_content: 'Private ' }),
    frame({ reasoning_content: 'fixture thought.', tool_calls: [{ index: 0 }] }),
  ])
  await assert.rejects(completion, (error) => {
    assert.equal(error.code, 'REASONING_RUNAWAY')
    assert.equal(error.retryable, false)
    assert.equal(isExecutionShortStepStop(error), true)
    assert.equal(isExecutionShortStepStop({ ...error, executionShortStepStop: true, cause: error }), false)
    assert.doesNotMatch(error.message, /Private|fixture thought/u)
    assert.equal(error.partialGeneration, undefined)
    assert.deepEqual(observed.cancels, [error])
    return true
  })
  assertSingleAttempt(observed)
  assert.deepEqual(observed.text, [])
  assert.deepEqual(observed.reasoning, [])
  assert.deepEqual(observed.bufferedProgress, [{ modelName: 'short-step-fixture' }], 'report model activity without abandoned reasoning')
  assert.deepEqual(observed.ready, [])
  assert.deepEqual(observed.progress, [])
  const [{ body, signal }] = observed.requests
  assert.ok(signal.aborted)
  assert.equal(body.stream, true)
  assert.equal(body.tools.length, 1)
  assert.equal(Object.keys(body).some((key) => /reasoning|short.?step/iu.test(key)), false)
})

test('buffered reasoning refreshes progress on real frames at most once per second', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const batches = [
    [0, frame({ reasoning_content: 'A' })],
    [400, frame({ reasoning_content: 'B' })],
    [1100, frame({ reasoning_content: '   ' })],
    [1200, frame({ reasoning_content: 'C' })],
    [2000, frame({ reasoning_content: 'D' })],
    [2300, frame({ reasoning_content: thought })],
  ]
  let index = 0
  const times = []
  const { completion, observed } = invoke([], {
    onBufferedReasoningProgress: (progress) => {
      assert.deepEqual(progress, { modelName: 'short-step-fixture' })
      times.push(now)
    },
    makeResponse: () => new Response(new ReadableStream({
      pull(controller) {
        const [timestamp, value] = batches[index++]
        now = timestamp
        controller.enqueue(sse([value]))
      },
    }, { highWaterMark: 0 }), { headers: sseHeaders }),
  })
  await assert.rejects(completion, isExecutionShortStepStop)
  assert.deepEqual(times, [0, 1200, 2300])
  assert.deepEqual(observed.reasoning, [])
  assertSingleAttempt(observed)
})

test('native Anthropic bare DONE does not release unconfirmed buffered reasoning', async () => {
  const { completion, observed } = invoke([
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Not confirmed.' } },
    '[DONE]',
  ], { env: { ...env, MODEL_PROVIDER_PRIMARY_PROFILE: JSON.stringify({ kind: 'anthropic', supportsTools: true, supportsStreaming: true }) } })
  await assert.rejects(completion, { code: 'MODEL_PROVIDER_STOP_REASON_ERROR' })
  assert.deepEqual(observed.bufferedProgress, [{ modelName: 'short-step-fixture' }])
  assert.deepEqual(observed.reasoning, [])
  assertSingleAttempt(observed)
})

test('no explicit valid tools opt-in preserves normal streaming behavior', async () => {
  for (const options of [
    { reasoningStepMaxChars: undefined }, { reasoningStepMaxChars: 0 }, { reasoningStepMaxChars: '20' },
    { reasoningStepMaxChars: 20.5 }, { tools: [] }, { toolChoice: 'none' },
  ]) {
    const { completion, observed } = invoke([frame({ reasoning_content: thought }),
      { ...frame({ content: 'Complete.' }, 'stop'), usage }], options)
    assert.equal((await completion).content, 'Complete.')
    assert.deepEqual(observed.reasoning, [thought])
    assert.equal(observed.requests[0].signal.aborted, false)
    assertSingleAttempt(observed)
  }
})

test('same-frame text and subsequent reasoning bypass only the soft limit', async () => {
  const smallThought = 'First.'
  const { completion, observed } = invoke([frame({ reasoning_content: smallThought }),
    frame({ content: 'Visible ', reasoning_content: thought }), frame({ reasoning_content: thought }),
    { ...frame({ content: 'answer.' }, 'stop'), usage }])
  const result = await completion
  assert.equal(result.content, 'Visible answer.')
  assert.equal(result.reasoningChars, smallThought.length + thought.length * 2)
  assert.deepEqual(observed.reasoning, [smallThought, thought, thought])
  assert.deepEqual(observed.text, ['Visible ', 'answer.'])
  assert.equal(observed.requests[0].signal.aborted, false)
  assertSingleAttempt(observed)
})

test('same-frame partial tool parameters disarm the soft limit before reasoning is checked', async () => {
  const { completion, observed } = invoke([
    frame({ reasoning_content: thought, tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }),
    frame({ reasoning_content: thought }),
    frame({ tool_calls: [{ index: 0, id: 'tool-short-step', function: { name: 'read_file', arguments: '"fixture.txt"}' } }] }),
    { ...frame({}, 'tool_calls'), usage },
  ])
  const { toolCalls, finishReason } = await completion
  assert.equal(finishReason, 'tool_calls')
  assert.deepEqual(toolCalls.map((call) => call.function.arguments), ['{"path":"fixture.txt"}'])
  assert.deepEqual(observed.ready, toolCalls)
  assert.deepEqual(observed.progress.map((event) => event.toolArgumentsChars), [8, 22])
  assert.ok(observed.progress.every((event) => !('arguments' in event)))
  assertSingleAttempt(observed)
})

test('soft cutoff honors text, partial tool starts, and terminal events later in the same read batch', async () => {
  const firstFrame = frame({ reasoning_content: thought })
  const laterTool = frame({ tool_calls: [{ index: 0, id: 'later-tool',
    function: { name: 'read_file', arguments: '{"path":' } }] })
  const endTool = frame({ tool_calls: [{ index: 0, function: { arguments: '"fixture.txt"}' } }] })
  const trailers = [
    [{ ...frame({ content: 'Visible.' }, 'stop'), usage }],
    [laterTool, endTool, { ...frame({}, 'tool_calls'), usage }],
    [{ ...frame({}, 'stop'), usage }],
    ['[DONE]'],
  ]
  for (const [index, laterFrames] of trailers.entries()) {
    const { completion, observed } = invoke([firstFrame, ...laterFrames])
    const result = await completion
    assert.equal(result.finishReason, index === 1 ? 'tool_calls' : 'stop')
    assert.equal(result.content, index === 0 ? 'Visible.' : '')
    if (index === 1) assert.deepEqual(result.toolCalls.map((call) => call.function.arguments), ['{"path":"fixture.txt"}'])
    assert.deepEqual(observed.reasoning, [thought])
    assert.equal(observed.requests[0].signal.aborted, false)
    assertSingleAttempt(observed)
  }
})

test('a later tool start in a read batch allows its arguments to complete in the next batch', async () => {
  const batches = [
    [frame({ reasoning_content: thought }), frame({ tool_calls: [{ index: 0, id: 'tool-cross-batch',
      function: { name: 'read_file', arguments: '{"path":' } }] })],
    [frame({ reasoning_content: thought }), frame({ tool_calls: [{ index: 0, function: { arguments: '"fixture.txt"}' } }] }),
      { ...frame({}, 'tool_calls'), usage }],
  ]
  let reads = 0
  const { completion, observed } = invoke([], {
    makeResponse: () => new Response(new ReadableStream({
      pull(controller) {
        const batch = batches[reads++]
        if (!batch) return controller.error(new Error('unexpected additional read'))
        if (reads === 2) assert.equal(observed.ready.length, 0)
        controller.enqueue(sse(batch))
      },
    }, { highWaterMark: 0 }), { headers: sseHeaders }),
  })
  const result = await completion
  assert.deepEqual(result.toolCalls.map((call) => call.function.arguments), ['{"path":"fixture.txt"}'])
  assert.equal(result.finishReason, 'tool_calls')
  assert.equal(reads, 2)
  assert.deepEqual(observed.ready, result.toolCalls)
  assertSingleAttempt(observed)
})

test('an exhausted batch stops at a frame boundary and incomplete disconnected frames remain unknown', async () => {
  for (const suffix of ['', 'data: {"choices":', 'data: {"choices":\n']) {
    let reads = 0
    const { completion, observed } = invoke([], {
      makeResponse: () => new Response(new ReadableStream({
        pull(controller) {
          if (++reads !== 1) return controller.error(new Error('unexpected additional read'))
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame({ reasoning_content: thought }))}\n\n${suffix}`))
        },
      }, { highWaterMark: 0 }), { headers: sseHeaders }),
    })
    await assert.rejects(completion, (error) => suffix ? assertUnknown(error)
      : error.code === 'REASONING_RUNAWAY' && isExecutionShortStepStop(error))
    assert.equal(reads, suffix ? 2 : 1)
    assert.deepEqual(observed.reasoning, [])
    assertSingleAttempt(observed)
  }
})

test('a tool split across HTTP chunks survives the soft reasoning limit with a single request', async () => {
  const tool = { index: 0, id: 'plan', function: { name: 'manage_todos', arguments: '{"todos":[]}' } }
  const bytes = sse([frame({ reasoning_content: thought }), frame({ tool_calls: [tool] }, 'tool_calls')])
  const cut = sse([frame({ reasoning_content: thought })]).length + 18
  const { completion, observed } = invoke([], {
    makeResponse: () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut))
        controller.enqueue(bytes.slice(cut))
        controller.close()
      },
    }), { headers: sseHeaders }),
  })
  const response = await completion
  assert.equal(response.toolCalls[0].function.name, 'manage_todos')
  assertSingleAttempt(observed)
})

test('a stalled partial frame has a bounded grace period and never authorizes replay', async () => {
  const { completion, observed } = invoke([], {
    makeResponse: () => new Response(new ReadableStream({
      start(controller) {
        const prefix = new TextDecoder().decode(sse([frame({ reasoning_content: thought })]))
        controller.enqueue(new TextEncoder().encode(prefix + 'data: {'))
      },
    }), { headers: sseHeaders }),
  })
  await assert.rejects(completion, error => assertUnknown(error) && error.upstreamCode === 'MODEL_STREAM_SHORT_STEP_UNCONFIRMED')
  assertSingleAttempt(observed)
})

test('Gemini text and tool content in a later thought frame prevent soft truncation', async () => {
  const earlierThought = 'Private native thought from earlier in batch.'
  const nativeFrame = (parts, finishReason) => ({ candidates: [{ content: { role: 'model', parts }, finishReason }] })
  const { completion, observed } = invoke([
    nativeFrame([{ thought: true, text: earlierThought }]),
    nativeFrame([
      { thought: true, text: thought }, { text: 'Visible.' },
      { functionCall: { id: 'native-short-step', name: 'read_file', args: { path: 'fixture.txt' } } },
    ], 'STOP'),
  ], { env: { ...env, MODEL_PROVIDER_PRIMARY_PROFILE: '{"kind":"gemini"}' }, modelProviderId: 'primary' })
  const result = await completion
  assert.equal(result.content, 'Visible.')
  assert.equal(result.reasoningChars, earlierThought.length + thought.length)
  assert.equal(result.toolCalls.length, 1)
  assert.deepEqual(observed.reasoning, [earlierThought, thought])
  assert.equal(observed.requests[0].signal.aborted, false)
  assertSingleAttempt(observed)
})

test('the existing hard limit wins if the short-step cap is not lower, and survives real text', async () => {
  for (const [options, frames] of [
    [{ reasoningStepMaxChars: 100 }, [frame({ reasoning_content: thought.repeat(4) })]],
    [{ reasoningStepMaxChars: 120 }, [frame({ reasoning_content: thought.repeat(4) })]],
    [{}, [frame({ content: 'Already started.' }), frame({ reasoning_content: thought.repeat(4) })]],
  ]) {
    const { completion, observed } = invoke(frames, options)
    await assert.rejects(completion, (error) => error.code === 'REASONING_RUNAWAY' && !isExecutionShortStepStop(error))
    assertSingleAttempt(observed)
  }
})

test('progress in the same read batch commits a response even when buffered reasoning crosses both limits', async () => {
  for (const delta of [{ content: 'Visible.' }, { tool_calls: [{ index: 0, id: 'r', function: { name: 'read_file', arguments: '{}' } }] }]) {
    const reason = delta.content ? 'stop' : 'tool_calls'
    const reasoning = { reasoning_content: thought.repeat(4) }
    for (const batch of [[frame(reasoning), { ...frame(delta, reason), usage }], [{ ...frame({ ...reasoning, ...delta }, reason), usage }]]) {
      const { completion, observed } = invoke(batch)
      assert.equal((await completion).finishReason, reason)
      assert.equal(observed.requests[0].signal.aborted, false)
    }
  }
})

test('an opt-in lower than the hard limit stops first when one reasoning frame crosses both', async () => {
  const { completion, observed } = invoke([frame({ reasoning_content: thought.repeat(4) })])
  await assert.rejects(completion, (error) => error.code === 'REASONING_RUNAWAY' && isExecutionShortStepStop(error))
  assertSingleAttempt(observed)
})

test('a repetition signal must not discard a visible answer in the same frame or staged read batch', async () => {
  const reasoning_content = 'Check the same boundary once more before proceeding to the next step. '.repeat(50)
  const done = { ...frame({ content: 'Visible.' }, 'stop'), usage }
  for (const frames of [[{ ...frame({ reasoning_content, content: 'Visible.' }, 'stop'), usage }],
    [frame({ reasoning_content }), done]]) {
    const { completion, observed } = invoke(frames, {
      env: { ...env, MODEL_REASONING_LOOP_DETECTION: '1', MODEL_EXECUTION_REASONING_MAX_CHARS: '96000' },
      reasoningStepMaxChars: 16000,
    })
    assert.equal((await completion).content, 'Visible.')
    assertSingleAttempt(observed)
  }
})

test('length termination distinguishes repetition from long reasoning across SSE and JSON', async () => {
  const repeated = 'Reviewing the same statement again before doing the next task. '.repeat(220)
  const varied = Array.from({ length: 3000 }, (_, i) =>
    `Record ${i} maps to file ${i * 31} at offset ${i * 173}.`).join(' ')
  for (const transport of ['sse', 'json-fallback', 'non-streaming']) {
    const run = (reasoning_content) => invoke([frame({ reasoning_content }), frame({}, 'length'), '[DONE]'], {
      env: { ...env, MODEL_REASONING_LOOP_DETECTION: '1', MODEL_EXECUTION_REASONING_MAX_CHARS: undefined,
        MODEL_PROVIDER_PRIMARY_PROFILE: transport === 'non-streaming' ? '{"supportsStreaming":false}' : undefined },
      reasoningStepMaxChars: 16000,
      close: true,
      makeResponse: transport === 'sse' ? undefined : () => Response.json({
        choices: [{ message: { content: '', reasoning_content }, finish_reason: 'length' }],
      }),
    })
    const stalled = run(repeated)
    await assert.rejects(stalled.completion, (error) => {
      assert.equal(error.code, 'REASONING_RUNAWAY')
      assert.equal(error.reasoningLoopDetected, true)
      assert.equal(isExecutionShortStepStop(error), false)
      return true
    })
    assertSingleAttempt(stalled.observed)
    const healthy = run(varied)
    assert.equal((await healthy.completion).finishReason, 'length')
    assert.equal(healthy.observed.reasoning.join(''), varied)
    assertSingleAttempt(healthy.observed)
  }
})

test('an unconfirmed repetition cancellation is never eligible for local continuation', async () => {
  const reasoning_content = 'Reviewing the same statement again before doing the next task. '.repeat(65)
  const { completion, observed } = invoke([frame({ reasoning_content })], {
    env: { ...env, MODEL_REASONING_LOOP_DETECTION: '1', MODEL_EXECUTION_REASONING_MAX_CHARS: '96000' },
    reasoningStepMaxChars: 16000,
    cancel: () => Promise.reject(new Error('provider stream cancellation not confirmed')),
  })
  await assert.rejects(completion, assertUnknown)
  assertSingleAttempt(observed)
})

test('JSON fallback and a known terminal are not short-step stops', async () => {
  const terminal = { ...frame({ reasoning_content: thought }, 'stop'), usage }
  const { completion } = invoke([terminal])
  assert.equal((await completion).finishReason, 'stop')
  const json = () => Response.json({ choices: [{ message: { content: 'JSON complete.', reasoning_content: thought }, finish_reason: 'stop' }] })
  for (const profile of [undefined, '{"supportsStreaming":false}']) {
    const call = invoke([], { makeResponse: json, env: { ...env, MODEL_PROVIDER_PRIMARY_PROFILE: profile } })
    assert.equal((await call.completion).content, 'JSON complete.')
    assert.equal(call.observed.requests[0].body.stream, !profile)
    assertSingleAttempt(call.observed)
  }
})

test('strict continuation issues one physical POST on structured 429, first-hop refusal, and same-origin 307', async () => {
  const outcomes = [
    [() => Response.json({ error: { code: 'rate_limit_exceeded' } }, { status: 429, headers: { 'retry-after': '0' } }),
      (error) => error.status === 429 && error.modelRequestOutcome === 'rejected'],
    [() => { throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }) },
      (error) => error.code === 'ECONNREFUSED' && error.modelRequestOutcome === 'not_sent'],
    [() => new Response(null, { status: 307, headers: { location: '/v1/redirected' } }),
      (error) => assertUnknown(error) && error.upstreamCode === 'OUTBOUND_REDIRECT_LIMIT'],
  ]
  for (const [respond, assertFailure] of outcomes) {
    const attempts = []
    const { completion, observed } = invoke([], {
      singlePhysicalAttempt: true,
      onProviderAttempt: (attempt) => attempts.push(attempt),
      makeResponse: (init) => {
        assert.equal(init.redirect, 'manual')
        assert.equal(init.method, 'POST')
        assert.equal('singlePhysicalAttempt' in init, false)
        return respond()
      },
    })
    await assert.rejects(completion, assertFailure)
    assertSingleAttempt(observed)
    assert.equal(attempts.length, 1)
    assert.equal('singlePhysicalAttempt' in observed.requests[0].body, false)
  }
})

test('strict continuation keeps the bound provider and performs only local vision fallback', async () => {
  const { completion, observed } = invoke([{ ...frame({ content: 'Complete.' }, 'stop'), usage }], {
    singlePhysicalAttempt: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Read this.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
    env: { ...env, MODEL_PROVIDER_PRIMARY_PROFILE: '{"supportsVision":false}',
      VISION_ASSIST_BASE_URL: 'https://vision.example', VISION_ASSIST_MODEL: 'vision-fixture' },
  })
  assert.equal((await completion).content, 'Complete.')
  assertSingleAttempt(observed)
  assert.doesNotMatch(JSON.stringify(observed.requests[0].body.messages), /data:image/u)
})

test('an already closed body, failed cancel, and concurrent caller abort cannot certify a stop', async () => {
  const external = new AbortController()
  for (const options of [
    { close: true },
    { cancel: () => { throw Object.assign(new Error('socket disconnected during cancel'), { code: 'ECONNRESET' }) } },
    { signal: external.signal, cancel: () => { external.abort(); return new Promise(() => {}) } },
  ]) {
    const { completion, observed } = invoke([frame({ reasoning_content: thought })], options)
    await assert.rejects(completion, assertUnknown)
    assert.deepEqual(observed.reasoning, [])
    assertSingleAttempt(observed)
  }
})

test('caller cancellation wins even after the reader acknowledges the local stop', async () => {
  const external = new AbortController()
  let readerCancelled = false
  const { completion, observed } = invoke([], {
    signal: external.signal,
    makeResponse: (init) => {
      init.signal.addEventListener('abort', () => external.abort(), { once: true })
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(sse([frame({ reasoning_content: thought })])) },
        cancel() { readerCancelled = true },
      }), { headers: sseHeaders })
    },
  })
  await assert.rejects(completion, assertUnknown)
  assert.equal(readerCancelled, true)
  assert.deepEqual(observed.reasoning, [])
  assertSingleAttempt(observed)
})

test('buffered reasoning does not reopen low-level retry or failover for untracked calls', async () => {
  const { completion, observed } = invoke([frame({ reasoning_content: 'Started. ' }),
    { error: { status: 503, message: 'service unavailable' } }], { modelRequestId: undefined })
  await assert.rejects(completion, (error) => error.status === 503 && !isExecutionShortStepStop(error))
  assert.deepEqual(observed.reasoning, [])
  assertSingleAttempt(observed)
})

test('a generic disconnect and a provider-supplied runaway code cannot create local proof', async () => {
  const errorFrame = { error: { code: 'REASONING_RUNAWAY', executionShortStepStop: true,
    status: 400, modelRequestOutcome: 'failed', message: 'Upstream fixture error.' } }
  for (const requestId of [undefined, modelRequestId]) {
    const { completion, observed } = invoke([frame({ reasoning_content: thought }), errorFrame], { modelRequestId: requestId })
    await assert.rejects(completion, (error) => requestId
      ? assertUnknown(error) && error.upstreamCode === 'REASONING_RUNAWAY' && error.cause.fromUpstream === true
      : error.code === 'REASONING_RUNAWAY' && !isExecutionShortStepStop(error))
    assert.deepEqual(observed.reasoning, [])
    assertSingleAttempt(observed)
  }
  let pulls = 0
  const { completion, observed } = invoke([], {
    makeResponse: () => new Response(new ReadableStream({
      pull(controller) {
        if (pulls++ === 0) {
          controller.enqueue(sse([frame({ tool_calls: [{ index: 0, id: 'unfinished',
            function: { name: 'read_file', arguments: '{"path":' } }] }), frame({ reasoning_content: thought })]))
        } else controller.error(Object.assign(new Error('socket disconnected'), { code: 'ECONNRESET' }))
      },
    }), { headers: sseHeaders }),
  })
  await assert.rejects(completion, (error) => assertUnknown(error) && error.upstreamCode === 'ECONNRESET')
  assert.deepEqual(observed.ready, [])
  assertSingleAttempt(observed)
})
