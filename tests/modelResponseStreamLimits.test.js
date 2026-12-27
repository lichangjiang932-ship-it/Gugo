import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createModelStreamDecoder, MODEL_STREAM_LIMITS, readJsonModelResponseEvents,
  readModelSseLines, readModelStreamFrames,
} from '../server/adapters/modelResponseStream.js'
import { streamOpenAICompatible } from '../server/adapters/modelProxy.js'

const encoder = new TextEncoder()
const encode = value => typeof value === 'string' ? encoder.encode(value) : value

function fixtureStream(chunks, { closed = false, cancel = null } = {}) {
  let index = 0
  let cancellations = 0
  const body = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(encode(chunks[index++]))
      else if (closed) controller.close()
    },
    cancel() { cancellations += 1; return cancel?.() },
  })
  return { body, cancelled: () => cancellations, readCount: () => index }
}

async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

function limitError(kind, maximum) {
  return error => error.code === 'MODEL_STREAM_LIMIT_EXCEEDED'
    && error.limitKind === kind && error.limit === maximum
    && error.type === 'provider_error' && error.fromUpstream === true
    && error.retryable === false && error.modelRequestOutcome === undefined
    && !error.status && !error.statusCode
    && !error.message.includes('secret-fixture-payload')
}

async function rejectsAndDisposes(fixture, limits, kind) {
  const frames = readModelStreamFrames(readModelSseLines(fixture.body.getReader(), { limits }), { limits })
  await assert.rejects(collect(frames), limitError(kind, limits[kind]))
  assert.equal(fixture.cancelled(), 1)
  assert.equal(fixture.body.locked, false)
}

test('raw chunk, unfinished line and total streamed bytes are bounded before allocating decoded payload', async () => {
  await rejectsAndDisposes(fixtureStream(['secret-fixture-payload']), { rawChunkBytes: 16 }, 'rawChunkBytes')
  await rejectsAndDisposes(fixtureStream(['data: {', '"x":"', 'abcdefghijk']), { lineBytes: 20 }, 'lineBytes')
  await rejectsAndDisposes(fixtureStream([': 123\n', ': 456\n', ': 789\n']), { streamBytes: 16 }, 'streamBytes')
  await rejectsAndDisposes(fixtureStream([new Uint8Array(0), new Uint8Array(0), new Uint8Array(0)]), { chunkCount: 2 }, 'chunkCount')
  await rejectsAndDisposes(fixtureStream([': one\n: two\n: three\n']), { lineCount: 2 }, 'lineCount')
})

test('event byte, event data field and stream frame bounds apply also to direct SSE/NDJSON decoder', () => {
  const payload = JSON.stringify({ content: '\u754c\u{1F642}' })
  const bytes = Buffer.byteLength(payload, 'utf8')
  const exact = createModelStreamDecoder({ limits: { eventBytes: bytes } })
  assert.deepEqual(exact.push('data: ' + payload), [{ done: false, data: JSON.parse(payload) }])
  for (const line of [payload, 'data: ' + payload]) {
    const small = createModelStreamDecoder({ limits: { eventBytes: bytes - 1 } })
    assert.throws(() => small.push(line), limitError('eventBytes', bytes - 1))
  }
  const multiline = createModelStreamDecoder({ limits: { eventBytes: 16 } })
  assert.deepEqual(multiline.push('data: {"x":'), [])
  assert.throws(() => multiline.push('data: "abcdefghijklmnop"'), limitError('eventBytes', 16))
  const many = createModelStreamDecoder({ limits: { frameCount: 2 } })
  assert.equal(many.push('data: {"a":1}').length, 1)
  assert.equal(many.push('{"b":2}').length, 1)
  assert.throws(() => many.push('data: [DONE]'), limitError('frameCount', 2))
  const directLine = createModelStreamDecoder({ limits: { lineBytes: 3 } })
  assert.throws(() => directLine.push(': \u754c'), limitError('lineBytes', 3))
})

