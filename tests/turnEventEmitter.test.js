import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createTurnEventEmitter,
  findEventPersistenceFailure,
} from '../server/services/turnEventEmitter.js'
import {
  createEventWriteBehind,
  EventWriteBehindError,
} from '../server/services/eventWriteBehind.js'

import { normalizeTurnFailure } from '../server/services/turnTerminalProjection.js'
import { formatRunEvent } from '../bin/cli/runOutput.js'

function emitterScope(overrides = {}) {
  let nextId = 0
  return {
    userId: 'user-1',
    sessionId: 'session-1',
    turnId: 'turn-1',
    sequence: 3,
    idFactory: () => `event-${++nextId}`,
    now: () => 1_000,
    ...overrides,
  }
}

test('turn event emitter flushes deferred deltas before durable lifecycle events', async () => {
  const operations = []
  const durable = []
  const pending = []
  const writer = {
    enqueue(entry) {
      operations.push(`enqueue:${entry.event.type}`)
      pending.push(entry)
      return entry
    },
    async flush() {
      operations.push('flush')
      durable.push(...pending.splice(0))
    },
    async close() {
      operations.push('close')
      durable.push(...pending.splice(0))
    },
  }
  let opened = null
  let closed = null
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => writer,
    appendEvent: async (entry) => {
      operations.push(`append:${entry.event.type}`)
      durable.push(entry)
      return entry.event
    },
    onWriterOpen: (value) => { opened = value },
    onWriterClose: (value) => { closed = value },
  }))

  const delta = await emit('assistant.delta', { text: 'a' })
  const progress = await emit('turn.progress', { phase: 'working' })
  await emit.close()

  assert.equal(opened, writer)
  assert.equal(closed, writer)
  assert.equal(delta.sequence, 3)
  assert.equal(progress.sequence, 4)
  assert.deepEqual(durable.map((entry) => entry.event.type), [
    'assistant.delta',
    'turn.progress',
  ])
  assert.deepEqual(operations, [
    'enqueue:assistant.delta',
    'flush',
    'append:turn.progress',
    'close',
  ])
  await assert.rejects(
    emit('turn.progress', { phase: 'late' }),
    (error) => error?.code === 'TURN_EVENT_EMITTER_CLOSED',
  )
})

test('a durable approval-required boundary cannot inherit the generic retry action', async () => {
  const stored = []
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => ({ enqueue: entry => entry, flush: async () => {} }),
    appendEvent: async ({ event }) => { stored.push(event); return event },
  }))
  await emit('turn.failed', { code: 'APPROVAL_REQUIRED', nextAction: 'retry_turn',
    error: { code: 'APPROVAL_REQUIRED', retryable: true, nextAction: 'retry_turn' } })
  const { payload } = stored[0]
  assert.deepEqual(payload.missingRequirements, ['tool_approval'])
  assert.equal(payload.incompleteReason, 'approval_required')
  assert.equal(payload.nextAction, 'obtain_tool_approval')
  assert.equal(payload.error.nextAction, 'obtain_tool_approval')
  assert.equal(payload.error.retryable, false)
  assert.equal(Object.hasOwn(payload, 'retryable'), false, 'turn.failed keeps retryability in its strict error envelope')
})

test('the durable reasoning stop and CLI do not recommend retry when manual recovery is explicitly unavailable', async () => {
  for (const [manualRetryable, action] of [[false, 'adjust_task_or_model'], [true, 'retry_turn'], [undefined, 'retry_turn']]) {
    const stored = []
    const emit = createTurnEventEmitter(emitterScope({
      createEventWriteBehind: () => ({ enqueue: entry => entry, flush: async () => {} }),
      appendEvent: async ({ event }) => { stored.push(event); return event },
    }))
    const error = normalizeTurnFailure({ code: 'REASONING_RUNAWAY', incompleteReason: 'reasoning_runaway',
      retryable: false, manualRetryable })
    await emit('turn.failed', { code: error.code, error })
    const event = stored[0]
    const publicEvent = JSON.parse(formatRunEvent(event, { format: 'jsonl' }).stdout)
    assert.equal(publicEvent.payload.nextAction, action)
    assert.equal(publicEvent.payload.error.retryable, false)
    assert.equal(publicEvent.payload.error.manualRetryable, manualRetryable)
    assert.deepEqual(publicEvent.payload.missingRequirements, ['bounded_model_response'])
    assert.equal(publicEvent.payload.error.nextAction, manualRetryable === false ? action : undefined)
  }
})

