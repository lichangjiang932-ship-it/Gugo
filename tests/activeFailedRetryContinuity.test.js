import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { closeDb, createUser } from '../server/db.js'
import { TurnEngine } from '../server/services/TurnEngine.js'
import { runToolLoop } from '../server/services/toolLoopRuntime.js'
import { upsertSession } from '../server/services/sessionStore.js'
import { getTurnCheckpoint } from '../server/services/turnCheckpointStore.js'
import { listTurnEvents } from '../server/services/turnEventStore.js'
import { failedRetryAttemptPayload, isValidActiveFailedRetryAttempt } from '../server/services/turnRecoveryProjection.js'
import { createTestTurnEnginePersistence } from './helpers/turnEnginePersistence.js'
import { createTurnResumeRuntime } from '../server/services/turnResumeRuntime.js'
import { recoveryCandidateVersion } from '../server/services/turnEnginePolicy.js'

const scope = { userId: 'active-failed-retry-user', sessionId: 'active-failed-retry-session', turnId: 'active-failed-retry-turn' }
const request = 'Continue the checked edit without replaying completed work.'
const failureCode = 'TASK_VERIFICATION_REPAIR_EXHAUSTED'

function event(sequence, type, payload = {}) {
  const { sessionId, turnId } = scope
  return { id: 'event-' + sequence, sessionId, turnId, sequence, type, payload, createdAt: sequence + 100 }
}

function currentEvents() {
  return listTurnEvents({ ...scope, limit: 1_000 })
}

function currentCheckpoint(sequence) {
  return { ...scope, state: { checkpointVersion: 1 }, eventSequence: sequence, updatedAt: sequence + 100 }
}

function checkpointEvent(sequence) {
  return event(sequence, 'turn.checkpoint', { storage: 'turn_checkpoints', checkpointVersion: 1 })
}

test('a failed retry accepts only its own latest committed post-attempt checkpoint', () => {
  const initial = currentCheckpoint(1)
  const failed = event(2, 'turn.failed', { code: failureCode, error: { code: failureCode, manualRetryable: true } })
  const originalEvents = [event(0, 'turn.started'), checkpointEvent(1), failed]
  const attempt = event(3, 'turn.attempt', failedRetryAttemptPayload(originalEvents, failed, initial))
  const initialHistory = [...originalEvents, attempt]
  assert.equal(isValidActiveFailedRetryAttempt(initialHistory, attempt, initial, scope), true)

  const advanced = currentCheckpoint(5)
  const advancedHistory = [...initialHistory, event(4, 'tool.completed'), checkpointEvent(5)]
  assert.equal(isValidActiveFailedRetryAttempt(advancedHistory, attempt, advanced, scope), true)
  for (const invalid of [initial, currentCheckpoint(3), currentCheckpoint(4), currentCheckpoint(6),
    { ...advanced, userId: 'other-owner' }, { ...advanced, sessionId: 'other-session' }, { ...advanced, turnId: 'other-turn' },
    { ...advanced, updatedAt: advanced.updatedAt + 1 }, { ...advanced, state: { checkpointVersion: 0 } }]) {
    assert.equal(isValidActiveFailedRetryAttempt(advancedHistory, attempt, invalid, scope), false)
  }

  assert.equal(isValidActiveFailedRetryAttempt(advancedHistory, attempt, advanced), false, 'advanced proof must have authenticated owner scope')
  for (const later of [checkpointEvent(6), event(6, 'turn.cancelled'), event(6, 'turn.failed'), event(6, 'turn.attempt', { reason: 'failed_retry' })]) {
    assert.equal(isValidActiveFailedRetryAttempt([...advancedHistory, later], attempt, advanced, scope), false)
  }
  for (const wrongEvent of [
    { ...checkpointEvent(5), sessionId: 'different-session' },
    { ...checkpointEvent(5), payload: { state: {} } },
    { ...checkpointEvent(5), payload: { storage: 'turn_checkpoints', checkpointVersion: 9 } },
  ]) {
    assert.equal(isValidActiveFailedRetryAttempt([...advancedHistory.slice(0, -1), wrongEvent], attempt, advanced, scope), false)
  }
})