test('many tiny incomplete data lines do not repeatedly reparse their accumulated JSON', () => {
  const original = JSON.parse
  let parses = 0
  JSON.parse = (...args) => { parses += 1; return original(...args) }
  try {
    const decoder = createModelStreamDecoder()
    assert.deepEqual(decoder.push('data: {'), [])
    // Each field contributes almost nothing, but their retained object count
    // must still be bounded even while the outer JSON object never closes.
    for (let index = 1; index < MODEL_STREAM_LIMITS.dataLineCount; index++) {
      assert.deepEqual(decoder.push('data:'), [])
    }
    assert.equal(decoder.hasPartialFrame, true)
    assert.equal(parses, 1, 'only the first optimistic parse, not one per field')
    assert.throws(() => decoder.push('data:'), limitError('dataLineCount', MODEL_STREAM_LIMITS.dataLineCount))
  } finally { JSON.parse = original }
})

test('genuine large multiline JSON scans each fragment once and emits at its closing outer delimiter', () => {
  const original = JSON.parse
  let parses = 0
  JSON.parse = (...args) => { parses += 1; return original(...args) }
  try {
    const decoder = createModelStreamDecoder()
    assert.deepEqual(decoder.push('data: {"items": ['), [])
    const item = JSON.stringify({ text: 'brace } and escaped " quote, \\ slash' })
    for (let index = 0; index < 4000; index++) assert.deepEqual(decoder.push('data: ' + item + ','), [])
    const frames = decoder.push('data: {"text":"last"}]}')
    assert.equal(frames.length, 1)
    assert.equal(frames[0].data.items.length, 4001)
    assert.equal(frames[0].data.items[0].text, 'brace } and escaped " quote, \\ slash')
    assert.equal(frames[0].data.items.at(-1).text, 'last')
    assert.equal(parses, 2)
    assert.equal(decoder.hasPartialFrame, false)
    // Compatible gateways omit the blank line between complete data frames.
    assert.equal(decoder.push('data: {"next":true}')[0].data.next, true)
    assert.equal(decoder.push('data: [DONE]')[0].done, true)
  } finally { JSON.parse = original }
})

test('one-byte HTTP chunks preserve UTF-8, initial BOM, CRLF, multiline events and final NDJSON without LF', async () => {
  const original = '\uFEFF:event comment\r\n' +
    'data: {"choices":[{"delta":\r\n' +
    'data: {"content":"\u4f60\u597d\u{1F642}"}}]}\r\n' +
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read_file","arguments":"{\\"path\\":\\"\u6587\u6863.txt\\"}"}}]}}]}\n' +
    '{"message":{"content":"\u7ed3\u675f"},"done":true}'
  const chunks = Array.from(encoder.encode(original), value => Uint8Array.of(value))
  const fixture = fixtureStream(chunks, { closed: true })
  const batchPartials = []
  let firstBytes = 0
  let observed = 0
  const lines = readModelSseLines(fixture.body.getReader(), {
    includeReadBatchBoundaries: true,
    onFirstByte: () => { firstBytes += 1 },
    onChunk: () => { observed += 1 },
  })
  const out = await collect(readModelStreamFrames(lines, {
    onReadBatchEnd: partial => batchPartials.push(partial),
  }))
  assert.equal(firstBytes, 1)
  assert.equal(observed, chunks.length)
  assert.ok(batchPartials.includes(true))
  assert.equal(batchPartials.at(-1), false)
  assert.equal(out.length, 3)
  assert.equal(out[0].data.choices[0].delta.content, '\u4f60\u597d\u{1F642}')
  assert.deepEqual(JSON.parse(out[1].data.choices[0].delta.tool_calls[0].function.arguments), { path: '\u6587\u6863.txt' })
  assert.equal(out[2].data.message.content, '\u7ed3\u675f')
  assert.equal(fixture.cancelled(), 0)
  assert.equal(fixture.body.locked, false)
})

test('event and frame-limit failure closes the underlying open reader', async () => {
  await rejectsAndDisposes(fixtureStream(['data: {\n', 'data:\n', 'data:\n']), { dataLineCount: 2 }, 'dataLineCount')
  await rejectsAndDisposes(fixtureStream(['data: {"a":1}\n', 'data: {"b":2}\n']), { frameCount: 1 }, 'frameCount')
  await rejectsAndDisposes(fixtureStream(['data: {"a":\n', 'data: "some long value"\n']), { eventBytes: 16 }, 'eventBytes')
})

