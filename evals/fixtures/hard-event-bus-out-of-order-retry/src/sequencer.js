export function createPartitionSequencer() {
  const nextExpected = new Map()
  const buffers = new Map()

  return {
    enqueue(event) {
      const key = String(event.partitionKey || 'default')
      if (!nextExpected.has(key)) nextExpected.set(key, 1)
      if (!buffers.has(key)) buffers.set(key, new Map())
      const expected = nextExpected.get(key)
      // BUG: dispatches out-of-order events immediately instead of buffering until contiguous
      if (event.seq >= expected) {
        nextExpected.set(key, event.seq + 1)
        return [event]
      }
      return []
    },
    pendingCount(partitionKey) {
      return buffers.get(String(partitionKey || 'default'))?.size || 0
    },
  }
}
