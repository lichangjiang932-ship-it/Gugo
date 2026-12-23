import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createHistoryLoader,
  hasHistory,
  preserveHistory,
} from '../src/store/sessionSnapshotHistory.js'

function snapshot(overrides = {}) {
  return {
    complete: false,
    revision: 'r1',
    turnEventRevision: 't1',
    historyCursor: { offset: 2, total: 5, revision: 'r1', turnEventRevision: 't1' },
    messages: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    ...overrides,
  }
}

test('hasHistory requires a matching incomplete cursor with an interior offset', () => {
  assert.equal(hasHistory(snapshot()), true)
  assert.equal(hasHistory(snapshot({ complete: true })), false)
  assert.equal(hasHistory(snapshot({ revision: 'r2' })), false)
  assert.equal(hasHistory(snapshot({ turnEventRevision: 't2' })), false)
  assert.equal(hasHistory(snapshot({ historyCursor: { offset: 0, total: 5, revision: 'r1', turnEventRevision: 't1' } })), false)
  assert.equal(hasHistory(snapshot({ historyCursor: { offset: 5, total: 5, revision: 'r1', turnEventRevision: 't1' } })), false)
  assert.equal(hasHistory(null), false)
})

test('createHistoryLoader applies a window snapshot and deduplicates concurrent loads', async () => {
  const state = {
    activeSessionId: 's1',
    sessions: [{
      id: 's1', serverRevision: 'r1', serverTurnEventRevision: 't1',
      historyCursor: { offset: 2, total: 5, revision: 'r1', turnEventRevision: 't1' },
    }],
  }
  let resolveWindow
  let windowCalls = 0
  const applied = []
  const failures = []
  const load = createHistoryLoader({
    getState: () => state,
    getSessionCredential: () => 'cred',
    fetchSessionSnapshot: async () => snapshot(),
    fetchSessionWindow: ({ before }) => {
      windowCalls += 1
      assert.deepEqual(before, { offset: 2, total: 5, revision: 'r1', turnEventRevision: 't1' })
      return new Promise((resolve) => { resolveWindow = resolve })
    },
    applyServerAction: (action) => applied.push(action),
    reportFailure: (error) => failures.push(error),
  })
  const action = { type: 'LOAD_SESSION_HISTORY', payload: { sessionId: 's1', full: false } }
  const first = load(action, {})
  const second = load(action, {})
  assert.equal(first, second)
  assert.equal(windowCalls, 1)
  const next = snapshot({ messages: [{ id: 'x' }, { id: 'a' }, { id: 'b' }, { id: 'c' }], historyCursor: { offset: 1, total: 5, revision: 'r1', turnEventRevision: 't1' } })
  resolveWindow(next)
  assert.equal(await first, true)
  assert.equal(applied.length, 1)
  assert.equal(applied[0].type, 'APPLY_SERVER_SESSION_SNAPSHOT')
  assert.equal(applied[0].payload.snapshot, next)
  assert.equal(failures.length, 0)
})

test('createHistoryLoader falls back to a fresh window only for SESSION_SNAPSHOT_CHANGED', async () => {
  const state = {
    activeSessionId: 's1',
    sessions: [{
      id: 's1', serverRevision: 'r1', serverTurnEventRevision: 't1',
      historyCursor: { offset: 2, total: 5, revision: 'r1', turnEventRevision: 't1' },
    }],
  }
  const calls = []
  const applied = []
  const fresh = snapshot({ messages: [{ id: 'z' }, { id: 'a' }], historyCursor: { offset: 1, total: 5, revision: 'r1', turnEventRevision: 't1' } })
  const load = createHistoryLoader({
    getState: () => state,
    getSessionCredential: () => 'cred',
    fetchSessionSnapshot: async () => snapshot(),
    fetchSessionWindow: async (input) => {
      calls.push(input)
      if (calls.length === 1) throw Object.assign(new Error('changed'), { code: 'SESSION_SNAPSHOT_CHANGED' })
      return fresh
    },
    applyServerAction: (action) => applied.push(action),
    reportFailure: () => { throw new Error('must not report expected fallback') },
  })
  const result = await load({ type: 'LOAD_SESSION_HISTORY', payload: { sessionId: 's1', full: false } }, {})
  assert.equal(result, true)
  assert.equal(calls.length, 2)
  assert.ok(calls[0].before)
  assert.deepEqual(calls[1], { sessionId: 's1' })
  assert.equal(applied.length, 1)
  assert.equal(applied[0].payload.snapshot, fresh)
})

test('createHistoryLoader reports failures and ignores stale responses when the credential changes', async () => {
  let credential = 'cred-a'
  const state = {
    activeSessionId: 's1',
    sessions: [{
      id: 's1', serverRevision: 'r1', serverTurnEventRevision: 't1',
      historyCursor: { offset: 2, total: 5, revision: 'r1', turnEventRevision: 't1' },
    }],
  }
  const failures = []
  const applied = []
  let rejectWindow
  const load = createHistoryLoader({
    getState: () => state,
    getSessionCredential: () => credential,
    fetchSessionSnapshot: async () => snapshot(),
    fetchSessionWindow: () => new Promise((_, reject) => { rejectWindow = reject }),
    applyServerAction: (action) => applied.push(action),
    reportFailure: (error) => failures.push(error),
  })
  const pending = load({ type: 'LOAD_SESSION_HISTORY', payload: { sessionId: 's1', full: false } }, {})
  credential = 'cred-b'
  rejectWindow(new Error('network down'))
  assert.equal(await pending, false)
  assert.equal(applied.length, 0)
  assert.equal(failures.length, 0)
})

test('preserveHistory prepends only the unseen prefix from the same snapshot revision', async () => {
  const session = { id: 's1', serverRevision: 'r1', serverTurnEventRevision: 't1', messages: [{ id: 'b' }, { id: 'c' }] }
  const plan = { messages: [{ id: 'B2' }] }
  await preserveHistory(plan, session, async () => snapshot({ complete: true, messages: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }))
  assert.deepEqual(plan.sourceMessages.map((message) => message.id), ['a', 'b', 'c'])
  assert.deepEqual(plan.messages.map((message) => message.id), ['a', 'B2'])

  await assert.rejects(
    () => preserveHistory({ messages: [] }, session, async () => snapshot({ complete: true, revision: 'r2' })),
    (error) => error?.code === 'SESSION_SNAPSHOT_CHANGED',
  )
  await assert.rejects(
    () => preserveHistory({ messages: [] }, session, async () => snapshot({ complete: true, messages: [{ id: 'b' }, { id: 'x' }] })),
    (error) => error?.code === 'SESSION_SNAPSHOT_CHANGED',
  )
})