test('retrying a rejected answer clears the streamed drafts and the previous public timeline', async (t) => {
  const ids = { userId: 'audit-user', sessionId: 'audit-session', turnId: 'audit-turn' }
  createUser({ id: ids.userId, email: 'audit-retry@example.invalid' })
  upsertSession({ id: ids.sessionId, userId: ids.userId, title: 'Audit retry' })
  const events = () => listTurnEvents({ ...ids, limit: 200 })
  let calls = 0
  const engine = new TurnEngine({
    persistence: createTestTurnEnginePersistence(),
    runLoop: runToolLoop,
    toolSpecs: [], resolveToolSpecs: async () => [],
    preparePromptContext: async () => ({ messages: [], skillIds: [] }),
    scheduleMemoryExtraction: () => {},
    runModel: async (request) => {
      calls++
      const content = calls <= 2 ? 'All tests passed. REJECTED_' + calls : 'Verification is pending.'
      await request.onTextDelta?.(content)
      return { content, toolCalls: [], finishReason: 'stop', streamed: true }
    },
  })
  t.after(async () => { await engine.shutdown(); closeDb() })
  await engine.startTurn({ ...ids, content: 'What is the current status?', modelName: 'test-model' })
  await engine.waitForTurn(ids)
  const failure = events().at(-1)
  assert.equal(failure.type, 'turn.failed')
  assert.equal(failure.payload.code, 'FINAL_ANSWER_EVIDENCE_CONTRADICTION')
  assert.equal(failure.payload.partialText, '')
  assert.equal(events().filter(item => item.type === 'assistant.delta').length, 2)
  await engine.resumeTurn({ ...ids, retryFailed: true })
  await engine.waitForTurn(ids)
  const retry = events().find(item => item.type === 'turn.attempt' && item.payload.reason === 'failed_retry')
  assert.equal(retry.payload.assistantText, '')
  assert.equal(events().at(-1).type, 'turn.completed')
  assert.equal(calls, 3)
  assert.equal(getTurnCheckpoint(ids).state.publicTimeline?.text, 'Verification is pending.')
})

test('only rejected answers discard both legacy partial text and the stream prefix', () => {
  const prefix = [event(1, 'assistant.delta', { text: 'saved' })]
  const attempt = payload => failedRetryAttemptPayload(prefix, event(2, 'turn.failed', payload), currentCheckpoint(1))
  assert.equal(attempt({ partialText: '' }).assistantText, 'saved')
  assert.equal(attempt({ partialText: 'audited' }).assistantText, 'audited')
  assert.equal(attempt({ error: { code: 'FINAL_ANSWER_EVIDENCE_CONTRADICTION' }, partialText: 'rejected' }).assistantText, '')
  assert.equal(attempt({ incompleteReason: 'final_answer_evidence_contradiction' }).assistantText, '')
})

