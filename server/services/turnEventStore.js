import { getDb } from '../db.js'
import { isDeepStrictEqual } from 'node:util'
import { canAdvanceTurnEventCursor, createTurnEventTransportEnvelope, parsePersistedTurnEvent, parseTurnEvent } from '../../shared/turnEvents.js'
import {
  isSuccessfulTurnCompletedEvent,
  projectTurnEventForClient,
} from '../../shared/turnEventProjection.js'
import { publishAgentEventEnvelope } from '../core/agentEventConsumerRuntime.js'
import { notifyAgentEventDurableConsumers } from './agentEventDurableConsumerRuntime.js'
import { enqueueAgentEventOutboxInDb } from './agentEventOutboxStore.js'
import { saveTurnCheckpoint } from './turnCheckpointStore.js'
import { replayTurnEventWriteFailure as replayStoredTurnEventWriteFailure } from './turnEventWriteFailureStore.js'
import {
  failureAllowsAttempt,
  serializeCheckpointState,
  storedTurnEventIsTerminal,
  turnCompletionInvalid,
} from './turnEventValidation.js'

export {
  acknowledgeTurnEventWriteFailure,
  acknowledgeTurnEventWriteFailuresByEventIds,
  DEFAULT_EVENT_WRITE_FAILURE_MAX_PER_USER,
  DEFAULT_EVENT_WRITE_FAILURE_RETENTION_DAYS,
  listTurnEventWriteFailures,
  pruneTurnEventWriteFailures,
  recordTurnEventWriteFailure,
} from './turnEventWriteFailureStore.js'

const subscribers = new Map()
const DAY_MS = 86_400_000
export const DEFAULT_TURN_EVENT_RETENTION_DAYS = 30
export const DEFAULT_TURN_EVENT_MAX_TERMINAL_TURNS_PER_USER = 1_000
export const DEFAULT_TURN_EVENT_CLEANUP_INTERVAL_MS = 300_000
let lastCleanupAt = 0

export class TurnEventSequenceGapError extends Error {
  constructor({ userId, sessionId, turnId, expectedSequence, actualSequence } = {}) {
    super(`turn event sequence gap: expected ${expectedSequence}, received ${actualSequence}`)
    this.name = 'TurnEventSequenceGapError'
    this.code = 'TURN_EVENT_SEQUENCE_GAP'
    this.status = 409
    this.userId = userId || null
    this.sessionId = sessionId || null
    this.turnId = turnId || null
    this.expectedSequence = expectedSequence
    this.actualSequence = actualSequence
  }
}

export class TurnAlreadyTerminalError extends Error {
  constructor({ userId, sessionId, turnId, terminalType, terminalSequence } = {}) {
    super(`turn is already terminal at sequence ${terminalSequence}`)
    this.name = 'TurnAlreadyTerminalError'
    this.code = 'TURN_ALREADY_TERMINAL'
    this.status = 409
    this.userId = userId || null
    this.sessionId = sessionId || null
    this.turnId = turnId || null
    this.terminalType = terminalType || null
    this.terminalSequence = terminalSequence
  }
}

function turnEventSequenceConflict() {
  const error = new Error('turn event sequence conflict')
  error.code = 'TURN_EVENT_SEQUENCE_CONFLICT'
  error.status = 409
  return error
}

function turnCheckpointIdentityConflict() {
  const error = new Error('turn checkpoint identity conflict')
  error.code = 'TURN_CHECKPOINT_IDENTITY_CONFLICT'
  error.status = 409
  return error
}

function turnEventTransactionRequired() {
  const error = new Error('caller-owned turn event transaction is required')
  error.code = 'TURN_EVENT_TRANSACTION_REQUIRED'
  error.status = 500
  error.retryable = false
  return error
}

function turnEventSequenceInvalid() {
  const error = new Error('turn.started must be sequence 0 and all other events must follow it')
  error.code = 'TURN_EVENT_SEQUENCE_INVALID'
  error.status = 409
  error.retryable = false
  return error
}

// Keep pure validation independent from transaction and publication orchestration.
// This store now owns persistence concerns only.
// The helpers remain synchronous so transaction behavior is unchanged.