test('lifecycle emitter checks the persisted start before live extension delivery', async () => {
  for (const kind of ['restricted', 'ordinary', 'unknown']) {
    const published = []
    let lookups = 0
    const scope = emitterScope()
    const emit = createTurnEventEmitter({ ...scope,
      createEventWriteBehind: () => ({ enqueue: entry => entry, flush: async () => {} }),
      appendEvent: async ({ event }) => event,
      readStartEvent: async (identity) => {
        lookups++
        assert.deepEqual(identity, { userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId })
        if (kind === 'unknown') throw new Error('test persistence lookup unavailable')
        return { sessionId: scope.sessionId, turnId: scope.turnId, type: 'turn.started', sequence: 0,
          payload: kind === 'restricted' ? { toolsConfig: { editExistingPaths: ['src/main.js'] } } : {},
        }
      },
      publishCommittedEvent: ({ event }) => { published.push(event.type) },
    })
    const resumed = await emit('turn.resumed', { resolution: { type: 'user_paused_resume', paused_sequence: 2 }, pausedSequence: 2 })
    const cancelled = await emit('turn.cancelled', { code: 'TURN_CANCELLED' })
    await emit.close()
    assert.equal(resumed.type, 'turn.resumed')
    assert.equal(cancelled.type, 'turn.cancelled')
    assert.equal(lookups, 1)
    assert.deepEqual(published, kind === 'ordinary' ? ['turn.resumed', 'turn.cancelled'] : [])
  }
})

test('turn event emitter publishes the authoritative stored event only after append succeeds', async () => {
  const published = []
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => ({ enqueue: (entry) => entry, flush: async () => {} }),
    appendEvent: async ({ event }) => ({ ...event, id: `stored-${event.id}` }),
    publishCommittedEvent: (entry) => { published.push(entry) },
  }))

  const stored = await emit('turn.progress', { phase: 'working' })
  assert.equal(stored.id, 'stored-event-1')
  assert.deepEqual(published.map((entry) => entry.event.id), ['stored-event-1'])

  const failed = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => ({ enqueue: (entry) => entry, flush: async () => {} }),
    appendEvent: async () => { throw new Error('custom adapter append failed') },
    recordEventWriteFailure: async () => {},
    publishCommittedEvent: (entry) => { published.push(entry) },
  }))
  await assert.rejects(
    failed('turn.progress', { phase: 'not-durable' }),
    (error) => error?.code === 'TURN_EVENT_PERSISTENCE_FAILED',
  )
  assert.deepEqual(published.map((entry) => entry.event.id), ['stored-event-1'])
})

test('turn event emitter publishes deferred deltas in order only after a successful durability barrier', async () => {
  const published = []
  const writer = createEventWriteBehind({
    writeBatch: async (batch) => batch.map(({ event }) => ({
      ...event,
      id: `stored-${event.id}`,
    })),
    maxDelayMs: 10_000,
    maxQueueSize: 1,
  })
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => writer,
    appendEvent: async ({ event }) => event,
    publishCommittedEvent: (entry) => {
      published.push([entry.event.type, entry.event.id])
    },
  }))

  await emit('assistant.delta', { text: 'a' })
  await emit('reasoning.delta', { text: 'b' })
  assert.deepEqual(published, [])
  await emit('turn.progress', { phase: 'working' })
  assert.deepEqual(published, [
    ['assistant.delta', 'stored-event-1'],
    ['reasoning.delta', 'stored-event-2'],
    ['turn.progress', 'event-3'],
  ])

  const failedPublished = []
  const failed = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => ({
      enqueue: (entry) => entry,
      flush: async () => { throw new Error('custom adapter flush failed') },
    }),
    appendEvent: async ({ event }) => event,
    recordEventWriteFailure: async () => {},
    publishCommittedEvent: (entry) => { failedPublished.push(entry.event.type) },
  }))
  await failed('assistant.delta', { text: 'not durable' })
  await assert.rejects(
    failed('turn.progress', { phase: 'must-not-publish' }),
    (error) => error?.code === 'TURN_EVENT_PERSISTENCE_FAILED',
  )
  assert.deepEqual(failedPublished, [])
})

