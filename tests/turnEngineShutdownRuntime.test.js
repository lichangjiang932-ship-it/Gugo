import assert from 'node:assert/strict'
import test from 'node:test'
import { createTurnEngineShutdownRuntime } from '../server/services/turnEngineShutdownRuntime.js'
import { createTurnSchedulingRuntime } from '../server/services/turnSchedulingRuntime.js'

function shutdownAbort() {
  return Object.assign(new Error('Turn execution paused for server shutdown'), {
    name: 'AbortError', code: 'TURN_ENGINE_SHUTDOWN',
  })
}

function createShutdown(active, { eventWriters = new Set(), leaseReleaseRetries = new Set() } = {}) {
  let closePromise = null
  return createTurnEngineShutdownRuntime({
    active,
    eventWriters,
    writerRetries: new Set(),
    leaseReleaseRetries,
    startingSessions: new Set(),
    startIdleWaiters: new Set(),
    getClosePromise: () => closePromise,
    setClosePromise: (value) => { closePromise = value },
    markClosing: () => {},
    createShutdownAbortError: shutdownAbort,
  })
}

function activeTurn(onAbort = (reason) => { throw reason }) {
  const controller = new AbortController()
  const promise = new Promise((resolve, reject) => {
    controller.signal.addEventListener('abort', () => {
      Promise.resolve().then(() => onAbort(controller.signal.reason)).then(resolve, reject)
    }, { once: true })
  })
  return { controller, promise }
}

function reportsFailure(expected) {
  return (error) => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.errors.length, 1)
    assert.strictEqual(error.errors[0], expected)
    return true
  }
}

test('shutdown waits for the active turn and accepts its own abort after cleanup', async () => {
  let releaseCleanup
  let enterCleanup
  const cleanup = new Promise((resolve) => { releaseCleanup = resolve })
  const cleanupEntered = new Promise((resolve) => { enterCleanup = resolve })
  const entry = activeTurn(async (reason) => {
    enterCleanup()
    await cleanup
    throw reason
  })
  const shutdown = createShutdown(new Map([['turn', entry]]))
  const closing = shutdown()
  let settled = false
  const markSettled = () => { settled = true }
  void closing.then(markSettled, markSettled)
  try {
    await cleanupEntered
    assert.equal(settled, false)
    assert.strictEqual(shutdown(), closing)
  } finally {
    releaseCleanup()
  }
  await closing
})

test('shutdown reports an already-aborted turn even if the error has the shutdown code', async () => {
  const entry = activeTurn()
  const previous = shutdownAbort()
  entry.controller.abort(previous)
  const shutdown = createShutdown(new Map([['turn', entry]]))
  await assert.rejects(shutdown(), reportsFailure(previous))
  assert.strictEqual(entry.controller.signal.reason, previous)
})

test('shutdown reports a different error object with the same name, code and message', async () => {
  const different = shutdownAbort()
  const entry = activeTurn(() => { throw different })
  const shutdown = createShutdown(new Map([['turn', entry]]))
  await assert.rejects(shutdown(), reportsFailure(different))
  assert.notStrictEqual(entry.controller.signal.reason, different)
})

test('shutdown does not ignore an abort from a different active turn', async () => {
  const first = activeTurn()
  const second = activeTurn(() => { throw first.controller.signal.reason })
  const shutdown = createShutdown(new Map([['first', first], ['second', second]]))
  const closing = shutdown()
  await assert.rejects(closing, reportsFailure(first.controller.signal.reason))
  assert.notStrictEqual(first.controller.signal.reason, second.controller.signal.reason)
})

for (const resource of ['writer', 'lease']) {
  test(`shutdown does not treat ${resource} cleanup failure as an execution abort`, async () => {
    const active = new Map()
    const controller = new AbortController()
    const writer = { close: async () => {} }
    const eventWriters = new Set([writer])
    const leaseReleaseRetries = new Set()
    // Deliberately reuse the exact abort reason in cleanup. Retaining the
    // retry or writer registration must still keep the failure observable.
    const schedule = createTurnSchedulingRuntime({
      active,
      scheduling: new Set(),
      leaseReleaseRetries,
      isClosing: () => false,
      acquireLease: async () => ({
        controller,
        release: async () => { if (resource === 'lease') throw controller.signal.reason },
      }),
      runWithProjectDirectory: (_scope, run) => run(),
      executeTurn: (_context, signal) => signal.throwIfAborted(),
    })
    const emitter = { writer, close: async () => {
      if (resource === 'writer') throw controller.signal.reason
      eventWriters.delete(writer)
    } }
    assert.equal(await schedule({ userId: 'u', sessionId: 's', turnId: 't', emitter }), true)
    const shutdown = createShutdown(active, { eventWriters, leaseReleaseRetries })
    const closing = shutdown()
    await assert.rejects(closing, reportsFailure(controller.signal.reason))
    assert.equal(active.size, 0)
    assert.equal(leaseReleaseRetries.size, resource === 'lease' ? 1 : 0)
  })
}
