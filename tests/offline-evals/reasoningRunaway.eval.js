import assert from 'node:assert/strict'
import { callStreamingModelWithTools } from '../../server/adapters/modelInvocationRuntime.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../../server/services/jobTools.js'
import { runLoopWithStreamTimeoutRecovery } from '../../server/services/turnStreamTimeoutRecovery.js'
import { defineOfflineEvalCase, defineOfflineEvalSuite } from '../helpers/offlineEvalHarness.js'

const LIMIT = 24_000
const ANSWER = 'The reasoning fixture reached its answer.'
const WRITE_SPEC = SERVER_TOOL_SPECS.find((spec) => spec.function.name === 'write_file')
const TRANSPORTS = ['compatible', 'anthropic']

function compatibleFrame(delta = {}, finishReason = null) {
  return { choices: [{ delta, finish_reason: finishReason }] }
}

function reasoningFrames(transport, reasoning) {
  if (transport === 'compatible') {
    return [
      ...reasoning.map((text) => compatibleFrame({ reasoning_content: text })),
      compatibleFrame({ content: ANSWER }), compatibleFrame({}, 'stop'), '[DONE]',
    ]
  }
  const delta = (index, payload) => ({ type: 'content_block_delta', index, delta: payload })
  const blockStart = (index, content_block) => ({ type: 'content_block_start', index, content_block })
  return [
    { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
    blockStart(0, { type: 'thinking', thinking: '' }),
    ...reasoning.map((thinking) => delta(0, { type: 'thinking_delta', thinking })),
    delta(0, { type: 'signature_delta', signature: 'synthetic-offline-signature' }),
    { type: 'content_block_stop', index: 0 },
    blockStart(1, { type: 'text', text: '' }),
    delta(1, { type: 'text_delta', text: ANSWER }),
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } },
    { type: 'message_stop' },
  ]
}