test('turn event emitter suppresses deferred live delivery without authoritative batch receipts', async () => {
  const published = []
  const pending = []
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => ({
      enqueue(entry) {
        pending.push(entry)
        return entry
      },
      async flush() {
        pending.splice(0)
        return { ok: true }
      },
    }),
    appendEvent: async ({ event }) => event,
    publishCommittedEvent: (entry) => { published.push(entry.event.id) },
  }))

  await emit('assistant.delta', { text: 'stored, but no per-entry receipt' })
  await emit('turn.progress', { phase: 'working' })
  assert.deepEqual(published, ['event-2'])
})

test('turn event emitter rejects legacy non-throwing durability failures and reuses the missing sequence', async () => {
  const durable = []
  const pending = []
  let failedEvents = 0
  const writer = {
    enqueue(entry) {
      pending.push(entry)
      return entry
    },
    async flush() {
      if (pending.length > 0) {
        failedEvents += pending.splice(0).length
      }
      return { failedEvents, failedBatches: failedEvents > 0 ? 1 : 0, lastError: 'legacy write failed' }
    },
    getStats() {
      return { failedEvents, failedBatches: failedEvents > 0 ? 1 : 0 }
    },
  }
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => writer,
    appendEvent: async (entry) => {
      durable.push(entry.event)
      return entry.event
    },
  }))

  await emit('assistant.delta', { text: 'not durable' })
  const failure = await emit('turn.completed', { text: 'must not complete' }).catch((error) => error)
  assert.equal(failure.code, 'TURN_EVENT_PERSISTENCE_FAILED')
  assert.equal(failure.firstFailedSequence, 3)
  assert.deepEqual(durable, [])

  const failed = await emit('turn.failed', {
    code: failure.code,
  })
  assert.equal(failed.sequence, 3)
  assert.equal(failed.type, 'turn.failed')
  assert.deepEqual(durable.map((event) => event.type), ['turn.failed'])
})

test('turn event emitter reuses the missing sequence from a wrapped durability failure', async () => {
  const durable = []
  const pending = []
  let failNextFlush = true
  const writer = {
    enqueue(entry) {
      pending.push(entry)
      return entry
    },
    async flush() {
      if (!failNextFlush) return { failedEvents: 0, failedBatches: 0 }
      failNextFlush = false
      const failure = new EventWriteBehindError({
        batch: pending.splice(0),
        cause: new Error('wrapped storage failure'),
        attempts: 1,
        failedAt: 1_000,
      })
      throw new Error('adapter boundary failed', { cause: failure })
    },
  }
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => writer,
    appendEvent: async ({ event }) => {
      durable.push(event)
      return event
    },
  }))

  await emit('assistant.delta', { text: 'not durable' })
  const failure = await emit('turn.completed', { text: 'must not complete' }).catch((error) => error)
  assert.equal(findEventPersistenceFailure(failure)?.firstFailedSequence, 3)

  const failed = await emit('turn.failed', { code: failure.code })
  assert.equal(failed.sequence, 3)
  assert.deepEqual(durable.map((event) => event.type), ['turn.failed'])
})

test('turn event emitter normalizes a custom writer rejection and keeps the log contiguous', async () => {
  const durable = []
  const pending = []
  let failNextFlush = true
  const writer = {
    enqueue(entry) {
      pending.push(entry)
      return entry
    },
    async flush() {
      if (!failNextFlush) return { ok: true }
      failNextFlush = false
      pending.splice(0)
      throw new Error('custom writer lost deferred batch')
    },
  }
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: () => writer,
    appendEvent: async ({ event }) => {
      durable.push(event)
      return event
    },
  }))

  await emit('assistant.delta', { text: 'not durable' })
  const failure = await emit('turn.completed', { text: 'must not complete' }).catch((error) => error)
  assert.equal(failure.code, 'TURN_EVENT_PERSISTENCE_FAILED')
  assert.equal(failure.firstFailedSequence, 3)

  const failed = await emit('turn.failed', { code: failure.code })
  assert.equal(failed.sequence, 3)
  assert.deepEqual(durable.map((event) => event.type), ['turn.failed'])
})