function boundedNumber(value, fallback, { min, max }) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < min) return fallback
  return Math.min(max, parsed)
}

export function resolveTurnEventRetentionConfig(env = process.env) {
  const retentionDays = boundedNumber(
    env?.TURN_EVENT_RETENTION_DAYS,
    DEFAULT_TURN_EVENT_RETENTION_DAYS,
    { min: 1, max: 3_650 },
  )
  return {
    retentionMs: Math.floor(retentionDays * DAY_MS),
    maxTerminalTurnsPerUser: Math.floor(boundedNumber(
      env?.TURN_EVENT_MAX_TERMINAL_TURNS_PER_USER,
      DEFAULT_TURN_EVENT_MAX_TERMINAL_TURNS_PER_USER,
      { min: 1, max: 100_000 },
    )),
    cleanupIntervalMs: Math.floor(boundedNumber(
      env?.TURN_EVENT_CLEANUP_INTERVAL_MS,
      DEFAULT_TURN_EVENT_CLEANUP_INTERVAL_MS,
      { min: 1_000, max: DAY_MS },
    )),
  }
}

function subscriptionKey(userId, sessionId, turnId) {
  return `${userId}\u0000${sessionId}\u0000${turnId}`
}

function publishTurnEvent(userId, event) {
  const listeners = subscribers.get(subscriptionKey(userId, event.sessionId, event.turnId))
  if (!listeners) return
  for (const listener of [...listeners]) {
    try { listener(event) } catch { /* A disconnected stream must not break persistence. */ }
  }
}

export function mapPersistedTurnEventRow(row) {
  return row ? parsePersistedTurnEvent({ id: row.id, sessionId: row.session_id, turnId: row.turn_id, sequence: row.sequence, type: row.type, payload: JSON.parse(row.payload_json), createdAt: row.created_at }) : null
}

export function assertContiguousTurnEvents(events = [], {
  userId = null,
  sessionId = null,
  turnId = null,
  after = -1,
  compactedThrough = null,
} = {}) {
  let cursor = Math.max(-1, Math.floor(Number(after) || 0))
  const boundary = Number.isInteger(compactedThrough) ? compactedThrough : -1
  const replayEvents = []
  for (const event of events) {
    const replayEvent = !canAdvanceTurnEventCursor(event, cursor)
      && event.sequence > cursor + 1
      && event.sequence <= boundary
      ? { ...event, compactedThrough: boundary }
      : event
    if (!canAdvanceTurnEventCursor(replayEvent, cursor)) {
      throw new TurnEventSequenceGapError({
        userId,
        sessionId,
        turnId,
        expectedSequence: cursor + 1,
        actualSequence: event.sequence,
      })
    }
    replayEvents.push(replayEvent)
    cursor = event.sequence
  }
  return replayEvents
}

export const turnEventForClient = projectTurnEventForClient

