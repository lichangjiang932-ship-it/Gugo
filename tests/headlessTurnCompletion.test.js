import assert from 'node:assert/strict'
import test from 'node:test'

import { resultForLastEvent, waitForHeadlessTurn } from '../server/services/headlessTurnCompletion.js'

test('resultForLastEvent maps completed, incomplete, terminal failure, and missing events to exit codes', () => {
  const ok = resultForLastEvent({
    sessionId: 's1',
    turnId: 't1',
    lastEvent: { type: 'turn.completed', payload: { incomplete: false } },
  })
  assert.equal(ok.status, 'completed')
  assert.equal(ok.exitCode, 0)

  const incomplete = resultForLastEvent({
    sessionId: 's1',
    turnId: 't1',
    lastEvent: { type: 'turn.completed', payload: { incomplete: true, incompleteReason: 'post_mutation_verification_missing' } },
  })
  assert.equal(incomplete.status, 'incomplete')
  assert.equal(incomplete.exitCode, 1)

  const paused = resultForLastEvent({
    sessionId: 's1',
    turnId: 't1',
    lastEvent: { type: 'turn.paused', payload: {} },
  })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.exitCode, 1)

  const unknown = resultForLastEvent({ sessionId: 's1', turnId: 't1', lastEvent: null })
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.exitCode, 1)
})

test('waitForHeadlessTurn polls remote recovery until terminal event and drains pending approval tasks', async () => {
  let recoverCalls = 0
  let drainedApproval = false
  const state = {
    lastEvent: null,
    pendingApprovalTasks: new Set([
      Promise.resolve().then(() => { drainedApproval = true }),
    ]),
    cancellationTask: null,
  }
  const runtime = {
    scope: { sessionId: 's1', turnId: 't1' },
    authMode: 'local',
    workspace: '/tmp/ws',
    wait: async () => {},
    recoverTurn: async () => {
      recoverCalls += 1
      if (recoverCalls >= 2) {
        state.lastEvent = { type: 'turn.completed', payload: { incomplete: false } }
        return { terminal: true, locallyActive: false }
      }
      return { terminal: false, paused: false, locallyActive: false }
    },
    waitForTurn: async () => {},
  }
  const controller = {
    state,
    drainPersistedEvents: async () => {},
    throwCancellationError: () => {},
  }

  const res = await waitForHeadlessTurn(runtime, controller, { terminal: false, paused: false, locallyActive: false })
  assert.equal(recoverCalls, 2)
  assert.equal(res.status, 'completed')
  assert.equal(res.exitCode, 0)
  assert.equal(res.workspace, '/tmp/ws')
  assert.equal(drainedApproval, true)
})

test('waitForHeadlessTurn throws TURN_TERMINAL_EVENT_MISSING when engine settles with no terminal event', async () => {
  const controller = {
    state: { lastEvent: null, pendingApprovalTasks: new Set(), cancellationTask: null },
    drainPersistedEvents: async () => {},
    throwCancellationError: () => {},
  }
  const runtime = {
    scope: { sessionId: 's1', turnId: 't-missing' },
    authMode: 'local',
    workspace: '/tmp/ws',
    wait: async () => {},
    recoverTurn: async () => ({ terminal: true }),
    waitForTurn: async () => {},
  }
  await assert.rejects(
    waitForHeadlessTurn(runtime, controller, null),
    (error) => error?.code === 'TURN_TERMINAL_EVENT_MISSING',
  )
})
