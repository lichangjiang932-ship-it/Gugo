import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-stream-timeout-recovery-'))
const previousDataDir = process.env.APP_DATA_DIR
process.env.APP_DATA_DIR = tempDir

const { closeDb, createUser } = await import('../server/db.js')
const { TurnEngine } = await import('../server/services/TurnEngine.js')
const { runToolLoop } = await import('../server/services/toolLoopRuntime.js')
const { upsertSession } = await import('../server/services/sessionStore.js')
const { listTurnEvents } = await import('../server/services/turnEventStore.js')
const { getTurnCheckpoint } = await import('../server/services/turnCheckpointStore.js')
const {
  isAutoRecoverableLoopOutcome,
  isAutoRecoverableModelStreamInterruption,
  MODEL_STREAM_TIMEOUT_RECOVERY_MARKER,
  prepareRecoveredCheckpointForStreamRetry,
  resolveHostAutoRecoverModelTimeoutMax,
  runLoopWithStreamTimeoutRecovery,
} = await import('../server/services/turnStreamTimeoutRecovery.js')

const userId = 'stream-timeout-user'
createUser({ id: userId, email: 'stream-timeout@example.invalid', now: Date.now() })

test.after(() => {
  closeDb()
  if (previousDataDir === undefined) delete process.env.APP_DATA_DIR
  else process.env.APP_DATA_DIR = previousDataDir
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function makeStreamTimeoutError(request, overrides = {}) {
  const err = new Error('Model stream timed out while awaiting output.')
  err.code = 'MODEL_REQUEST_OUTCOME_UNKNOWN'
  err.statusCode = 409
  err.retryable = false
  err.unsafeToReplay = true
  err.requiresUserVerification = true
  err.recoveryKind = 'model_request_outcome_unknown'
  err.modelRequestId = request?.modelRequestId || 'mr_timeout_fixture'
  err.transportPhase = 'idle'
  err.timeoutPhase = 'idle'
  err.timeoutMs = 180_000
  err.upstreamCode = 'MODEL_TIMEOUT'
  return Object.assign(err, overrides)
}

function createTestEngine({
  runModel, executeTool = async () => ({ ok: true }), toolSpecs = [],
  autoRecoverModelStreamTimeouts = 3, readFileAccessStatus = () => ({ grants: [] }),
}) {
  return new TurnEngine({
    runLoop: runToolLoop,
    runModel,
    executeTool,
    toolSpecs,
    preparePromptContext: async () => ({ messages: [], skillIds: [] }),
    scheduleMemoryExtraction: () => {},
    runMemoryModel: async () => '',
    readApprovalMode: () => 'normal',
    readFileAccessStatus,
    readRuntimePlugins: () => [],
    readRuntimePluginStates: () => [],
    resolveToolSpecs: async () => toolSpecs,
    autoRecoverModelStreamTimeouts,
    autoRecoverModelStreamRetryDelayMs: 5,
  })
}

test('stream recovery accepts known transient failures but refuses ambiguous outcomes and unsafe results', () => {
  for (const upstreamCode of [
    'MODEL_TIMEOUT',
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
    'ECONNABORTED',
    'UND_ERR_SOCKET',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'MODEL_STREAM_TRUNCATED',
    'MODEL_STREAM_MALFORMED_FRAME',
  ]) {
    assert.equal(
      isAutoRecoverableModelStreamInterruption({
        code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
        upstreamCode,
      }),
      false,
      upstreamCode,
    )
    assert.equal(isAutoRecoverableModelStreamInterruption({ code: upstreamCode, modelRequestOutcome: 'not_sent' }), true, upstreamCode)
  }
  for (const upstreamStatus of [408, 425, 429, 500, 502, 503, 504, 529]) {
    assert.equal(
      isAutoRecoverableModelStreamInterruption({
        code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
        upstreamStatus,
      }),
      false,
      `unknown outcome after HTTP ${upstreamStatus}`,
    )
    assert.equal(isAutoRecoverableModelStreamInterruption({ upstreamStatus, modelRequestOutcome: 'failed' }), true)
  }
  assert.equal(
    isAutoRecoverableModelStreamInterruption({
      code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
      transportPhase: 'response',
    }),
    false,
    'lack of a final SSE outcome is not a confirmed failure',
  )
  for (const result of [
    { interrupted: true, code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' },
    { interrupted: true, code: 'MODEL_CALL_INTERRUPTED', unsafeToReplay: true },
    { interrupted: true, code: 'MODEL_CALL_INTERRUPTED', error: { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' } },
  ]) assert.equal(isAutoRecoverableLoopOutcome(result), false)
  assert.equal(isAutoRecoverableModelStreamInterruption({ code: 'ETIMEDOUT', unsafeToReplay: true }), false)
  for (const permanentStatus of [400, 401, 402, 403, 404, 413, 422]) {
    assert.equal(
      isAutoRecoverableModelStreamInterruption({
        code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
        upstreamStatus: permanentStatus,
      }),
      false,
      `permanent HTTP ${permanentStatus}`,
    )
  }
  assert.equal(
    isAutoRecoverableModelStreamInterruption({
      code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
      upstreamStatus: 429,
      message: 'insufficient_quota: credit balance is too low',
    }),
    false,
  )
  assert.equal(
    isAutoRecoverableModelStreamInterruption({
      code: 'SIDE_EFFECT_OUTCOME_UNKNOWN',
      upstreamCode: 'MODEL_TIMEOUT',
    }),
    false,
  )
  assert.equal(
    isAutoRecoverableLoopOutcome({ incomplete: true, code: 'MODEL_OUTPUT_TRUNCATED' }),
    true,
  )
  assert.equal(
    isAutoRecoverableLoopOutcome({ incomplete: true, code: 'EMPTY_MODEL_RESPONSE' }),
    true,
  )
  assert.equal(
    isAutoRecoverableLoopOutcome({ incomplete: true, code: 'REASONING_RUNAWAY' }),
    true,
  )
  assert.equal(
    isAutoRecoverableLoopOutcome({ interrupted: true, code: 'MODEL_CALL_INTERRUPTED' }),
    true,
  )
  assert.equal(
    isAutoRecoverableLoopOutcome({ incomplete: true, code: 'TURN_INCOMPLETE', reason: 'iteration_limit_reached' }),
    false,
  )
  assert.equal(resolveHostAutoRecoverModelTimeoutMax({}), 0)
  assert.equal(resolveHostAutoRecoverModelTimeoutMax({ GUGO_AUTO_RECOVER_MODEL_TIMEOUT_MAX: '3' }), 3)
  assert.equal(resolveHostAutoRecoverModelTimeoutMax({ GUGO_AUTO_RECOVER_MODEL_TIMEOUT_MAX: '0' }), 0)
  assert.equal(resolveHostAutoRecoverModelTimeoutMax({ GUGO_AUTO_RECOVER_MODEL_TIMEOUT_MAX: '99' }), 6)
})

test('recovery preparation preserves request fences while removing synthetic terminal copy and deduplicating guidance', () => {
  const checkpoint = {
    iterations: 1,
    toolCalls: [{ id: 'done-1', name: 'read_file' }],
    artifactIds: ['art_1'],
    deliveryArtifactIds: [],
    final: { text: '任务尚未完成。', incomplete: true, reason: 'model_output_truncated' },
    messages: [
      { role: 'user', content: '做成ppt' },
      { role: 'system', content: `${MODEL_STREAM_TIMEOUT_RECOVERY_MARKER} older retry note` },
      { role: 'assistant', content: '任务尚未完成。' },
    ],
    modelInvocation: { id: 'mr_stalled', status: 'in_flight' },
    compactionCheckpoint: { modelInvocation: { id: 'mr_compaction', status: 'in_flight' } },
  }
  const recovered = prepareRecoveredCheckpointForStreamRetry({
    checkpointState: checkpoint,
    error: { modelRequestId: 'mr_stalled', upstreamCode: 'MODEL_TIMEOUT', timeoutPhase: 'idle' },
  })
  assert.deepEqual(recovered.restoredCheckpointState.modelInvocation, checkpoint.modelInvocation)
  assert.deepEqual(recovered.restoredCheckpointState.compactionCheckpoint, checkpoint.compactionCheckpoint)
  assert.equal(recovered.restoredCheckpointState.final, null)
  assert.equal(Object.hasOwn(recovered.restoredCheckpointState, 'deliveryArtifactIds'), false)
  assert.deepEqual(recovered.restoredCheckpointState.toolCalls, checkpoint.toolCalls)
  assert.equal(recovered.messages.some((m) => m.role === 'assistant' && m.content === '任务尚未完成。'), false)
  const recoveryNotices = recovered.messages.filter((m) => String(m.content || '').startsWith(MODEL_STREAM_TIMEOUT_RECOVERY_MARKER))
  assert.equal(recoveryNotices.length, 1)
  assert.match(recoveryNotices[0].content, /write_file/i)
})

test('an otherwise retryable loop result cannot clear an unresolved request or compaction fence', async () => {
  const result = { interrupted: true, code: 'MODEL_CALL_INTERRUPTED' }
  const invocation = { id: 'mr_saved_current', status: 'in_flight' }
  for (const checkpoint of [{ modelInvocation: invocation }, { compactionCheckpoint: { modelInvocation: invocation } }]) {
    let calls = 0
    const events = []
    const returned = await runLoopWithStreamTimeoutRecovery({
      runOnce: async () => ++calls === 1 ? result : { text: 'unexpected retry' },
      loadCheckpoint: async () => ({ state: checkpoint }),
      emitter: async (type) => events.push(type), state: { checkpointIterations: 0 },
      maxAttempts: 1, retryBaseDelayMs: 0,
    })
    assert.equal(returned, result)
    assert.equal(calls, 1)
    assert.deepEqual(events, [])
    assert.deepEqual(checkpoint.modelInvocation ?? checkpoint.compactionCheckpoint.modelInvocation, invocation)
  }
})

test('opt-in loop recovery honors explicit retryability and still allows a known safe continuation', async () => {
  for (const retryable of [false, true]) {
    const result = { incomplete: true, code: 'REASONING_RUNAWAY', reason: 'reasoning_runaway', retryable }
    const next = { text: 'Continued from a conclusively stopped stream.' }
    const checkpoint = { modelInvocation: { id: 'mr_known_failed', status: 'failed' }, final: result }
    let calls = 0
    const events = []
    const returned = await runLoopWithStreamTimeoutRecovery({
      runOnce: async () => ++calls === 1 ? result : next,
      loadCheckpoint: async () => ({ state: checkpoint }),
      emitter: async (type) => events.push(type), state: { checkpointIterations: 0 },
      maxAttempts: 1, retryBaseDelayMs: 0,
    })
    assert.equal(returned, retryable ? next : result)
    assert.equal(calls, retryable ? 2 : 1)
    assert.deepEqual(events, retryable ? ['model.failover', 'model.phase'] : [])
    assert.equal(checkpoint.final, result)
  }
})

test('TurnEngine blocks unknown idle and gateway outcomes even when recovery is enabled', async () => {
  for (const [kind, overrides] of [
    ['idle', {}],
    ['gateway', { upstreamCode: '', timeoutPhase: undefined, transportPhase: 'response', upstreamStatus: 502 }],
  ]) {
    const sessionId = `session-block-auto-recover-${kind}`
    upsertSession({ id: sessionId, userId, title: 'Unknown model receipt', createdAt: Date.now() })
    const requestIds = []
    const engine = createTestEngine({
      autoRecoverModelStreamTimeouts: 3,
      runModel: async (request) => {
        requestIds.push(request.modelRequestId)
        await request.onTextDelta?.('我先检查材料。', { modelName: 'test-model' })
        throw makeStreamTimeoutError(request, overrides)
      },
    })
    const { turnId } = await engine.startTurn({ userId, sessionId, content: '你好', modelName: 'test-model' })
    const scope = { userId, sessionId, turnId }
    await engine.waitForTurn(scope)
    assert.equal(requestIds.length, 1)
    const events = listTurnEvents({ ...scope, limit: 200 })
    assert.equal(events.some((e) => e.type === 'model.failover' || e.type === 'turn.completed'), false)
    const blocked = events.at(-1)
    assert.equal(blocked.type, 'turn.blocked')
    assert.equal(blocked.payload.modelRequestId, requestIds[0])
    assert.equal(blocked.payload.error.nextAction, 'verify_model_request')
    assert.equal(blocked.payload.retryable, false)
    const checkpoint = getTurnCheckpoint(scope)?.state
    assert.equal(checkpoint?.modelInvocation?.status, 'in_flight')
    assert.equal(checkpoint?.modelInvocation?.id, requestIds[0])
    assert.ok(!checkpoint?.final)
  }
})

test('TurnEngine can opt into a new attempt after a conclusively truncated model response', async () => {
  const truncSession = 'session-auto-recover-truncated'
  upsertSession({ id: truncSession, userId, title: 'Truncated recovery', createdAt: Date.now() })
  let truncCalls = 0
  const truncEngine = createTestEngine({
    autoRecoverModelStreamTimeouts: 2,
    runModel: async ({ messages }) => {
      truncCalls += 1
      if (truncCalls === 1) {
        return { content: '前半段输出', toolCalls: [], finishReason: 'truncated' }
      }
      assert.ok(messages.some((message) => message.role === 'system'
        && String(message.content || '').startsWith(MODEL_STREAM_TIMEOUT_RECOVERY_MARKER)))
      return { content: '完整输出已完成。', toolCalls: [], finishReason: 'stop' }
    },
  })
  const truncTurn = await truncEngine.startTurn({
    userId,
    sessionId: truncSession,
    content: '继续写完',
    modelName: 'test-model',
    modelProviderId: 'test-provider',
  })
  await truncEngine.waitForTurn({ userId, sessionId: truncSession, turnId: truncTurn.turnId })
  assert.equal(truncCalls, 2)
  assert.equal(listTurnEvents({ userId, sessionId: truncSession, turnId: truncTurn.turnId, limit: 200 }).at(-1)?.type, 'turn.completed')
})

test('TurnEngine keeps the tool result without replay after an unknown model request', async () => {
  const sessionId = 'session-auto-recover-post-tool'
  upsertSession({ id: sessionId, userId, title: 'Auto recover post tool', createdAt: Date.now() })
  const toolSpec = {
    type: 'function',
    function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  }
  let modelCalls = 0
  let toolExecutions = 0
  let interruptedRequestId
  const engine = createTestEngine({
    autoRecoverModelStreamTimeouts: 2,
    toolSpecs: [toolSpec],
    readFileAccessStatus: () => ({
      grants: [{ id: 'plan-read', path: tempDir, resourceType: 'directory', accessMode: 'read_only', scope: 'session', available: true }],
    }),
    executeTool: async () => {
      toolExecutions += 1
      return { ok: true, path: 'plan.md', content: 'Internship plan content.' }
    },
    runModel: async (request) => {
      modelCalls += 1
      if (modelCalls === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'read-once', type: 'function', function: { name: 'read_file', arguments: '{"path":"plan.md"}' } }],
          finishReason: 'tool_calls',
        }
      }
      if (modelCalls === 2) {
        interruptedRequestId = request.modelRequestId
        throw makeStreamTimeoutError(request, { upstreamCode: 'ECONNRESET', timeoutPhase: undefined, transportPhase: 'response' })
      }
      return { content: 'Read plan.md and completed cleanly after reconnect.', toolCalls: [], finishReason: 'stop' }
    },
  })

  const started = await engine.startTurn({
    userId,
    sessionId,
    content: 'Check plan.md',
    modelName: 'test-model',
    modelProviderId: 'test-provider',
  })
  await engine.waitForTurn({ userId, sessionId, turnId: started.turnId })

  assert.equal(toolExecutions, 1, 'already-completed tool must never run twice')
  assert.equal(modelCalls, 2)
  const scope = { userId, sessionId, turnId: started.turnId }
  const events = listTurnEvents({ ...scope, limit: 200 })
  assert.equal(events.at(-1)?.type, 'turn.blocked')
  assert.equal(events.at(-1)?.payload.modelRequestId, interruptedRequestId)
  assert.equal(events.some((event) => event.type === 'model.failover'), false)
  const checkpoint = getTurnCheckpoint(scope)?.state
  assert.equal(checkpoint?.modelInvocation?.status, 'in_flight')
  assert.equal(checkpoint?.modelInvocation?.id, interruptedRequestId)
  assert.ok(checkpoint?.messages.some((message) => message.role === 'tool' && message.tool_call_id === 'read-once'))
})

test('TurnEngine does not auto-replay unknown results at any retry cap or after a permanent billing response', async () => {
  // Case 1: autoRecoverModelStreamTimeouts = 0 (strict unit-test default) blocks immediately after 1 attempt
  const strictSession = 'session-strict-no-auto-recover'
  upsertSession({ id: strictSession, userId, title: 'Strict', createdAt: Date.now() })
  let strictCalls = 0
  const strictEngine = createTestEngine({
    autoRecoverModelStreamTimeouts: 0,
    runModel: async (request) => {
      strictCalls += 1
      throw makeStreamTimeoutError(request)
    },
  })
  const strictTurn = await strictEngine.startTurn({ userId, sessionId: strictSession, content: 'hi', modelName: 'test-model' })
  await strictEngine.waitForTurn({ userId, sessionId: strictSession, turnId: strictTurn.turnId })
  assert.equal(strictCalls, 1)
  assert.equal(listTurnEvents({ userId, sessionId: strictSession, turnId: strictTurn.turnId, limit: 100 }).at(-1)?.type, 'turn.blocked')

  // Case 2: a nonzero recovery cap still does not authorize replay of an unknown result.
  const capSession = 'session-capped-auto-recover'
  upsertSession({ id: capSession, userId, title: 'Capped', createdAt: Date.now() })
  let capCalls = 0
  const capEngine = createTestEngine({
    autoRecoverModelStreamTimeouts: 1,
    runModel: async (request) => {
      capCalls += 1
      throw makeStreamTimeoutError(request)
    },
  })
  const capTurn = await capEngine.startTurn({ userId, sessionId: capSession, content: 'hi', modelName: 'test-model' })
  await capEngine.waitForTurn({ userId, sessionId: capSession, turnId: capTurn.turnId })
  assert.equal(capCalls, 1)
  assert.equal(listTurnEvents({ userId, sessionId: capSession, turnId: capTurn.turnId, limit: 100 }).at(-1)?.type, 'turn.blocked')

  // Case 3: HTTP 402 billing error is NEVER auto-replayed even when autoRecoverModelStreamTimeouts=3
  const billingSession = 'session-http402-no-auto-recover'
  upsertSession({ id: billingSession, userId, title: 'HTTP 402', createdAt: Date.now() })
  let billingCalls = 0
  const billingEngine = createTestEngine({
    autoRecoverModelStreamTimeouts: 3,
    runModel: async (request) => {
      billingCalls += 1
      throw makeStreamTimeoutError(request, { upstreamCode: '', timeoutPhase: undefined, upstreamStatus: 402 })
    },
  })
  const billingTurn = await billingEngine.startTurn({ userId, sessionId: billingSession, content: 'hi', modelName: 'test-model' })
  await billingEngine.waitForTurn({ userId, sessionId: billingSession, turnId: billingTurn.turnId })
  assert.equal(billingCalls, 1)
  assert.equal(listTurnEvents({ userId, sessionId: billingSession, turnId: billingTurn.turnId, limit: 100 }).at(-1)?.type, 'turn.blocked')
})
