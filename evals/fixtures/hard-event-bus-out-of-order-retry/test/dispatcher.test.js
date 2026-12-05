import assert from 'node:assert/strict'
import test from 'node:test'
import { createEventDispatcher } from '../src/index.js'

test('buffers out-of-order events per partition and flushes contiguously', async () => {
  const seen = []
  const bus = createEventDispatcher({
    handler: async (ev) => { seen.push(`${ev.partitionKey}:${ev.seq}`) },
  })
  await bus.publish({ id: 'a3', partitionKey: 'A', seq: 3 })
  await bus.publish({ id: 'b1', partitionKey: 'B', seq: 1 })
  await bus.publish({ id: 'a2', partitionKey: 'A', seq: 2 })
  assert.deepEqual(seen, ['B:1'])
  assert.equal(bus.pendingBuffered('A'), 2)
  await bus.publish({ id: 'a1', partitionKey: 'A', seq: 1 })
  assert.deepEqual(seen, ['B:1', 'A:1', 'A:2', 'A:3'])
  assert.equal(bus.pendingBuffered('A'), 0)
})

test('deduplicates repeated event IDs and sequences idempotently', async () => {
  const seen = []
  const bus = createEventDispatcher({ handler: async (ev) => { seen.push(ev.id) } })
  await bus.publish({ id: 'e1', partitionKey: 'P', seq: 1 })
  await bus.publish({ id: 'e1', partitionKey: 'P', seq: 1 })
  await bus.publish({ id: 'e1-dup-seq', partitionKey: 'P', seq: 1 })
  assert.deepEqual(seen, ['e1'])
  assert.equal(bus.getMetrics().deduplicated, 2)
})

test('retries transient failures up to maxRetries, routes exhausted events to DLQ, and replays cleanly', async () => {
  const attempts = new Map()
  let allowFailEvent = false
  const delivered = []
  const bus = createEventDispatcher({
    maxRetries: 2,
    handler: async (ev) => {
      const count = (attempts.get(ev.id) || 0) + 1
      attempts.set(ev.id, count)
      if (ev.id === 'flaky' && count <= 2) throw new Error('transient')
      if (ev.id === 'poison' && !allowFailEvent) throw new Error('downstream down')
      delivered.push(ev.id)
    },
  })
  await bus.publish({ id: 'flaky', partitionKey: 'X', seq: 1 })
  assert.deepEqual(delivered, ['flaky'])
  assert.equal(bus.getMetrics().retried, 2)

  await bus.publish({ id: 'poison', partitionKey: 'X', seq: 2 })
  await bus.publish({ id: 'after', partitionKey: 'X', seq: 3 })
  assert.equal(bus.getDeadLetters().length, 1)
  assert.equal(bus.getDeadLetters()[0].event.id, 'poison')
  assert.deepEqual(delivered, ['flaky', 'after'])

  allowFailEvent = true
  const replayed = await bus.replayDeadLetters()
  assert.equal(replayed, 1)
  assert.equal(bus.getDeadLetters().length, 0)
  assert.equal(await bus.replayDeadLetters(), 0)
})