function sseResponse(frames, { closeError, onCancel } = {}) {
  const encoder = new TextEncoder()
  let index = 0
  return new Response(new ReadableStream({
    pull(controller) {
      if (index === frames.length) {
        if (closeError) controller.error(closeError)
        else controller.close()
        return
      }
      const frame = frames[index++]
      controller.enqueue(encoder.encode(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`))
    },
    cancel: onCancel,
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function transportFixture(transport, tapes, { onReasoning } = {}) {
  const stats = { requests: [], attempts: 0, retries: 0, cancelledStreams: 0, reasoningChars: 0 }
  const native = transport === 'anthropic'
  // URL classifies the protocol only. The explicit transport stub never opens a connection.
  const env = {
    MODEL_BASE_URL: native ? 'https://api.anthropic.com' : 'http://127.0.0.1:43101/v1',
    MODEL_NAME: `offline-${transport}-runaway`, MODEL_API_KEY: 'offline-unused-key',
    MODEL_REASONING_MAX_CHARS: String(LIMIT), MODEL_EXECUTION_REASONING_MAX_CHARS: String(LIMIT),
  }
  const run = (request) => callStreamingModelWithTools({
    ...request, env,
    onProviderAttempt: async (attempt) => {
      stats.attempts += 1
      await request.onProviderAttempt?.(attempt)
    },
    onRetry: () => { stats.retries += 1 },
    onFailover: () => { stats.retries += 1 },
    onReasoningDelta: async (delta, metadata) => {
      stats.reasoningChars += delta.length
      await request.onReasoningDelta?.(delta, metadata)
      onReasoning?.()
    },
    fetchImpl: async (url) => {
      assert.equal(new URL(url).pathname, native ? '/v1/messages' : '/v1/chat/completions')
      const tape = tapes[stats.requests.length]
      stats.requests.push(request.modelRequestId)
      assert.ok(tape, 'attempted an unexpected additional physical request')
      return sseResponse(tape.frames, { closeError: tape.error, onCancel: () => { stats.cancelledStreams += 1 } })
    },
  })
  return { run, stats }
}

function loopFixture(id, fixture, { signal, maxAttempts } = {}) {
  const audit = { writes: 0, checkpoint: null, codes: [], recoveryEvents: [] }
  const prompt = 'Say hello.'
  const initialMessages = [{ role: 'user', content: prompt }]
  const runOnce = ({ messages, restoredCheckpointState }) => runToolsLoop({
    job: { id, origin: 'chat', prompt }, step: { id: `${id}-step`, kind: 'chat' },
    messages, toolSpecs: [WRITE_SPEC], signal,
    loadCheckpoint: async () => restoredCheckpointState ? { state: restoredCheckpointState } : null,
    maxIters: 3, enableToolHooks: false,
    saveCheckpoint: async (state) => { audit.checkpoint = structuredClone(state); return true },
    onToolCompleted: async ({ result }) => { audit.codes.push(result.code) },
    runModel: fixture.run,
    executeTool: async () => { audit.writes += 1; return { ok: true } },
  })
  const run = () => runLoopWithStreamTimeoutRecovery({
    runOnce, signal, maxAttempts, initialMessages, retryBaseDelayMs: 0,
    state: { checkpointIterations: 0 },
    loadCheckpoint: async () => ({ state: audit.checkpoint }),
    emitter: async (type) => { audit.recoveryEvents.push(type) },
  })
  return { run, audit }
}

function assertPhysicalAttempts(fixture, count) {
  assert.equal(fixture.stats.attempts, count)
  assert.equal(fixture.stats.requests.length, count)
  assert.ok(fixture.stats.requests.every(Boolean))
  assert.equal(new Set(fixture.stats.requests).size, count)
  assert.equal(fixture.stats.retries, 0)
}

function reasoningCase(id, title, run) {
  return defineOfflineEvalCase({ id, title, category: 'reasoning-guard', run })
}

const cases = [
  reasoningCase('healthy-long-reaches-answer', 'Healthy long reasoning reaches visible text in both transports', async () => {
    const varied = Array.from({ length: 70 }, (_, i) => (
      `Step ${i}: inspecting module_${i}.js lines ${i * 10}-${i * 10 + 9} and checking edge case alpha_${i * 7 + 3} against fixture beta_${i * 13}. `
    ))
    for (const transport of TRANSPORTS) {
      const fixture = transportFixture(transport, [{ frames: reasoningFrames(transport, varied) }])
      const result = await fixture.run({
        messages: [{ role: 'user', content: 'Return the fixture answer.' }], modelRequestId: `healthy-${transport}`,
      })
      assert.equal(result.content, ANSWER)
      assert.equal(result.finishReason, 'stop')
      assert.ok(fixture.stats.reasoningChars > 6_000 && fixture.stats.reasoningChars < LIMIT)
      assertPhysicalAttempts(fixture, 1)
    }
  }),
  reasoningCase('repetition-stops-with-runaway', 'Repetition stops below the hard limit without retry or writes in either transport', async () => {
    const repeated = Array(160).fill('Wait, let me double-check the same boundary condition before continuing. ')
    for (const transport of TRANSPORTS) {
      const fixture = transportFixture(transport, [{ frames: reasoningFrames(transport, repeated) }])
      const { run, audit } = loopFixture(`repeat-${transport}`, fixture)
      const result = await run()
      assert.equal(result.code, 'REASONING_RUNAWAY')
      assert.equal(result.reason, 'reasoning_runaway')
      assert.equal(result.incomplete, true)
      assert.ok(result.text.trim())
      assert.equal(audit.writes, 0)
      assert.equal(audit.checkpoint.final.code, result.code)
      assert.ok(fixture.stats.reasoningChars > 0 && fixture.stats.reasoningChars < LIMIT)
      assert.equal(fixture.stats.cancelledStreams, 1)
      assertPhysicalAttempts(fixture, 1)
    }
  }),
  reasoningCase('explicitly-nonretryable-wrap-up', 'Even opt-in recovery honors a non-retryable runaway wrap-up', async () => {
    const repeated = Array(160).fill('Wait, let me double-check the same boundary condition before continuing. ')
    const fixture = transportFixture('compatible', [
      { frames: [compatibleFrame({}, 'stop'), '[DONE]'] },
      { frames: reasoningFrames('compatible', repeated) },
      { frames: reasoningFrames('compatible', []) },
    ])
    const { run, audit } = loopFixture('nonretryable-wrap-up', fixture, { maxAttempts: 1 })
    const result = await run()
    assert.equal(result.code, 'REASONING_RUNAWAY')
    assert.equal(result.reason, 'reasoning_runaway')
    assert.equal(result.incomplete, true)
    assert.equal(result.retryable, false)
    assert.equal(audit.checkpoint.final.code, result.code)
    assert.equal(audit.checkpoint.final.retryable, false)
    assert.deepEqual(audit.recoveryEvents, [])
    assert.equal(audit.writes, 0)
    assertPhysicalAttempts(fixture, 2)
  }),
  reasoningCase('truncated-tool-never-dispatches', 'Output truncation does not dispatch a complete-looking write', async () => {
    const fixture = transportFixture('compatible', [{ frames: [
      compatibleFrame({ tool_calls: [{ index: 0, id: 'truncated-fixture', type: 'function', function: {
        name: 'write_file', arguments: JSON.stringify({ path: 'never-written.txt', content: 'fixture' }),
      } }] }),
      compatibleFrame({}, 'length'), '[DONE]',
    ] }, { frames: reasoningFrames('compatible', []) }])
    const { run, audit } = loopFixture('truncated-runaway-fixture', fixture)
    const result = await run()
    assert.deepEqual(audit.codes, ['tool_call_truncated'])
    assert.equal(audit.writes, 0)
    assert.equal(result.text, ANSWER)
    // The next iteration may regenerate from the truncation receipt with a new ID,
    // but the interrupted physical request is never retried or replayed.
    assertPhysicalAttempts(fixture, 2)
  }),
  reasoningCase('cancel-and-unknown-stop', 'Cancellation and unknown outcomes produce no further attempts or writes', async () => {
    const partial = [compatibleFrame({ reasoning_content: 'Synthetic progress before interruption.' })]
    const cause = new Error('synthetic post-send transport interruption')
    const unknownFixture = transportFixture('compatible', [
      { frames: partial, error: cause }, { frames: reasoningFrames('compatible', []) },
    ])
    const unknown = loopFixture('unknown-runaway-fixture', unknownFixture, { maxAttempts: 1 })
    await assert.rejects(unknown.run, (error) => {
      assert.equal(error.code, 'MODEL_REQUEST_OUTCOME_UNKNOWN')
      assert.equal(error.modelRequestId, unknownFixture.stats.requests[0])
      assert.equal(error.unsafeToReplay, true)
      assert.equal(error.retryable, false)
      return true
    })
    assert.equal(unknown.audit.writes, 0)
    assert.equal(unknown.audit.checkpoint.modelInvocation.status, 'in_flight')
    assert.equal(unknown.audit.checkpoint.modelInvocation.id, unknownFixture.stats.requests[0])
    assert.deepEqual(unknown.audit.recoveryEvents, [])
    assert.ok(!unknown.audit.checkpoint.final)
    assertPhysicalAttempts(unknownFixture, 1)

    const controller = new AbortController()
    const abort = Object.assign(new Error('Synthetic cancellation.'), { name: 'AbortError', code: 'USER_STOPPED' })
    const cancelledFixture = transportFixture('compatible', [{ frames: reasoningFrames('compatible', ['Synthetic progress.']) }], {
      onReasoning: () => controller.abort(abort),
    })
    const cancelled = loopFixture('cancelled-runaway-fixture', cancelledFixture, { signal: controller.signal, maxAttempts: 1 })
    await assert.rejects(cancelled.run, (error) => error === abort)
    assert.equal(cancelled.audit.writes, 0)
    assert.ok(!cancelled.audit.checkpoint.final)
    assertPhysicalAttempts(cancelledFixture, 1)
  }),
]

export default defineOfflineEvalSuite({ id: 'reasoning-runaway', title: 'Reasoning and interrupted tool-stream boundaries', version: 1, cases })