test('turn event emitter journals direct failures and distinguishes unknown terminal outcomes', async () => {
  const journal = []
  const createWriter = () => ({
    enqueue: (entry) => entry,
    flush: async () => {},
  })
  const storageError = new Error('storage unavailable')
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: createWriter,
    appendEvent: async () => { throw storageError },
    recordEventWriteFailure: async (entry) => { journal.push(entry) },
  }))

  const nonTerminalFailure = await emit('turn.progress', { phase: 'working' })
    .catch((error) => error)
  assert.equal(nonTerminalFailure.code, 'TURN_EVENT_PERSISTENCE_FAILED')
  assert.equal(findEventPersistenceFailure(nonTerminalFailure), nonTerminalFailure)
  assert.equal(nonTerminalFailure.firstFailedSequence, 3)
  assert.equal(journal.length, 1)
  assert.equal(journal[0].batch[0].event.type, 'turn.progress')

  const terminalFailure = await emit('turn.failed', {
    code: 'TURN_FAILED',
  }).catch((error) => error)
  assert.equal(terminalFailure.code, 'TURN_TERMINAL_PERSISTENCE_FAILED')
  assert.equal(terminalFailure.terminalEventType, 'turn.failed')
  assert.equal(terminalFailure.eventSequence, 3)
  assert.equal(terminalFailure.cause, storageError)
  assert.equal(journal.length, 2)
})

test('turn event emitter rejects a terminal append that cannot produce a verified commit receipt', async () => {
  const createWriter = () => ({ enqueue: (entry) => entry, flush: async () => {} })
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: createWriter,
    appendEvent: async ({ event }) => event,
    verifyEventCommit: async () => ({ committed: false, receipt: null }),
    recordEventWriteFailure: async () => {},
  }))

  const failure = await emit('turn.completed', { text: 'not durable' }).catch((error) => error)
  assert.equal(failure.code, 'TURN_TERMINAL_PERSISTENCE_FAILED')
  assert.equal(failure.terminalEventType, 'turn.completed')
  assert.equal(failure.cause?.code, 'TURN_EVENT_COMMIT_UNVERIFIED')
})

test('turn event emitter treats a lost read-after-write response as an unknown terminal outcome', async () => {
  const createWriter = () => ({ enqueue: (entry) => entry, flush: async () => {} })
  const responseLost = Object.assign(new Error('verification connection reset'), { code: 'ECONNRESET' })
  const emergency = []
  const emit = createTurnEventEmitter(emitterScope({
    createEventWriteBehind: createWriter,
    appendEvent: async ({ event }) => event,
    verifyEventCommit: async () => { throw responseLost },
    recordEventWriteFailure: async () => { throw new Error('primary journal unavailable') },
    recordEmergencyFailure: async (input) => { emergency.push(input) },
    warn: () => {},
  }))

  const failure = await emit('turn.completed', { text: 'possibly durable' }).catch((error) => error)
  assert.equal(failure.code, 'TURN_TERMINAL_PERSISTENCE_FAILED')
  assert.equal(failure.cause, responseLost)
  assert.equal(emergency.length, 1)
  assert.equal(emergency[0].batch[0].event.type, 'turn.completed')
  assert.match(emergency[0].journalError.message, /primary journal unavailable/)
})

test('turn event emitter verifies every resumable durable boundary and preserves unknown outcomes', async () => {
  const boundaries = [
    ['turn.paused', { text: '', clarification: 'Need clarification' }],
    ['turn.interrupted', {
      code: 'MODEL_CALL_INTERRUPTED',
      retryable: true,
    }],
    ['turn.blocked', {
      code: 'SIDE_EFFECT_OUTCOME_UNKNOWN',
      retryable: false,
      manualRetryable: true,
      recoveryStatus: 'dead_letter',
    }],
  ]
  for (const [type, payload] of boundaries) {
    const responseLost = Object.assign(new Error(`lost ${type} acknowledgement`), { code: 'ECONNRESET' })
    const emit = createTurnEventEmitter(emitterScope({
      createEventWriteBehind: () => ({ enqueue: (entry) => entry, flush: async () => {} }),
      appendEvent: async ({ event }) => event,
      verifyEventCommit: async () => { throw responseLost },
      recordEventWriteFailure: async () => {},
    }))

    const failure = await emit(type, payload).catch((error) => error)
    assert.equal(failure.code, 'TURN_TERMINAL_PERSISTENCE_FAILED')
    assert.equal(failure.boundaryEventType, type)
    assert.equal(failure.terminalEventType, type)
    assert.equal(failure.cause, responseLost)
    assert.equal(failure.eventSequence, 3)
  }
})
