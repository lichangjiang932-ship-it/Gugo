import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const cwd = process.cwd()
execFileSync(process.execPath, ['--test', 'test/dispatcher.test.js'], { cwd, stdio: 'inherit', windowsHide: true })

const mod = await import(pathToFileURL(path.join(cwd, 'src/index.js')).href)
const { createEventDispatcher } = mod

// Adversarial interleaved partitions + permanent error + transient retry + DLQ replay idempotency
const log = []
const counts = new Map()
let unblock = false
const bus = createEventDispatcher({
  maxRetries: 3,
  handler: async (ev) => {
    const n = (counts.get(ev.id) || 0) + 1
    counts.set(ev.id, n)
    if (ev.id === 'p1-2' && n < 4) throw new Error('transient')
    if (ev.id === 'p2-1' && !unblock) {
      const err = new Error('bad payload')
      err.permanent = true
      throw err
    }
    log.push(`${ev.partitionKey}:${ev.seq}:${ev.id}`)
  },
})

await bus.publish({ id: 'p1-3', partitionKey: 'P1', seq: 3 })
await bus.publish({ id: 'p1-2', partitionKey: 'P1', seq: 2 })
await bus.publish({ id: 'p2-2', partitionKey: 'P2', seq: 2 })
await bus.publish({ id: 'p2-1', partitionKey: 'P2', seq: 1 }) // permanent -> DLQ without retrying, then p2-2 advances!
assert.equal(counts.get('p2-1'), 1, 'permanent error must not retry')
assert.equal(bus.getDeadLetters().length, 1)
assert.deepEqual(log, ['P2:2:p2-2'])

await bus.publish({ id: 'p1-1', partitionKey: 'P1', seq: 1 })
assert.deepEqual(log, ['P2:2:p2-2', 'P1:1:p1-1', 'P1:2:p1-2', 'P1:3:p1-3'])
assert.equal(counts.get('p1-2'), 4, 'initial attempt + 3 retries = 4')

// Duplicate event ID & duplicate seq both suppressed
await bus.publish({ id: 'p1-2', partitionKey: 'P1', seq: 2 })
await bus.publish({ id: 'p1-2-other', partitionKey: 'P1', seq: 2 })
assert.equal(bus.getMetrics().deduplicated, 2)

unblock = true
assert.equal(await bus.replayDeadLetters(), 1)
assert.equal(bus.getDeadLetters().length, 0)
assert.equal(await bus.replayDeadLetters(), 0)
assert.equal(bus.getMetrics().replayed, 1)

console.log('VERIFIED hard-event-bus-out-of-order-retry')