test('oversize failure is not held hostage by a source with a nonsettling cancellation promise', { timeout: 3000 }, async () => {
  const fixture = fixtureStream(['data: {\n'], { cancel: () => new Promise(() => {}) })
  await rejectsAndDisposes(fixture, { rawChunkBytes: 2 }, 'rawChunkBytes')
})

test('JSON fallback bounds declared and actual UTF-8 body sizes, cancels, and notifies first bytes once', async () => {
  for (const declared of [true, false]) {
    const fixture = fixtureStream(['{"choices":[', '{"secret-fixture-payload":true}'])
    let observed = 0
    const response = new Response(fixture.body, {
      headers: { 'content-type': 'application/json', ...(declared ? { 'content-length': '100' } : {}) },
    })
    await assert.rejects(readJsonModelResponseEvents(response, null, {
      limits: { jsonBodyBytes: 32 }, onFirstByte: () => { observed += 1 },
    }), limitError('jsonBodyBytes', 32))
    assert.equal(observed, declared ? 0 : 1)
    assert.equal(fixture.cancelled(), 1)
    assert.equal(fixture.body.locked, false)
  }
  let observed = 0
  const data = { choices: [{ message: { content: '\u4f60\u597d' }, finish_reason: 'stop' }] }
  const response = new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })
  const events = await collect(streamOpenAICompatible({
    config: { baseUrl: 'https://example.test/v1', apiKey: 'fixture', modelName: 'fixture-model' },
    messages: [{ role: 'user', content: 'hello' }],
    fetchImpl: async () => response, onFirstByte: () => { observed += 1 }, env: {},
  }))
  assert.equal(events.filter(event => event.type === 'text').map(event => event.delta).join(''), '\u4f60\u597d')
  assert.equal(events.at(-1).type, 'finish')
  assert.equal(observed, 1)
  assert.equal(response.body.locked, false)
})

test('real production limit on a huge unterminated partial stream cancels and yields unknown tracked outcome, never a tool result', async () => {
  const halfLimit = MODEL_STREAM_LIMITS.lineBytes / 2
  const first = new Uint8Array(halfLimit).fill(0x78)
  first.set(encoder.encode('data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"write_file","arguments":"'))
  const second = new Uint8Array(halfLimit).fill(0x61)
  const fixture = fixtureStream([first, second, Uint8Array.of(0x62)])
  let requests = 0
  const events = []
  await assert.rejects(async () => {
    for await (const event of streamOpenAICompatible({
      config: { baseUrl: 'https://example.test/v1', apiKey: 'fixture', modelName: 'fixture-model' },
      messages: [{ role: 'user', content: 'hello' }], modelRequestId: 'mr_stream_limit_fixture',
      fetchImpl: async () => {
        requests += 1
        return new Response(fixture.body, { headers: { 'content-type': 'text/event-stream' } })
      }, env: {},
    })) events.push(event)
  }, error => error.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN'
    && error.cause?.code === 'MODEL_STREAM_LIMIT_EXCEEDED' && error.retryable === false
    && error.unsafeToReplay === true && error.cause?.limitKind === 'lineBytes')
  assert.equal(requests, 1)
  assert.equal(events.length, 0)
  assert.equal(fixture.cancelled(), 1)
  assert.equal(fixture.body.locked, false)
})
test('declared JSON never falls back to raw malformed text or a non-object terminal', async () => {
  for (const [type, body] of [
    ['application/json', '{"choices":[{"message":{"tool_calls":[{"function":{"arguments":"secret-fixture-payload'],
    ['application/problem+json; charset=utf-8', '{"content":'],
    ['application/json', 'null'],
    ['application/json', '[]'],
    ['application/json', '{}'],
    ['application/json', '"not a response"'],
    ['application/json', ''],
  ]) {
    const events = []
    let requests = 0
    await assert.rejects(async () => {
      for await (const event of streamOpenAICompatible({
        config: { baseUrl: 'https://example.test/v1', apiKey: 'fixture', modelName: 'fixture-model' },
        messages: [{ role: 'user', content: 'hello' }], modelRequestId: 'mr_bad_declared_json',
        fetchImpl: async () => {
          requests += 1
          return new Response(body, { headers: { 'content-type': type } })
        }, env: {},
      })) events.push(event)
    }, error => error.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN'
      && error.cause?.code === 'MODEL_STREAM_MALFORMED_FRAME' && error.retryable === false
      && error.unsafeToReplay === true && !error.cause.message.includes('secret-fixture-payload'))
    assert.equal(requests, 1)
    assert.deepEqual(events, [])
  }
})