// Retention deletes whole turns so every remaining replay stays contiguous.
export function pruneTurnEvents({
  userId = null,
  now = Date.now(),
  retentionMs = null,
  maxTerminalTurnsPerUser = null,
} = {}) {
  const defaults = resolveTurnEventRetentionConfig()
  const safeNow = Number.isFinite(Number(now)) ? Math.floor(Number(now)) : Date.now()
  const safeRetentionMs = Math.max(1, Math.floor(boundedNumber(
    retentionMs,
    defaults.retentionMs,
    { min: 1, max: 3_650 * DAY_MS },
  )))
  const safeMaxTerminalTurns = Math.max(1, Math.floor(boundedNumber(
    maxTerminalTurnsPerUser,
    defaults.maxTerminalTurnsPerUser,
    { min: 1, max: 100_000 },
  )))
  const db = getDb()
  const where = userId ? 'WHERE user_id = ?' : ''
  const summaries = db.prepare(`
    WITH latest AS (
      SELECT user_id, session_id, turn_id, MAX(sequence) AS sequence
      FROM turn_events
      ${where}
      GROUP BY user_id, session_id, turn_id
    )
    SELECT
      event.user_id,
      event.session_id,
      event.turn_id,
      event.type,
      event.payload_json,
      event.created_at AS last_event_at,
      CASE
        WHEN event.type IN ('turn.completed', 'turn.cancelled', 'turn.failed')
          THEN event.created_at
        ELSE NULL
      END AS terminal_at
    FROM latest
    JOIN turn_events AS event
      ON event.user_id = latest.user_id
      AND event.session_id = latest.session_id
      AND event.turn_id = latest.turn_id
      AND event.sequence = latest.sequence
    ORDER BY event.user_id ASC, terminal_at DESC, last_event_at DESC
  `).all(...(userId ? [userId] : []))
  const cutoff = safeNow - safeRetentionMs
  const terminalCounts = new Map()
  const doomed = new Map()
  for (const row of summaries) {
    const key = `${row.user_id}\u0000${row.session_id}\u0000${row.turn_id}`
    if (Number(row.last_event_at) < cutoff) doomed.set(key, row)
    if (storedTurnEventIsTerminal(row)) {
      const count = (terminalCounts.get(row.user_id) || 0) + 1
      terminalCounts.set(row.user_id, count)
      if (count > safeMaxTerminalTurns) doomed.set(key, row)
    }
  }

  if (doomed.size === 0) return { turnsDeleted: 0, eventsDeleted: 0 }
  const remove = db.prepare(`
    DELETE FROM turn_events
    WHERE user_id = ? AND session_id = ? AND turn_id = ?
  `)
  const removeCheckpoint = db.prepare(`
    DELETE FROM turn_checkpoints
    WHERE user_id = ? AND session_id = ? AND turn_id = ?
  `)
  let turnsDeleted = 0
  let eventsDeleted = 0
  db.transaction(() => {
    for (const row of doomed.values()) {
      const result = remove.run(row.user_id, row.session_id, row.turn_id)
      removeCheckpoint.run(row.user_id, row.session_id, row.turn_id)
      if (result.changes > 0) turnsDeleted += 1
      eventsDeleted += result.changes
    }
  })()
  return { turnsDeleted, eventsDeleted }
}

function maybePruneTurnEvents(now = Date.now()) {
  const config = resolveTurnEventRetentionConfig()
  if (now - lastCleanupAt < config.cleanupIntervalMs) return
  lastCleanupAt = now
  try {
    pruneTurnEvents({ now, ...config })
  } catch (error) {
    // Retention is maintenance; a cleanup failure must not discard the event
    // that triggered it or fail the running turn.
    console.warn('[turn-events] retention cleanup failed:', error?.message || error)
  }
}

function normalizeAppendEntry({ userId, event, checkpointState = null } = {}) {
  if (!userId) throw new Error('user id is required')
  const value = parseTurnEvent(event)
  if (value.type === 'turn.completed' && !isSuccessfulTurnCompletedEvent(value)) {
    throw turnCompletionInvalid()
  }
  if ((value.sequence === 0) !== (value.type === 'turn.started')) {
    throw turnEventSequenceInvalid()
  }
  if (value.type === 'turn.checkpoint'
    && (!checkpointState || typeof checkpointState !== 'object' || Array.isArray(checkpointState))) {
    throw new TypeError('turn.checkpoint requires checkpoint state')
  }
  if (checkpointState !== null && value.type !== 'turn.checkpoint') {
    throw new Error('checkpoint state requires a turn.checkpoint event')
  }
  return {
    userId,
    value,
    checkpointState,
    checkpointStateJson: checkpointState === null ? null : serializeCheckpointState(checkpointState),
    payloadJson: JSON.stringify(value.payload),
  }
}

