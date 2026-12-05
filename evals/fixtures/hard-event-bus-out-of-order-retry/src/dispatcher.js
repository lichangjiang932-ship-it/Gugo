import { createPartitionSequencer } from './sequencer.js'
import { createDeadLetterQueue } from './deadLetter.js'
import { createMetrics } from './metrics.js'
import { shouldRetry } from './retryPolicy.js'

export function createEventDispatcher({ handler, maxRetries = 2 } = {}) {
  const sequencer = createPartitionSequencer()
  const dlq = createDeadLetterQueue()
  const metrics = createMetrics()
  const seenIds = new Set()

  async function deliverSingle(event) {
    let attempt = 0
    for (;;) {
      try {
        await handler(event)
        metrics.delivered += 1
        return { status: 'delivered', attempts: attempt + 1 }
      } catch (error) {
        if (shouldRetry(error, attempt, maxRetries)) {
          attempt += 1
          metrics.retried += 1
          continue
        }
        // BUG: throws instead of routing to DLQ and advancing cleanly
        throw error
      }
    }
  }

  return {
    async publish(event) {
      // BUG: does not deduplicate duplicate event IDs before enqueue/dispatch
      seenIds.add(event.id)
      const ready = sequencer.enqueue(event)
      const results = []
      for (const item of ready) {
        results.push(await deliverSingle(item))
      }
      return results
    },
    async replayDeadLetters() {
      const pending = dlq.list()
      let replayed = 0
      for (const entry of pending) {
        await handler(entry.event)
        replayed += 1
        // BUG: forgets to remove from DLQ and update metrics.replayed
      }
      return replayed
    },
    getDeadLetters() {
      return dlq.list()
    },
    getMetrics() {
      return { ...metrics }
    },
    pendingBuffered(partitionKey) {
      return sequencer.pendingCount(partitionKey)
    },
  }
}