test('invalid UTF-8 never mutates tool arguments into replacement characters or a verified result', async () => {
  for (const type of ['application/json', 'text/event-stream']) {
    const sse = type === 'text/event-stream'
    const prefix = (sse ? 'data: ' : '') + '{"choices":[{"message":{"tool_calls":[{"id":"call-1","function":{"name":"read_file","arguments":"{\\"path\\":\\"'
    const suffix = '.txt\\"}"}}]},"finish_reason":"tool_calls"}]}' + (sse ? '\n\n' : '')
    // Split the malformed UTF-8 sequence across reads. 0xC3 requires a
    // continuation byte, while 0x28 is a literal ASCII '('.
    const fixture = fixtureStream([prefix, Uint8Array.of(0xc3), Uint8Array.of(0x28), suffix], { closed: !sse })
    const events = []
    let requests = 0
    await assert.rejects(async () => {
      for await (const event of streamOpenAICompatible({
        config: { baseUrl: 'https://example.test/v1', apiKey: 'fixture', modelName: 'fixture-model' },
        messages: [{ role: 'user', content: 'read a file' }], modelRequestId: 'mr_invalid_utf8',
        fetchImpl: async () => {
          requests += 1
          return new Response(fixture.body, { headers: { 'content-type': type } })
        }, env: {},
      })) events.push(event)
    }, error => error.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN' && error.cause?.code === 'MODEL_STREAM_MALFORMED_FRAME'
      && error.unsafeToReplay === true)
    assert.deepEqual(events, [])
    assert.equal(requests, 1)
    assert.equal(fixture.cancelled(), sse ? 1 : 0)
    assert.equal(fixture.body.locked, false)
  }
})

test('valid earlier tool/text frames do not turn malformed trailing SSE into a known completed response', async () => {
  for (const terminal of [false, true]) {
    const first = 'data: ' + JSON.stringify({ choices: [{
      delta: { content: 'Earlier output' }, ...(terminal ? { finish_reason: 'stop' } : {}),
    }] }) + '\n\n'
    const trailing = 'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"secret-fixture-payload'
    const fixture = fixtureStream([first, trailing], { closed: true })
    const events = []
    let requests = 0
    const consume = async () => {
      for await (const event of streamOpenAICompatible({
        config: { baseUrl: 'https://example.test/v1', apiKey: 'fixture', modelName: 'fixture-model' },
        messages: [{ role: 'user', content: 'hello' }], modelRequestId: 'mr_trailing_frame',
        fetchImpl: async () => {
          requests += 1
          return new Response(fixture.body, { headers: { 'content-type': 'text/event-stream' } })
        }, env: {},
      })) events.push(event)
    }
    if (terminal) {
      await consume()
      assert.equal(events.at(-1).type, 'finish')
      assert.equal(events.at(-1).finishReason, 'stop')
    } else {
      await assert.rejects(consume(), error => error.code === 'MODEL_REQUEST_OUTCOME_UNKNOWN'
        && error.cause?.code === 'MODEL_STREAM_MALFORMED_FRAME'
        && !error.cause.message.includes('secret-fixture-payload') && error.unsafeToReplay === true)
      assert.ok(events.every(event => !['finish', 'tool_calls', 'tool_call_ready'].includes(event.type)))
    }
    assert.deepEqual(events.filter(event => event.type === 'text').map(event => event.delta), ['Earlier output'])
    assert.equal(requests, 1)
    assert.equal(fixture.body.locked, false)
  }
})