/** Persist events inside a caller-owned SQLite transaction without publishing. */
export function appendTurnEventsInTransaction(entries = [], db, {
  allowFailedRetry = false,
} = {}) {
  if (!Array.isArray(entries)) throw new TypeError('turn event entries must be an array')
  if (!db || typeof db.prepare !== 'function' || db.inTransaction !== true) {
    throw turnEventTransactionRequired()
  }
  if (entries.length === 0) return { stored: [], insertedEvents: [] }
  const normalized = entries.map(normalizeAppendEntry)
  const ownsSession = db.prepare(`
    SELECT token FROM sessions
    WHERE user_id = ? AND token = ? AND (id IS NOT NULL OR title IS NOT NULL)
  `)
  const insertEvent = db.prepare(`INSERT INTO turn_events
    (id, user_id, session_id, turn_id, sequence, type, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING ON CONFLICT(user_id, session_id, turn_id, sequence) DO NOTHING`)
  const readEvent = db.prepare(`SELECT * FROM turn_events
    WHERE user_id = ? AND session_id = ? AND turn_id = ? AND sequence = ?`)
  const readRestrictedStart = db.prepare(`SELECT CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json, '$.toolsConfig.editExistingPaths') = 'array' ELSE 0 END AS restricted
    FROM turn_events WHERE user_id = ? AND session_id = ? AND turn_id = ? AND sequence = 0`)
  const readCheckpoint = db.prepare(`SELECT event_sequence, state_json FROM turn_checkpoints
    WHERE user_id = ? AND session_id = ? AND turn_id = ?`)
  const readPredecessor = db.prepare(`SELECT 1 FROM turn_events
    WHERE user_id = ? AND session_id = ? AND turn_id = ? AND sequence = ?`)
  const readLatest = db.prepare(`SELECT sequence, type, payload_json FROM turn_events
    WHERE user_id = ? AND session_id = ? AND turn_id = ?
    ORDER BY sequence DESC LIMIT 1`)
  const deleteOlderCheckpoints = db.prepare(`DELETE FROM turn_events
    WHERE user_id = ? AND session_id = ? AND turn_id = ?
      AND type = 'turn.checkpoint' AND sequence < ?`)
  const stored = []
  const insertedEvents = []
  const restrictedTurns = new Map()

  for (const entry of normalized) {
      const { userId, value, checkpointState, checkpointStateJson, payloadJson } = entry
      if (!ownsSession.get(userId, value.sessionId)) throw new Error('session not found')
      const existing = readEvent.get(userId, value.sessionId, value.turnId, value.sequence)
      if (existing) {
      if (existing.id !== value.id
        || existing.type !== value.type
        || existing.payload_json !== payloadJson
        || existing.created_at !== value.createdAt) {
        throw turnEventSequenceConflict()
      }
      if (checkpointState !== null) {
        const checkpoint = readCheckpoint.get(userId, value.sessionId, value.turnId)
        let matches = checkpoint?.event_sequence === value.sequence
          && checkpoint?.state_json === checkpointStateJson
        if (!matches && checkpoint?.event_sequence === value.sequence && checkpoint?.state_json) {
          try {
            matches = isDeepStrictEqual(JSON.parse(checkpoint.state_json), JSON.parse(checkpointStateJson))
          } catch { /* conflict below */ }
        }
        if (!matches) {
          throw turnCheckpointIdentityConflict()
        }
      }
      stored.push(mapPersistedTurnEventRow(existing))
        continue
      }
      const latest = readLatest.get(userId, value.sessionId, value.turnId)
      const latestIsTerminal = storedTurnEventIsTerminal(latest)
      const allowedFailedRetry = allowFailedRetry === true
        && latest?.type === 'turn.failed'
        && failureAllowsAttempt(latest.payload_json, value.payload)
        && value.type === 'turn.attempt'
        && value.payload?.reason === 'failed_retry'
        && value.sequence === latest.sequence + 1
      if (latestIsTerminal && !allowedFailedRetry) {
        throw new TurnAlreadyTerminalError({
          userId,
          sessionId: value.sessionId,
          turnId: value.turnId,
          terminalType: latest.type,
          terminalSequence: latest.sequence,
        })
      }
      if (value.sequence > 0 && !readPredecessor.get(
        userId,
        value.sessionId,
        value.turnId,
        value.sequence - 1,
      )) {
        throw new TurnEventSequenceGapError({
          userId,
          sessionId: value.sessionId,
          turnId: value.turnId,
          expectedSequence: value.sequence - 1,
          actualSequence: value.sequence,
        })
      }
      const inserted = insertEvent.run(
        value.id,
        userId,
        value.sessionId,
        value.turnId,
        value.sequence,
        value.type,
        payloadJson,
        value.createdAt,
      )
      const row = readEvent.get(userId, value.sessionId, value.turnId, value.sequence)
      if (!row
        || row.id !== value.id
        || row.type !== value.type
        || row.payload_json !== payloadJson
        || row.created_at !== value.createdAt) {
        throw turnEventSequenceConflict()
      }
      const mapped = mapPersistedTurnEventRow(row)
      stored.push(mapped)
      if (inserted.changes === 0) continue
      if (checkpointState !== null) {
        const checkpoint = saveTurnCheckpoint({
          userId,
          sessionId: value.sessionId,
          turnId: value.turnId,
          eventSequence: value.sequence,
          state: checkpointState,
          stateJson: checkpointStateJson,
          now: value.createdAt,
        }, db)
        if (!checkpoint?.state) {
          const error = new Error('Failed to persist turn checkpoint')
          error.code = 'TURN_CHECKPOINT_PERSISTENCE_FAILED'
          error.status = 503
          error.retryable = true
          throw error
        }
      }
      if (value.type === 'turn.checkpoint') {
        deleteOlderCheckpoints.run(userId, value.sessionId, value.turnId, value.sequence)
      }
      const key = JSON.stringify([userId, value.sessionId, value.turnId])
      if (!restrictedTurns.has(key)) {
        const restricted = value.sequence === 0 ? Array.isArray(value.payload?.toolsConfig?.editExistingPaths)
          : readRestrictedStart.get(userId, value.sessionId, value.turnId)?.restricted === 1
        restrictedTurns.set(key, restricted)
      }
      const suppressAgentEvent = restrictedTurns.get(key)
      // Extension observers can execute host code. Keep the durable turn log
      // and normal client stream, but never queue this turn for extensions.
      if (!suppressAgentEvent) enqueueAgentEventOutboxInDb(db, { userId, event: mapped })
      insertedEvents.push({ userId, event: mapped, ...(suppressAgentEvent ? { suppressAgentEvent } : {}) })
    }

    return { stored, insertedEvents }
  }

