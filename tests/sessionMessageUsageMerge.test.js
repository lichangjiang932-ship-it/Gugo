import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeServerSessionSnapshot } from '../src/lib/turnClient/sessionSnapshot.js'
import { mergeServerSessionMessages } from '../src/store/sessionMessageSnapshotMerge.js'

function snapshotMessages(turnId, content, createdAt, modelContext) {
  return normalizeServerSessionSnapshot({ complete: true, messages: [{
    id: `${turnId}:assistant`, role: 'assistant', content, createdAt,
    modelContext: { turnId, ...modelContext },
  }] }).messages
}

test('a completed session snapshot replaces the locally paused cumulative usage without adding both totals', () => {
  const turnId = 'resumed-usage'
  const pausedUsage = { promptTokens: 100, completionTokens: 10, totalTokens: 110 }
  const completedUsage = { promptTokens: 300, completionTokens: 30, totalTokens: 330 }
  const local = snapshotMessages(turnId, 'Waiting', 10, {
    paused: true, pausedSequence: 3, turnModelUsage: pausedUsage,
  })
  const snapshot = snapshotMessages(turnId, 'Completed', 20, { turnModelUsage: completedUsage })

  const messages = mergeServerSessionMessages(local, snapshot)
  assert.equal(messages.length, 1)
  const [merged] = messages
  assert.equal(merged.content, 'Completed')
  assert.equal(merged.meta.paused, false)
  assert.deepEqual(merged.meta.turnModelUsage, completedUsage)
})

test('stale and usage-less snapshots preserve newer measured turn usage', () => {
  const turnId = 'live-usage'
  const liveUsage = { promptTokens: 300, completionTokens: 30, totalTokens: 330 }
  const local = [{
    id: `${turnId}:assistant`, role: 'assistant', content: 'Completed', timestamp: 20,
    meta: { serverTurnId: turnId, serverLastSequence: 8, turnModelUsage: liveUsage },
  }]
  const stale = snapshotMessages(turnId, 'Waiting', 10, {
    paused: true, pausedSequence: 3, turnModelUsage: { promptTokens: 100 },
  })
  const legacy = snapshotMessages(turnId, 'Completed', 20, { usage: { promptTokens: 200 } })

  assert.deepEqual(mergeServerSessionMessages(local, stale)[0].meta.turnModelUsage, liveUsage)
  assert.deepEqual(mergeServerSessionMessages(local, legacy)[0].meta.turnModelUsage, liveUsage)
})
