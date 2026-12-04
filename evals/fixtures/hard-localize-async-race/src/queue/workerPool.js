import { createAbortError } from '../errors.js'

export function createWorkerPool({ concurrency = 4 } = {}) {
  const limit = Math.max(1, Number(concurrency) || 1)
  let active = 0
  const queue = []

  function drain() {
    while (active < limit && queue.length > 0) {
      const item = queue.shift()
      active += 1
      // Defect: if item.fn() throws synchronously before returning a promise,
      // active is never decremented and the pool leaks a slot!
      const p = item.fn()
      Promise.resolve(p).then(
        (value) => {
          active -= 1
          item.resolve(value)
          drain()
        },
        (error) => {
          active -= 1
          item.reject(error)
          drain()
        },
      )
    }
  }

  function schedule(fn, { signal } = {}) {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason))
    }
    return new Promise((resolve, reject) => {
      // Defect: does not listen to signal while queued, so pre-aborted queued tasks still run!
      queue.push({ fn, resolve, reject })
      drain()
    })
  }

  function stats() {
    return { active, queued: queue.length, limit }
  }

  return { schedule, stats }
}