/** Publish only events whose owning transaction has committed. */
export function publishCommittedTurnEvents(insertedEvents = []) {
  for (const entry of insertedEvents) {
    const clientEvent = turnEventForClient(entry.event)
    publishTurnEvent(entry.userId, clientEvent)
    if (entry.suppressAgentEvent) continue
    try {
      // Agent Event consumers observe the exact versioned event sent to modern
      // transports. Delivery is isolated and never changes persistence success.
      const delivery = publishAgentEventEnvelope(
        createTurnEventTransportEnvelope(clientEvent),
        { userId: entry.userId },
      )
      notifyAgentEventDurableConsumers(clientEvent.type)
      if (delivery && typeof delivery.catch === 'function') delivery.catch(() => {})
    } catch {
      // A consumer host failure is observability debt, never a reason to make a
      // durable Turn appear uncommitted or to publish a contradictory terminal.
    }
  }
  if (insertedEvents.length > 0) {
    // Event timestamps and retention share the same clock. A single cleanup
    // after the committed batch avoids turning maintenance into write pressure.
    maybePruneTurnEvents(Math.max(...insertedEvents.map(({ event }) => event.createdAt)))
  }
}

/** Persist a write-behind batch in one SQLite transaction. */
export function appendTurnEvents(entries = []) {
  if (!Array.isArray(entries)) throw new TypeError('turn event entries must be an array')
  if (entries.length === 0) return []
  const db = getDb()
  let committed
  db.transaction(() => {
    committed = appendTurnEventsInTransaction(entries, db)
  })()
  publishCommittedTurnEvents(committed.insertedEvents)
  return committed.stored
}

export function appendTurnEvent(entry) {
  return appendTurnEvents([entry])[0]
}

