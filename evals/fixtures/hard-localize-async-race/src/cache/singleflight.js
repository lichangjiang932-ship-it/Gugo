import { createAbortError } from '../errors.js'

export function createSingleflight() {
  const inflight = new Map()

  function run(key, fn, { signal } = {}) {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason))
    }
    if (inflight.has(key)) {
      return inflight.get(key)
    }
    // Defect A: Passes caller's signal straight to fn so cancelling waiter #1 aborts all waiters!
    // Defect B: Never deletes from inflight when fn rejects (only deletes in .then), poisoning retries!
    const promise = Promise.resolve()
      .then(() => fn({ signal }))
      .then((value) => {
        inflight.delete(key)
        return value
      })
    inflight.set(key, promise)
    return promise
  }

  function size() {
    return inflight.size
  }

  return { run, size }
}
