import assert from 'node:assert/strict'
import test from 'node:test'
import { callBackgroundModelWithTools, callStreamingModelWithTools } from '../server/adapters/modelProxy.js'
import { configureHostVerificationPolicy } from '../server/core/hostVerificationPolicy.js'
import { modelRequestOutcomeUnknown } from '../server/adapters/modelRequestOutcome.js'
import { modelToolArgumentsIdleMs } from '../server/adapters/modelStreamTiming.js'
import { isRetryableError } from '../server/utils/modelRetry.js'

const messages = [{ role: 'user', content: 'Finish the requested file change.' }]
const tools = [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } }]
const env = { MODEL_NAME: 'recovery-fixture', MODEL_BASE_URL: 'https://compatible.example/v1' }
const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`

function interruptedBody() {
  const bytes = new TextEncoder().encode(frame({ content: 'Verified prefix. ' })
    + frame({ tool_calls: [{ index: 0, id: 'incomplete-call', function: { name: 'write_file', arguments: '{"path":"never.txt","content":"draft"}' } }] }))
  let reads = 0
  return new Response(new ReadableStream({
    pull(controller) {
      if (reads++ === 0) controller.enqueue(bytes)
      else controller.error(Object.assign(new Error('socket disconnected'), { code: 'ECONNRESET' }))
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

test('generic HTTP timeout, gateway, server errors and error frames cannot prove a request was rejected', async () => {
  for (const status of [408, 500, 502, 503, 504, 529]) {
    let requests = 0
    await assert.rejects(callStreamingModelWithTools({ messages, tools, env, modelRequestId: `mr-http-${status}`,
      fetchImpl: async () => { requests += 1; return new Response('gateway failure', { status }) },
    }), (error) => error.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN' && error.unsafeToReplay === true && error.upstreamStatus === status)
    assert.equal(requests, 1)
  }
  let requests = 0
  await assert.rejects(callStreamingModelWithTools({ messages, tools, env, modelRequestId: 'mr-error-frame',
    fetchImpl: async () => { requests += 1; return new Response('data: {"error":{"message":"service unavailable"}}\n\n', { headers: { 'content-type': 'text/event-stream' } }) },
  }), (error) => error.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN' && error.unsafeToReplay === true)
  assert.equal(requests, 1)
})

test('public generation flags do not authorize replay or turn an unknown result into not_sent', () => {
  const forged = Object.assign(new Error('socket interrupted'), {
    code: 'MODEL_GENERATION_INTERRUPTED', modelRequestOutcome: 'interrupted',
    safeToRetryGeneration: true, retryable: true, explicitModelResponseError: true,
  })
  const error = modelRequestOutcomeUnknown(forged, { modelRequestId: 'mr-untrusted-flags', responseReceived: true })
  assert.equal(error.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
  assert.equal(error.unsafeToReplay, true)
  assert.equal(isRetryableError(error), false)
  const local = Object.assign(new Error('outbound policy denied before dispatch'), { code: 'OUTBOUND_BLOCKED' })
  assert.equal(modelRequestOutcomeUnknown(local, { modelRequestId: 'mr-pre-send', requestStarted: false }).modelRequestOutcome, 'not_sent')
})

test('a disconnect before response headers cannot establish that the tracked request was not sent', async () => {
  for (const invoke of [callStreamingModelWithTools, callBackgroundModelWithTools]) {
    let requests = 0
    await assert.rejects(invoke({ messages, tools, env, modelRequestId: 'mr-disconnected-before-headers',
      fetchImpl: async () => {
        requests += 1
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })
      },
    }), (error) => error.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN' && error.upstreamCode === 'UND_ERR_SOCKET'
      && error.transportPhase === 'request' && error.unsafeToReplay === true)
    assert.equal(requests, 1)
  }
})

test('a proven first-hop refusal can retry, but a connect failure after a redirect cannot replay the model POST', async () => {
  for (const invoke of [callStreamingModelWithTools, callBackgroundModelWithTools]) {
    const refused = () => Object.assign(new Error('connect failed', {
      cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
    }), { retryAfterMs: 0 })
    let requests = 0
    const result = await invoke({ messages, tools, env, modelRequestId: 'mr-refused-first-hop',
      fetchImpl: async () => {
        if (++requests === 1) throw refused()
        return Response.json({ choices: [{ message: { content: 'Completed.' }, finish_reason: 'stop' }] })
      },
    })
    assert.equal(result.content, 'Completed.')
    assert.equal(requests, 2)

    const paths = []
    await assert.rejects(invoke({ messages, tools, env, modelRequestId: 'mr-refused-after-redirect',
      fetchImpl: async (url, init) => {
        paths.push([new URL(url).pathname, init.method])
        if (paths.length === 1) return new Response(null, { status: 307, headers: { location: '/v1/redirected' } })
        throw refused()
      },
    }), (error) => error.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN' && error.upstreamCode === 'ECONNREFUSED'
      && error.unsafeToReplay === true)
    assert.deepEqual(paths, [['/v1/chat/completions', 'POST'], ['/v1/redirected', 'POST']])
  }
})

test('a later host refusal stops only that hop and cannot mark an already-dispatched invocation not_sent', async () => {
  const results = []
  for (const [mode, invoke] of [['stream', callStreamingModelWithTools], ['background', callBackgroundModelWithTools]]) {
    for (const allowFirst of [false, true]) {
      let physicalFetches = 0
      const { release } = configureHostVerificationPolicy({
        projectToolSpecs: specs => specs,
        assertToolCall: () => {},
        beforeModelRequest: url => allowFirst && new URL(url).pathname === '/v1/chat/completions',
      })
      try {
        const modelRequestId = `mr-host-${mode}-${allowFirst ? 'later' : 'first'}`
        await assert.rejects(invoke({ messages, tools, env, modelRequestId,
          fetchImpl: async () => {
            physicalFetches += 1
            return new Response(null, { status: 307, headers: { location: '/v1/redirected' } })
          },
        }), error => {
          results.push({ mode, allowFirst, physicalFetches, code: error.code, outcome: error.modelRequestOutcome ?? null,
            retryable: isRetryableError(error), requiresVerification: error.requiresUserVerification === true,
            ...(error.requiresUserVerification ? { refersToTrackedInvocation: error.modelRequestId === modelRequestId } : {}) })
          return true
        })
      } finally { release() }
    }
  }
  assert.deepEqual(results, ['stream', 'background'].flatMap(mode => [
    { mode, allowFirst: false, physicalFetches: 0, code: 'HOST_VERIFICATION_MODEL_REQUEST_DENIED', outcome: 'not_sent', retryable: false, requiresVerification: false },
    { mode, allowFirst: true, physicalFetches: 1, code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', outcome: null, retryable: false, requiresVerification: true, refersToTrackedInvocation: true },
  ]))
})

test('HTTP errors on model redirect follow-ups cannot be used as first-hop rejection receipts', async () => {
  const cases = [
    { redirect: 303, status: 429, type: 'rate_limit_exceeded', secondMethod: 'GET' },
    { redirect: 307, status: 429, type: 'rate_limit_exceeded', secondMethod: 'POST' },
    { redirect: 303, status: 400, type: 'context_length_exceeded', secondMethod: 'GET' },
  ]
  const results = []
  for (const [mode, invoke] of [['stream', callStreamingModelWithTools], ['background', callBackgroundModelWithTools]]) {
    for (const { redirect, status, type } of cases) {
      const modelRequestId = `mr-followup-${mode}-${redirect}-${status}`
      const methods = []
      let outcome
      try {
        await invoke({ messages, tools, env, modelRequestId, fetchImpl: async (_url, init) => {
          methods.push(init.method)
          if (methods.length === 1) return new Response(null, { status: redirect, headers: { location: '/v1/after' } })
          if (methods.length === 2) return Response.json({ error: { code: type } }, { status, headers: { 'Retry-After': '0' } })
          return Response.json({ choices: [{ message: { content: 'Unexpected retry.' }, finish_reason: 'stop' }] })
        } })
        outcome = { code: 'UNEXPECTED_COMPLETION' }
      } catch (error) {
        outcome = { code: error.code, upstreamCode: error.upstreamCode, retryable: isRetryableError(error),
          refersToTrackedInvocation: error.modelRequestId === modelRequestId, followupStatus: error.cause?.followupStatus }
      }
      results.push({ mode, redirect, status, methods, ...outcome })
    }
  }
  assert.deepEqual(results, ['stream', 'background'].flatMap(mode => cases.map(({ redirect, status, secondMethod }) => ({
    mode, redirect, status, methods: ['POST', secondMethod], code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
    upstreamCode: 'MODEL_REDIRECT_OUTCOME_UNPROVEN', retryable: false, refersToTrackedInvocation: true, followupStatus: status,
  }))))
})

test('a successful redirect retrieval still yields the model response without resending the body', async () => {
  for (const invoke of [callStreamingModelWithTools, callBackgroundModelWithTools]) {
    const calls = []
    const result = await invoke({ messages, tools, env, modelRequestId: 'mr-successful-followup', fetchImpl: async (_url, init) => {
      calls.push([init.method, typeof init.body === 'string'])
      return calls.length === 1 ? new Response(null, { status: 303, headers: { location: '/v1/result' } })
        : Response.json({ choices: [{ message: { content: 'Completed through retrieval.' }, finish_reason: 'stop' }] })
    } })
    assert.equal(result.content, 'Completed through retrieval.')
    assert.deepEqual(calls, [['POST', true], ['GET', false]])
  }
})

test('an interrupted stream retains diagnostic text without executing or checkpointing an incomplete tool proposal as complete', async () => {
  const ready = []
  let requests = 0
  await assert.rejects(callStreamingModelWithTools({ messages, tools, env, modelRequestId: 'mr-partial',
    fetchImpl: async () => { requests += 1; return interruptedBody() }, onToolCallReady: (call) => ready.push(call),
  }), (error) => {
    assert.equal(error.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
    assert.equal(error.upstreamCode, 'ECONNRESET')
    assert.equal(error.partialGeneration.content, 'Verified prefix. ')
    assert.equal(error.partialGeneration.toolCalls, undefined)
    assert.equal(error.partialModelResult, undefined)
    return true
  })
  assert.equal(requests, 1)
  assert.equal(ready.length, 1, 'ready is progress, not an executed tool or an authoritative terminal batch')
})

test('a confirmed structured rate-limit rejection can back off and complete in streaming and background modes', async () => {
  for (const invoke of [callStreamingModelWithTools, callBackgroundModelWithTools]) {
    let requests = 0
    const result = await invoke({ messages, tools, env, modelRequestId: 'mr-rate-retry',
      fetchImpl: async () => {
        requests += 1
        return requests === 1
          ? Response.json({ error: { code: 'rate_limit_exceeded', message: 'rate limit exceeded' } }, { status: 429, headers: { 'retry-after': '0' } })
          : Response.json({ choices: [{ message: { content: 'Completed.' }, finish_reason: 'stop' }] })
      },
    })
    assert.equal(result.content, 'Completed.')
    assert.equal(requests, 2)
  }
})

test('tool-argument idle grace stays finite without shortening explicitly longer deadlines', () => {
  assert.equal(modelToolArgumentsIdleMs(60_000), 180_000)
  assert.equal(modelToolArgumentsIdleMs(40), 120)
  assert.equal(modelToolArgumentsIdleMs(120_000), 360_000)
  assert.equal(modelToolArgumentsIdleMs(600_000), 600_000)
})