test('a restarted engine continues an advanced retry with the consumed budget and receipts intact', { timeout: 15_000 }, async (t) => {
  createUser({ id: scope.userId, email: 'active-failed-retry@example.com' })
  upsertSession({ id: scope.sessionId, userId: scope.userId, title: 'Retry fixture' })
  const persistence = createTestTurnEnginePersistence()
  const signalReady = Promise.withResolvers()
  let firstHostCalls = 0
  let secondHostCalls = 0
  const first = new TurnEngine({
    persistence, scheduleMemoryExtraction: () => {},
    runLoop: async ({ saveCheckpoint, loadCheckpoint, signal }) => {
      firstHostCalls += 1
      if (firstHostCalls === 1) {
        await saveCheckpoint({
          messages: [{ role: 'user', content: request }],
          artifactIds: [], iterations: 3, final: { incomplete: true },
          budget: { used: 8, modelCalls: 3 },
          completionGuards: { pendingMutationTargets: ['src/result.js'], mutationVerificationRetries: 5 },
        })
        return { incomplete: true, code: failureCode, reason: 'task_verification_repair_exhausted',
          retryable: false, manualRetryable: true, iterations: 3 }
      }

      const restored = await loadCheckpoint()
      assert.equal(restored.budget.used, 0)
      assert.equal(restored.budget.priorUsage.used, 8)
      assert.equal(restored.completionGuards.mutationVerificationRetries, 0)
      const stop = new Promise(resolve => {
        if (signal.aborted) resolve(signal.reason)
        else signal.addEventListener('abort', () => resolve(signal.reason), { once: true })
      })
      await saveCheckpoint({
        ...restored,
        iterations: 5,
        budget: { ...restored.budget, used: 4, modelCalls: 2 },
        completionGuards: {
          ...restored.completionGuards,
          mutationVerificationRetries: 2,
          pendingMutationTargets: [],
          mutationContentDigests: { 'src/result.js': 'a'.repeat(64) },
        },
      })
      signalReady.resolve()
      throw await stop
    },
  })
  t.after(async () => { await first.shutdown(); closeDb() })

  await first.startTurn({ ...scope, content: request })
  await first.waitForTurn(scope)
  assert.equal(currentEvents().at(-1).type, 'turn.failed')
  await first.resumeTurn({ ...scope, retryFailed: true })
  await signalReady.promise
  await first.shutdown()
  const retryEvent = currentEvents().find(item => item.type === 'turn.attempt' && item.payload.reason === 'failed_retry')
  const beforeRestart = getTurnCheckpoint(scope)
  assert.ok(beforeRestart.eventSequence > retryEvent.sequence)
  assert.equal(currentEvents().at(-1).type, 'turn.checkpoint')

  const second = new TurnEngine({
    persistence, scheduleMemoryExtraction: () => {},
    runLoop: async ({ loadCheckpoint }) => {
      secondHostCalls += 1
      const restored = await loadCheckpoint()
      assert.equal(restored.budget.used, 4)
      assert.equal(restored.budget.modelCalls, 2)
      assert.equal(restored.budget.priorUsage.used, 8)
      assert.equal(restored.completionGuards.mutationVerificationRetries, 2)
      assert.deepEqual(restored.completionGuards.pendingMutationTargets, [])
      assert.deepEqual(restored.completionGuards.mutationContentDigests, { 'src/result.js': 'a'.repeat(64) })
      return { text: 'Finished from the persisted verification result.', iterations: 6 }
    },
  })
  try {
    await Promise.all([second.resumeTurn(scope), second.resumeTurn(scope)])
    await second.waitForTurn(scope)
    const timeline = currentEvents()
    assert.equal(timeline.at(-1).type, 'turn.completed')
    assert.equal(timeline.filter(item => item.type === 'turn.attempt' && item.payload.reason === 'failed_retry').length, 1)
    assert.equal(firstHostCalls, 2)
    assert.equal(secondHostCalls, 1)
  } finally {
    await second.shutdown()
  }
})

function raceFixture({
  locallyActive = true, continuedGap = false, controlType = null,
  foreignCheckpoint = false, verifiedLease = true, deadLetter = false,
} = {}) {
  const firstCheckpoint = currentCheckpoint(1)
  const lastFailure = event(2, 'turn.failed', { code: failureCode, error: { code: failureCode, manualRetryable: true } })
  const events = [event(0, 'turn.started', { content: request }), checkpointEvent(1), lastFailure]
  events.push(event(3, 'turn.attempt', failedRetryAttemptPayload(events, lastFailure, firstCheckpoint)))
  const scopeKey = [scope.userId, scope.sessionId, scope.turnId].join('\u0000')
  const lease = { ownerId: 'fixture-worker', fencingToken: 9 }
  const active = locallyActive ? new Map([[scopeKey, { controller: new AbortController(), executionLease: lease }]]) : new Map()
  let replayCount = 0
  let reads = 0
  const scheduled = []
  const emitterSequences = []
  const runtime = createTurnResumeRuntime({
    active,
    deps: {
      readSession: async () => ({ id: scope.sessionId }),
      lastEvent: async ({ type }) => type === 'turn.started' ? events[0] : events.at(-1),
      readRecoveryState: async () => deadLetter && reads > 0 ? {
        status: 'dead_letter', candidateVersion: recoveryCandidateVersion(events.at(-1)),
      } : null,
      replayEvents: async ({ after, limit }) => {
        replayCount += 1
        return events.filter(item => item.sequence > after).slice(0, limit)
      },
      prepareInlineSkills: () => [],
      runtimeCore: {
        checkpoint: {
          load: async () => {
            reads += 1
            if (reads === 1) {
              events.push(checkpointEvent(4))
              if (controlType === 'turn.paused') events.push(event(5, controlType, { clarification: { reason_code: 'user_paused' } }))
              return currentCheckpoint(4)
            }
            if (reads === 2) {
              if (controlType && controlType !== 'turn.paused') events.push(event(5, controlType))
              else if (continuedGap) events.push(checkpointEvent(5))
              return {
                ...currentCheckpoint(continuedGap ? 5 : 4),
                ...(foreignCheckpoint ? { userId: 'different-owner' } : {}),
              }
            }
            return assert.fail('retry recovery must not loop fetching checkpoints')
          },
        },
        lease: { proof: async () => verifiedLease ? lease : { ...lease, fencingToken: 10 } },
      },
    },
    getTurn: async () => {
      const latest = events.at(-1)
      const status = { 'turn.cancelled': 'cancelled', 'turn.blocked': 'blocked', 'turn.paused': 'paused' }[latest.type]
      return { ...scope, status: status || (locallyActive ? 'running' : 'interrupted'), lastEvent: latest }
    },
    resolveModelBinding: () => ({}),
    createEmitter: ({ sequence }) => {
      emitterSequences.push(sequence)
      return Object.assign(() => assert.fail('no control events should be emitted'), { close: async () => {} })
    },
    schedule: async (input) => {
      scheduled.push(input)
      return true
    },
  })
  return { runtime, scheduled, emitterSequences, counts: () => ({ replayCount, reads }) }
}