/** Read-after-write verification used for terminal Turn durability fences. */
export function verifyTurnEventCommit({ userId, event } = {}) {
  if (!userId) throw new TypeError('user id is required')
  const expected = parseTurnEvent(event)
  const row = getDb().prepare(`SELECT * FROM turn_events
    WHERE user_id = ? AND session_id = ? AND turn_id = ? AND sequence = ?`)
    .get(userId, expected.sessionId, expected.turnId, expected.sequence)
  const committed = Boolean(row
    && row.id === expected.id
    && row.type === expected.type
    && row.payload_json === JSON.stringify(expected.payload)
    && row.created_at === expected.createdAt)
  return Object.freeze({
    committed,
    receipt: committed ? Object.freeze({
      eventId: row.id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      sequence: row.sequence,
      type: row.type,
      committedAt: row.created_at,
    }) : null,
  })
}

export function replayTurnEventWriteFailure({ userId, id } = {}) {
  return replayStoredTurnEventWriteFailure({ userId, id }, appendTurnEvent)
}

// Turn ids are not global, so ambiguous user-owned scopes remain explicit.
export function resolveTurnSession({ userId, turnId } = {}) {
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : ''
  const normalizedTurnId = typeof turnId === 'string' ? turnId.trim() : ''
  if (!normalizedUserId) throw new TypeError('user id is required')
  if (!normalizedTurnId) throw new TypeError('turn id is required')

  const rows = getDb().prepare(`
    SELECT session_id, MAX(created_at) AS updated_at
    FROM turn_events
    WHERE user_id = ? AND turn_id = ?
    GROUP BY session_id
    ORDER BY updated_at DESC, session_id ASC
    LIMIT 2
  `).all(normalizedUserId, normalizedTurnId)
  if (rows.length === 0) return Object.freeze({ status: 'not_found' })
  if (rows.length > 1) return Object.freeze({ status: 'ambiguous' })

  const sessionId = typeof rows[0]?.session_id === 'string'
    ? rows[0].session_id.trim()
    : ''
  if (!sessionId) throw new TypeError('resolved turn session id must be a non-empty string')
  return Object.freeze({ status: 'found', sessionId })
}

export function listTurnEvents({ userId, sessionId, turnId, after = -1, limit = 500 }) {
  if (!userId || !sessionId || !turnId) return []
  const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 500))
  const parsedAfter = after === null || after === undefined || after === '' ? -1 : Number(after)
  const safeAfter = Number.isFinite(parsedAfter) ? Math.max(-1, Math.floor(parsedAfter)) : -1
  const db = getDb()
  const events = db.prepare(`SELECT * FROM turn_events
    WHERE user_id = ? AND session_id = ? AND turn_id = ? AND sequence > ?
    ORDER BY sequence ASC LIMIT ?`).all(userId, sessionId, turnId, safeAfter, safeLimit).map(mapPersistedTurnEventRow)
  const checkpoint = db.prepare(`SELECT event_sequence FROM turn_checkpoints
    WHERE user_id = ? AND session_id = ? AND turn_id = ?`).get(userId, sessionId, turnId)
  return assertContiguousTurnEvents(events, {
    userId,
    sessionId,
    turnId,
    after: safeAfter,
    compactedThrough: checkpoint?.event_sequence,
  })
}

export function getLastTurnEvent({ userId, sessionId, turnId, type = null }) {
  if (!userId || !sessionId || !turnId) return null
  const row = type
    ? getDb().prepare(`SELECT * FROM turn_events
        WHERE user_id = ? AND session_id = ? AND turn_id = ? AND type = ?
        ORDER BY sequence DESC LIMIT 1`).get(userId, sessionId, turnId, type)
    : getDb().prepare(`SELECT * FROM turn_events
        WHERE user_id = ? AND session_id = ? AND turn_id = ?
        ORDER BY sequence DESC LIMIT 1`).get(userId, sessionId, turnId)
  return mapPersistedTurnEventRow(row)
}

export function subscribeTurnEvents({ userId, sessionId, turnId }, listener) {
  if (!userId || !sessionId || !turnId || typeof listener !== 'function') return () => {}
  const key = subscriptionKey(userId, sessionId, turnId)
  const listeners = subscribers.get(key) || new Set()
  listeners.add(listener)
  subscribers.set(key, listeners)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) subscribers.delete(key)
  }
}
