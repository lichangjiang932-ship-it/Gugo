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
const { runToolLoop } = await import('../server/services/loop/index.js')
const { upsertSession, listMessages } = await import('../server/services/sessionStore.js')
const { listTurnEvents } = await import('../server/services/turnEventStore.js')
const {
  isAutoRecoverableLoopOutcome,
  isAutoRecoverableModelStreamInterruption,
  MODEL_STREAM_TIMEOUT_RECOVERY_MARKER,
  prepareRecoveredCheckpointForStreamRetry,
  resolveHostAutoRecoverModelTimeoutMax,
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

function createTestEngine({ runModel, executeTool = async () => ({ ok: true }), toolSpecs = [], autoRecoverModelStreamTimeouts = 3 }) {
  return new TurnEngine({
    runLoop: runToolLoop,
    runModel,
    executeTool,
    toolSpecs,
    preparePromptContext: async () => ({ messages: [], skillIds: [] }),
    scheduleMemoryExtraction: () => {},
    runMemoryModel: async () => '',
    readApprovalMode: () => 'normal',
    readFileAccessStatus: () => ({ grants: [] }),
    readRuntimePlugins: () => [],
    readRuntimePluginStates: () => [],
    resolveToolSpecs: async () => toolSpecs,
    autoRecoverModelStreamTimeouts,
    autoRecoverModelStreamRetryDelayMs: 5,
  })
}

test('stream interruption classifier accepts transient timeouts, disconnects, 5xx/429 gateways, SSE error frames, and loop truncations while rejecting permanent client/billing/side-effect errors', () => {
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
      true,
      upstreamCode,
    )
  }
  for (const upstreamStatus of [408, 425, 429, 500, 502, 503, 504, 529]) {
    assert.equal(
      isAutoRecoverableModelStreamInterruption({
        code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
        upstreamStatus,
      }),
      true,
      `transient HTTP ${upstreamStatus}`,
    )
  }
  assert.equal(
    isAutoRecoverableModelStreamInterruption({
      code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
      transportPhase: 'response',
    }),
    true,
    'mid-stream SSE error frame',
  )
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

test('prepareRecoveredCheckpointForStreamRetry clears matching in-flight invocation, synthetic terminal final state, and deduplicates recovery guidance', () => {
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
  }
  const recovered = prepareRecoveredCheckpointForStreamRetry({
    checkpointState: checkpoint,
    error: { modelRequestId: 'mr_stalled', upstreamCode: 'MODEL_TIMEOUT', timeoutPhase: 'idle' },
  })
  assert.equal(recovered.restoredCheckpointState.modelInvocation, null)
  assert.equal(recovered.restoredCheckpointState.final, null)
  assert.equal(Object.hasOwn(recovered.restoredCheckpointState, 'deliveryArtifactIds'), false)
  assert.deepEqual(recovered.restoredCheckpointState.toolCalls, checkpoint.toolCalls)
  assert.equal(recovered.messages.some((m) => m.role === 'assistant' && m.content === '任务尚未完成。'), false)
  const recoveryNotices = recovered.messages.filter((m) => String(m.content || '').startsWith(MODEL_STREAM_TIMEOUT_RECOVERY_MARKER))
  assert.equal(recoveryNotices.length, 1)
  assert.match(recoveryNotices[0].content, /write_file/i)
})

test('TurnEngine auto-recovers from 180s idle timeout, transient HTTP 502, and stream truncation without stopping mid-turn', async () => {
  const sessionId = 'session-auto-recover-multi'
  upsertSession({ id: sessionId, userId, title: 'Auto recover multi', createdAt: Date.now() })
  let calls = 0
  let thirdAttemptMessages = []
  const engine = createTestEngine({
    autoRecoverModelStreamTimeouts: 3,
    runModel: async (request) => {
      calls += 1
      if (calls === 1) {
        await request.onTextDelta?.('我先把这份实习方案转成可编辑的 PPT。', { modelName: 'test-model' })
        throw makeStreamTimeoutError(request)
      }
      if (calls === 2) {
        throw makeStreamTimeoutError(request, {
          upstreamCode: '',
          timeoutPhase: undefined,
          transportPhase: 'response',
          upstreamStatus: 502,
        })
      }
      thirdAttemptMessages = request.messages
      await request.onTextDelta?.('已按拆分步骤生成并校验完成。', { modelName: 'test-model' })
      return { content: '已按拆分步骤生成并校验完成。', toolCalls: [], finishReason: 'stop' }
    },
  })

  const started = await engine.startTurn({
    userId,
    sessionId,
    content: '做成ppt',
    modelName: 'test-model',
    modelProviderId: 'test-provider',
  })
  await engine.waitForTurn({ userId, sessionId, turnId: started.turnId })

  assert.equal(calls, 3)
  const events = listTurnEvents({ userId, sessionId, turnId: started.turnId, limit: 200 })
  assert.equal(events.some((e) => e.type === 'turn.blocked' || e.type === 'turn.failed'), false)
  assert.equal(events.at(-1)?.type, 'turn.completed')
  assert.equal(
    thirdAttemptMessages.some((m) => m.role === 'system' && String(m.content || '').startsWith(MODEL_STREAM_TIMEOUT_RECOVERY_MARKER)),
    true,
  )
  const assistantMsg = listMessages({ userId, sessionId, limit: 20 }).find((m) => m.id === `${started.turnId}:assistant`)
  assert.equal(assistantMsg?.content, '已按拆分步骤生成并校验完成。')

  // Stream truncation (finishReason: 'truncated') also self-heals from checkpoint
  const truncSession = 'session-auto-recover-truncated'
  upsertSession({ id: truncSession, userId, title: 'Truncated recovery', createdAt: Date.now() })
  let truncCalls = 0
  const truncEngine = createTestEngine({
    autoRecoverModelStreamTimeouts: 2,
    runModel: async () => {
      truncCalls += 1
      if (truncCalls === 1) {
        return { content: '前半段输出', toolCalls: [], finishReason: 'truncated' }
      }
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

test('TurnEngine auto-recovery after a completed tool round never replays the completed tool', async () => {
  const sessionId = 'session-auto-recover-post-tool'
  upsertSession({ id: sessionId, userId, title: 'Auto recover post tool', createdAt: Date.now() })
  const toolSpec = {
    type: 'function',
    function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  }
  let modelCalls = 0
  let toolExecutions = 0
  const engine = createTestEngine({
    autoRecoverModelStreamTimeouts: 2,
    toolSpecs: [toolSpec],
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
  assert.equal(modelCalls, 3)
  const events = listTurnEvents({ userId, sessionId, turnId: started.turnId, limit: 200 })
  assert.equal(events.at(-1)?.type, 'turn.completed')
})

test('TurnEngine respects retry cap and never auto-replays strict mode (0) or permanent HTTP 402/401 rejections', async () => {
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

  // Case 2: cap of 1 retry allows 2 total attempts then cleanly falls back to turn.blocked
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
  assert.equal(capCalls, 2)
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