test('resume retries an overtaken event snapshot once and schedules only from the caught-up head', async () => {
  for (const locallyActive of [true, false]) {
    const fixture = raceFixture({ locallyActive })
    const result = await fixture.runtime.resumeTurn(scope)
    assert.equal(result.locallyActive, true)
    assert.equal(result.scheduled, !locallyActive)
    assert.deepEqual(fixture.emitterSequences, locallyActive ? [] : [5])
    assert.deepEqual(fixture.counts(), { replayCount: 2, reads: 2 })
    if (!locallyActive) {
      assert.equal(fixture.scheduled[0].failedRetryStartCheckpoint, 1)
      assert.equal(fixture.scheduled[0].failedRetryActive, true)
      assert.equal(fixture.scheduled[0].manualFailedRetryActive, true)
    }
  }
})

test('refresh honors cancellation, a new pause, and dead-letter state instead of scheduling from stale events', async () => {
  for (const controlType of ['turn.cancelled', 'turn.paused']) {
    const fixture = raceFixture({ controlType })
    const result = await fixture.runtime.resumeTurn(scope)
    assert.equal(result.turn.status, controlType === 'turn.cancelled' ? 'cancelled' : 'paused')
    assert.equal(result.terminal, controlType === 'turn.cancelled')
    assert.equal(result.locallyActive, false)
    assert.deepEqual(fixture.emitterSequences, [])
  }
  for (const props of [{ controlType: 'turn.blocked' }, { deadLetter: true }]) {
    const fixture = raceFixture(props)
    await assert.rejects(fixture.runtime.resumeTurn(scope), { code: 'TURN_RECOVERY_DEAD_LETTER', retryable: false })
    assert.deepEqual(fixture.emitterSequences, [])
  }
})

test('if the checkpoint advances again, only a proven local owner can acknowledge a no-resolution reconnect', async () => {
  const local = raceFixture({ continuedGap: true })
  const result = await local.runtime.resumeTurn(scope)
  assert.equal(result.locallyActive, true)
  assert.equal(result.scheduled, false)
  assert.deepEqual(local.counts(), { replayCount: 2, reads: 2 })
  assert.deepEqual(local.emitterSequences, [])

  for (const [properties, input] of [
    [{ locallyActive: false }, scope],
    [{ verifiedLease: false }, scope],
    [{}, { ...scope, resolution: { type: 'user_paused_resume', paused_sequence: 4 } }],
    [{}, { ...scope, retryRecovery: true }],
  ]) {
    const fixture = raceFixture({ continuedGap: true, ...properties })
    await assert.rejects(fixture.runtime.resumeTurn(input), { code: 'TURN_EVENT_SEQUENCE_GAP', retryable: true })
    assert.deepEqual(fixture.counts(), { replayCount: 2, reads: 2 })
    assert.deepEqual(fixture.emitterSequences, [])
  }
})

test('a foreign checkpoint encountered during refresh fails closed even with a local active entry', async () => {
  const fixture = raceFixture({ continuedGap: true, foreignCheckpoint: true })
  await assert.rejects(fixture.runtime.resumeTurn(scope), { code: 'TURN_FAILED_RETRY_ATTEMPT_INVALID', retryable: false })
  assert.deepEqual(fixture.emitterSequences, [])
})
