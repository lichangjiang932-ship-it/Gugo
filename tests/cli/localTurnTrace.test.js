import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { CliUsageError } from '../../bin/cli/errors.js'
import { cmdTrace, parseTraceArgs } from '../../bin/cli/traceCommand.js'
import { summarizeTurnTrace, readLocalTurnTrace } from '../../server/services/localTurnTraceService.js'
import { closeDb, getDb } from '../../server/db.js'
import { issueEmailCode, verifyEmailCode } from '../../server/adapters/authAccount.js'
import { upsertSessionForAtomicCommit } from '../../server/services/sessionStore.js'
import { appendTurnEvent } from '../../server/services/turnEventStore.js'
import { createTurnEvent } from '../../shared/turnEvents.js'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-trace-'))
process.env.APP_DATA_DIR = dataDir
process.env.APP_DB_PATH = path.join(dataDir, 'app.db')

after(() => {
  try { closeDb() } catch { /* already closed */ }
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

const issued = issueEmailCode({ email: 'trace@example.com' })
const userId = verifyEmailCode({ email: issued.email, code: issued.devCode }).user.id

test('trace argument parsing requires a turn id and guards options', () => {
  assert.deepEqual(parseTraceArgs(['turn-1']), { turnId: 'turn-1', sessionId: '', limit: 2_000, export: 'text', json: false })
  assert.deepEqual(parseTraceArgs(['turn-1', '--session-id', 's1', '--limit', '50', '--export', 'otel']), {
    turnId: 'turn-1', sessionId: 's1', limit: '50', export: 'otel', json: false,
  })
  assert.equal(parseTraceArgs(['turn-1', '--json']).export, 'json')
  for (const argv of [[], ['--json'], ['turn-1', '--bogus'], ['turn-1', '--session-id'], ['a', 'b'], ['turn-1', '--json=1'], ['turn-1', '--json', '--json'], ['turn-1', '--export', 'yaml']]) {
    assert.throws(() => parseTraceArgs(argv), CliUsageError, JSON.stringify(argv))
  }
})

test('summarizeTurnTrace aggregates model, tool, approval and usage facts', () => {
  const aggregates = summarizeTurnTrace([
    { type: 'model.phase', payload: { phase: 'completed', usage: { promptTokens: 100, completionTokens: 20, cacheHitTokens: 80 } } },
    { type: 'model.phase', payload: { phase: 'completed', usage: { promptTokens: 10 } } },
    { type: 'tool.started', payload: { name: 'read_file' } },
    { type: 'tool.completed', payload: { name: 'read_file', error: null } },
    { type: 'tool.completed', payload: { name: 'bash_exec', error: { code: 'X' } } },
    { type: 'approval.required', payload: { toolName: 'bash_exec' } },
    { type: 'approval.resolved', payload: { proceed: false } },
    { type: 'turn.checkpoint', payload: {} },
  ])
  assert.equal(aggregates.modelPhases, 2)
  assert.equal(aggregates.toolCalls, 1)
  assert.equal(aggregates.toolFailures, 1)
  assert.equal(aggregates.approvalsRequired, 1)
  assert.equal(aggregates.approvalsDenied, 1)
  assert.equal(aggregates.checkpoints, 1)
  assert.deepEqual(aggregates.usage, {
    promptTokens: 110, completionTokens: 20, cacheHitTokens: 80, cacheMissTokens: 0,
  })
  assert.deepEqual(aggregates.tools, [
    { name: 'bash_exec', calls: 1, failures: 1 },
    { name: 'read_file', calls: 1, failures: 0 },
  ])
})

function completedCachePhase(iteration, usage, attribution = {}) {
  return { type: 'model.phase', payload: { phase: 'completed', iteration, usage, ...attribution } }
}

function cacheWarmup({ firstCacheHitIteration, coldStartMissTokens }) {
  return { firstCacheHitIteration, coldStartMissTokens }
}

test('cache warmup uses the first observed hit and excludes misses in the hit request or later', () => {
  const hit = completedCachePhase(0, { promptTokens: 100, cacheHitTokens: 60 })
  assert.deepEqual(cacheWarmup(summarizeTurnTrace([hit])), {
    firstCacheHitIteration: 0, coldStartMissTokens: 0,
  })
  const events = [
    { type: 'model.phase', payload: { phase: 'started', iteration: 0 } },
    completedCachePhase(0, { promptTokens: 40, cacheHitTokens: 0, cacheCreationTokens: 30, uncachedInputTokens: 10 }),
    completedCachePhase(1, { promptTokens: 60, cacheMissTokens: 60 }),
    completedCachePhase(2, { promptTokens: 100, cacheHitTokens: 80, cacheMissTokens: 20 }),
    completedCachePhase(3, { promptTokens: 100 }),
    completedCachePhase(4, { promptTokens: 200, cacheHitTokens: 200 }),
  ]
  assert.deepEqual(cacheWarmup(summarizeTurnTrace(events)), {
    firstCacheHitIteration: 2, coldStartMissTokens: 100,
  })
})

test('cache warmup distinguishes reported misses from unavailable or invalid observations', () => {
  const miss = completedCachePhase(0, { promptTokens: 40, cacheHitTokens: 0 })
  assert.deepEqual(cacheWarmup(summarizeTurnTrace([miss])), {
    firstCacheHitIteration: null, coldStartMissTokens: 40,
  })
  assert.deepEqual(cacheWarmup(summarizeTurnTrace([])), {
    firstCacheHitIteration: null, coldStartMissTokens: null,
  })
  const hit = completedCachePhase(2, { promptTokens: 100, cacheMissTokens: 10 })
  for (const usage of [undefined, { promptTokens: 20 }, { promptTokens: 20, cacheHitTokens: 21 }]) {
    const unmeasured = completedCachePhase(1, usage)
    assert.deepEqual(cacheWarmup(summarizeTurnTrace([miss, unmeasured])), {
      firstCacheHitIteration: null, coldStartMissTokens: null,
    })
    assert.deepEqual(cacheWarmup(summarizeTurnTrace([miss, unmeasured, hit])), {
      firstCacheHitIteration: 2, coldStartMissTokens: null,
    })
  }
  const unindexedHit = completedCachePhase(undefined, { promptTokens: 50, cacheHitTokens: 25 })
  assert.deepEqual(cacheWarmup(summarizeTurnTrace([miss, unindexedHit, hit])), {
    firstCacheHitIteration: null, coldStartMissTokens: 40,
  })
})

test('cache warmup deduplicates replayed completions without merging distinct attempts in the same iteration', () => {
  const first = completedCachePhase(0, { promptTokens: 20, cacheHitTokens: 0 }, { modelRequestId: 'request-0', physicalAttempt: 1 })
  const legacy = { id: 'legacy-completion', ...completedCachePhase(0, { promptTokens: 15, cacheHitTokens: 0 }) }
  const events = [
    { id: 'original', ...first },
    { id: 'replay-with-new-event-id', ...first },
    completedCachePhase(0, { promptTokens: 30, cacheHitTokens: 0 }, { modelRequestId: 'request-0', physicalAttempt: 2 }),
    legacy,
    structuredClone(legacy),
    completedCachePhase(1, { promptTokens: 100, cacheHitTokens: 45 }),
  ]
  assert.deepEqual(cacheWarmup(summarizeTurnTrace(events)), {
    firstCacheHitIteration: 1, coldStartMissTokens: 65,
  })
})

test('readLocalTurnTrace reconstructs a persisted turn and reports missing turns', async () => {
  getDb().transaction(() => upsertSessionForAtomicCommit({ id: 'trace-session', userId, title: 'Trace' }))()
  const base = { sessionId: 'trace-session', turnId: 'trace-turn', userId, createdAt: 1 }
  const events = [
    { id: 'e0', sequence: 0, type: 'turn.started', payload: { approvalMode: 'plan' } },
    { id: 'e1', sequence: 1, ...completedCachePhase(0, { promptTokens: 5, cacheHitTokens: 0 }) },
    { id: 'e2', sequence: 2, type: 'tool.started', payload: { name: 'read_file', toolCallId: 'c1' } },
    { id: 'e3', sequence: 3, type: 'tool.completed', payload: { name: 'read_file', toolCallId: 'c1', error: null } },
    { id: 'e4', sequence: 4, ...completedCachePhase(1, { promptTokens: 15, cacheHitTokens: 10 }) },
    { id: 'e5', sequence: 5, type: 'turn.completed', payload: { text: 'done' } },
  ]
  for (const event of events) {
    appendTurnEvent({ userId, event: createTurnEvent({ ...base, ...event }) })
  }
  // Runtime initialization owns identity creation; read-only trace must not.
  getDb().prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('local_auth_owner_user_id', userId)
  closeDb()

  const trace = await readLocalTurnTrace({ turnId: 'trace-turn' })
  assert.equal(trace.ok, true)
  assert.equal(trace.sessionId, 'trace-session')
  assert.equal(trace.events.length, 6)
  assert.equal(trace.events[0].type, 'turn.started')
  assert.equal(trace.aggregates.modelPhases, 2)
  assert.equal(trace.aggregates.toolCalls, 1)
  assert.equal(trace.aggregates.usage.promptTokens, 20)
  const expectedWarmup = { firstCacheHitIteration: 1, coldStartMissTokens: 5 }
  assert.deepEqual(cacheWarmup(trace.aggregates), expectedWarmup)

  const beforeHit = await readLocalTurnTrace({ turnId: 'trace-turn', limit: 4 })
  assert.equal(beforeHit.coverage, 'partial')
  assert.deepEqual(cacheWarmup(beforeHit.aggregates), {
    firstCacheHitIteration: null, coldStartMissTokens: null,
  })
  const throughHit = await readLocalTurnTrace({ turnId: 'trace-turn', limit: 5 })
  assert.equal(throughHit.coverage, 'partial')
  assert.deepEqual(cacheWarmup(throughHit.aggregates), expectedWarmup)

  const output = []
  assert.equal(await cmdTrace(['trace-turn', '--json'], { stdout: { write: (chunk) => output.push(chunk) } }), 0)
  assert.deepEqual(cacheWarmup(JSON.parse(output.join('')).aggregates), expectedWarmup)

  // Deterministic OTel-shaped spans with a root Turn span and tool child.
  assert.match(trace.traceId, /^[a-f0-9]{32}$/u)
  const root = trace.spans.find((span) => !span.parentSpanId)
  assert.equal(root.name, 'turn')
  assert.match(root.spanId, /^[a-f0-9]{16}$/u)
  assert.equal(root.attributes.turnId, 'trace-turn')
  const toolSpan = trace.spans.find((span) => span.name.startsWith('tool.'))
  assert.equal(toolSpan.parentSpanId, root.spanId)
  assert.equal(toolSpan.status.code, 'OK')
  const modelSpan = trace.spans.find((span) => span.name.startsWith('model.iteration.'))
  assert.equal(modelSpan.attributes.promptTokens, 5)
  assert.equal(modelSpan.status.code, 'OK')

  const missing = await readLocalTurnTrace({ turnId: 'no-such-turn' })
  assert.equal(missing.ok, false)
  assert.equal(missing.blocking.code, 'TURN_NOT_FOUND')

  const empty = await readLocalTurnTrace({ turnId: '' })
  assert.equal(empty.ok, false)
  assert.equal(empty.blocking.code, 'TURN_ID_REQUIRED')
})
