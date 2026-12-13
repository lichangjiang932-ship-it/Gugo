import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-pause-resume-'))
process.env.APP_DATA_DIR = TMP_DIR

const { TurnEngine } = await import('../server/services/TurnEngine.js')
const { createTurnResolutionRuntime } = await import('../server/services/turnResolutionRuntime.js')
const { createTurnCancellationRuntime } = await import('../server/services/turnCancellationRuntime.js')
const { closeDb } = await import('../server/db.js')
const { upsertSession } = await import('../server/services/sessionStore.js')
const { listTurnEvents } = await import('../server/services/turnEventStore.js')
const { createPendingApproval, getApprovalById } = await import('../server/services/approvalStore.js')
const { waitForDecision } = await import('../server/services/approvalGate.js')
const { issueTestSession } = await import('./helpers/testAuth.js')
const { createTestTurnEnginePersistence } = await import('./helpers/turnEnginePersistence.js')

test.after(() => {
  closeDb()
  fs.rmSync(TMP_DIR, { recursive: true, force: true })
})

test('TurnEngine.pauseTurn mid-execution persists turn.paused (user_paused) and resumeTurn continues to completion', async () => {
  const { userId } = issueTestSession({ email: `pause-e2e-${process.pid}@example.com` })
  const sessionId = 'session-pause-e2e'
  upsertSession({ id: sessionId, userId, title: 'Pause E2E' })

  let runCount = 0
  let releaseFirstRun
  const firstRunStarted = new Promise((resolve) => { releaseFirstRun = resolve })
  const seenStates = []

  const engine = new TurnEngine({
    persistence: createTestTurnEnginePersistence(),
    resolveModelBinding: () => ({
      modelName: 'test-model',
      modelProviderId: 'test-provider',
      modelConfigRevision: 1,
      env: {},
    }),
    runModel: async () => ({ content: 'unused' }),
    runLoop: async ({ signal, loadCheckpoint, saveCheckpoint, onModelDelta }) => {
      runCount += 1
      const restoredState = await loadCheckpoint?.()
      seenStates.push(restoredState || null)
      if (runCount === 1) {
        await onModelDelta?.({ text: '正在分析星盘…' })
        await saveCheckpoint({
          messages: [{ role: 'user', content: 'analyze chart' }],
          artifactIds: ['art_keep_1'],
          iterations: 1,
          modelInvocation: {
            version: 3,
            id: 'mr_in_flight_pause_test',
            idempotencyKey: 'mr_in_flight_pause_test',
            fingerprint: 'a'.repeat(64),
            iteration: 0,
            attempt: 1,
            status: 'in_flight',
            providerAttempts: [],
          },
          final: { text: '已暂停。', paused: true, clarification: { reason_code: 'user_paused' } },
        })
        releaseFirstRun()
        return await new Promise((_resolve, reject) => {
          const onAbort = () => reject(signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      return {
        text: '星盘分析已完成。',
        artifactIds: restoredState?.artifactIds || [],
        iterations: 2,
      }
    },
  })

  const scope = { userId, sessionId, turnId: 't-pause-e2e' }
  await engine.startTurn({ ...scope, content: 'analyze chart' })
  await firstRunStarted

  const pausing = await engine.pauseTurn(scope)
  assert.equal(pausing.status, 'pausing')
  await engine.waitForTurn(scope)

  const afterPause = listTurnEvents(scope)
  const pausedEvent = afterPause.find((event) => event.type === 'turn.paused')
  assert.ok(pausedEvent, 'pauseTurn must persist turn.paused')
  assert.equal(pausedEvent.payload.clarification.reason_code, 'user_paused')
  assert.deepEqual(pausedEvent.payload.artifactIds, ['art_keep_1'])
  assert.equal(afterPause.some((event) => event.type === 'turn.cancelled'), false)
  assert.equal(afterPause.some((event) => event.type === 'turn.blocked'), false)

  // Resume the hand-paused turn without needing a clarification response
  await engine.resumeTurn(scope)
  await engine.waitForTurn(scope)

  const afterResume = listTurnEvents(scope)
  const completedEvent = afterResume.find((event) => event.type === 'turn.completed')
  assert.ok(completedEvent, 'resuming user_paused must run to completion')
  assert.equal(completedEvent.payload.text, '星盘分析已完成。')
  assert.equal(afterResume.some((event) => event.type === 'turn.resumed'), true)

  assert.equal(seenStates.length, 2)
  assert.equal(Object.hasOwn(seenStates[1], 'final'), false)
  assert.equal(seenStates[1].modelInvocation?.status, 'failed')
  assert.equal(seenStates[1].modelInvocation?.errorCode, 'TURN_PAUSE_REQUESTED')
  await engine.shutdown()
})

test('pauseTurn does not cancel pending approvals in SQLite', async () => {
  const released = []
  const aborts = []
  const runtime = createTurnCancellationRuntime({
    readSession: async () => ({ id: 's1', userId: 'u1' }),
    claimLegacySession: async () => null,
    readActiveTurn: () => ({ controller: { abort: (err) => aborts.push(err) } }),
    getTurn: async () => ({ userId: 'u1', sessionId: 's1', turnId: 't1', status: 'running' }),
    requestCancellation: async () => false,
    abortActiveTurn: (running, error) => running.controller.abort(error),
    releaseApproval: (scope) => released.push(scope),
    lastEvent: async () => ({ sequence: 0, type: 'turn.started' }),
    acquireLease: async () => null,
    closeSteeringInbox: async () => {},
    replayEvents: async () => [],
    loadCheckpoint: async () => null,
    now: () => Date.now(),
    createEmitter: () => { const fn = async () => {}; fn.close = async () => {}; return fn },
    writeMessage: async () => {},
  })

  await runtime.pause({ userId: 'u1', sessionId: 's1', turnId: 't1' })
  assert.equal(aborts[0].code, 'TURN_PAUSE_REQUESTED')
  assert.equal(released.length, 0, 'pausing must not cancel persisted pending approvals')
})

test('approvalGate preserves pending SQLite approval on shutdown and pause aborts, and cancels on explicit cancel', async () => {
  const { userId } = issueTestSession({ email: `pause-restart-${process.pid}@example.com` })
  const createRow = (name) => createPendingApproval({
    userId,
    origin: 'chat',
    sessionId: 's-restart',
    stepId: 't-restart',
    toolName: name,
    args: { command: 'git status' },
    risk: 'medium',
    metadataSource: 'declared',
    reason: 'test',
  })

  const shutdownApproval = createRow('bash_exec')
  const shutdownCtrl = new AbortController()
  const shutdownPromise = waitForDecision({
    approvalId: shutdownApproval.id,
    signal: shutdownCtrl.signal,
    pollIntervalMs: 500,
    cancelOnAbort: { userId, approvalId: shutdownApproval.id },
  })
  shutdownCtrl.abort(Object.assign(new Error('shutdown'), { name: 'AbortError', code: 'TURN_ENGINE_SHUTDOWN' }))
  const shutdownOutcome = await shutdownPromise
  assert.equal(shutdownOutcome.proceed, false)
  assert.equal(shutdownOutcome.shutdown, true)
  assert.equal(getApprovalById(shutdownApproval.id)?.status, 'pending')

  const pauseApproval = createRow('bash_exec')
  const pauseCtrl = new AbortController()
  const pausePromise = waitForDecision({
    approvalId: pauseApproval.id,
    signal: pauseCtrl.signal,
    pollIntervalMs: 500,
    cancelOnAbort: { userId, approvalId: pauseApproval.id },
  })
  pauseCtrl.abort(Object.assign(new Error('paused'), { name: 'AbortError', code: 'TURN_PAUSE_REQUESTED' }))
  const pauseOutcome = await pausePromise
  assert.equal(pauseOutcome.proceed, false)
  assert.equal(pauseOutcome.paused, true)
  assert.equal(getApprovalById(pauseApproval.id)?.status, 'pending')

  const cancelApproval = createRow('bash_exec')
  const cancelCtrl = new AbortController()
  const cancelPromise = waitForDecision({
    approvalId: cancelApproval.id,
    signal: cancelCtrl.signal,
    pollIntervalMs: 500,
    cancelOnAbort: { userId, approvalId: cancelApproval.id },
  })
  cancelCtrl.abort(Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'TURN_CANCEL_REQUESTED' }))
  const cancelOutcome = await cancelPromise
  assert.equal(cancelOutcome.proceed, false)
  assert.equal(getApprovalById(cancelApproval.id)?.status, 'cancelled')
})

test('turnResolutionRuntime supports user_paused_resume with optional steering response and clears paused final', () => {
  const runtime = createTurnResolutionRuntime({ normalizePath: (v) => String(v || '').toLowerCase() })
  const normalizedPlain = runtime.normalizeResolution({ type: 'user_paused_resume', paused_sequence: 5 })
  assert.deepEqual(normalizedPlain, { type: 'user_paused_resume', paused_sequence: 5 })

  const normalizedSteered = runtime.normalizeResolution({
    type: 'user_paused_resume',
    paused_sequence: 5,
    response: '改用 TypeScript 实现',
  })
  assert.deepEqual(normalizedSteered, {
    type: 'user_paused_resume',
    paused_sequence: 5,
    response: '改用 TypeScript 实现',
  })

  const state = {
    messages: [{ role: 'user', content: 'task' }],
    final: { paused: true, text: '已暂停。' },
  }
  const plainApplied = runtime.applyToCheckpoint(state, { resolution: normalizedPlain, pausedSequence: 5 })
  assert.equal(Object.hasOwn(plainApplied, 'final'), false)
  assert.equal(plainApplied.messages.length, 1, 'plain resume must not inject synthetic prose')

  const steeredApplied = runtime.applyToCheckpoint(state, { resolution: normalizedSteered, pausedSequence: 5 })
  assert.equal(steeredApplied.messages.length, 2)
  assert.match(steeredApplied.messages[1].content, /改用 TypeScript 实现/)
  assert.equal(steeredApplied.pendingResumeSteering?.content, '改用 TypeScript 实现')

  // Pending pre-pause tool calls must be superseded when the user sends a new
  // message after pausing so the model reads the latest message first.
  const midToolState = {
    messages: [
      { role: 'user', content: 'old task' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'stale-call-1', type: 'function', function: { name: 'bash_exec', arguments: '{"command":"echo hi"}' } }],
      },
    ],
    toolCalls: [{ id: 'stale-call-1', name: 'bash_exec', checkpointStatus: 'pending' }],
    final: { paused: true, text: '已暂停。' },
  }
  const redirected = runtime.applyToCheckpoint(midToolState, { resolution: normalizedSteered, pausedSequence: 5 })
  assert.deepEqual(redirected.toolCalls, [])
  assert.equal(redirected.messages[2].role, 'tool')
  assert.equal(redirected.messages[2].tool_call_id, 'stale-call-1')
  assert.match(redirected.messages[2].content, /tool_execution_superseded_by_steering/)
  assert.equal(redirected.messages[3].role, 'user')
  assert.match(redirected.messages[3].content, /改用 TypeScript 实现/)
})
