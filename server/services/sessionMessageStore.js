import { getDb } from '../db.js'
import { artifactPreviewIdentity } from './artifactPreviewIdentity.js'
import { enqueueSessionContentEventInDb } from './sessionContentOutboxStore.js'
import {
  fenceSessionTranscriptRecovery,
  suppressedTranscriptRecoveryTurnIds,
} from './sessionTranscriptRecoveryFenceStore.js'
import {
  latestTurnBoundaries,
  loadIncompleteCheckpointMetadata,
  recoverTerminalEvidenceMessages,
  withRecoveredIncompleteFailure,
  withRecoveredVerifiedLocalFiles,
  withTranscriptRecoveryFence,
} from './sessionSnapshotRecovery.js'
import {
  normalizeSessionExpectedRevision,
  normalizeSessionReplacementMessages,
  serializeSessionModelContext,
} from './sessionMutationValidation.js'
import {
  clampOffset,
  contentEventTimestamp,
  getSessionRecord,
  mapMessage,
  messageContentSnapshot,
  MessageOwnershipError,
  parseModelContext,
  SessionRevisionConflictError,
} from './sessionStoreShared.js'

export function upsertMessage({
  id,
  userId,
  sessionId,
  role,
  content = '',
  modelContext = null,
  createdAt = Date.now(),
  updatedAt = createdAt,
}) {
  if (!id) throw new Error('message id is required')
  if (!userId) throw new Error('user id is required')
  if (!sessionId) throw new Error('session id is required')
  if (!role) throw new Error('message role is required')
  const db = getDb()
  const session = db.prepare(`
    SELECT title FROM sessions
    WHERE user_id = ? AND token = ? AND (id IS NOT NULL OR title IS NOT NULL)
  `).get(userId, sessionId)
  if (!session) throw new Error('session not found')
  const serializedContext = serializeSessionModelContext(modelContext)
  db.transaction(() => {
    const write = db.prepare(`
      INSERT INTO messages
        (id, session_id, user_id, role, content, session_title, model_context_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        role = excluded.role,
        content = excluded.content,
        session_title = excluded.session_title,
        model_context_json = excluded.model_context_json,
        updated_at = excluded.updated_at
      WHERE messages.user_id = excluded.user_id AND messages.session_id = excluded.session_id
        AND (messages.role IS NOT excluded.role OR messages.content IS NOT excluded.content
          OR messages.session_title IS NOT excluded.session_title
          OR messages.model_context_json IS NOT excluded.model_context_json
          OR messages.updated_at IS NOT excluded.updated_at)
    `).run(
      id,
      sessionId,
      userId,
      role,
      String(content ?? ''),
      session.title || '',
      serializedContext,
      createdAt,
      updatedAt,
    )
    const persisted = db.prepare(`
      SELECT id, role, content, model_context_json, created_at, updated_at
      FROM messages
      WHERE user_id = ? AND session_id = ? AND id = ?
    `).get(userId, sessionId, id)
    if (!persisted) throw new MessageOwnershipError()
    if (write.changes === 0) return
    db.prepare(`
      UPDATE sessions
      SET updated_at = CASE
        WHEN COALESCE(updated_at, 0) < ? THEN ?
        ELSE updated_at
      END
      WHERE user_id = ? AND token = ? AND (id IS NOT NULL OR title IS NOT NULL)
    `).run(updatedAt, updatedAt, userId, sessionId)
    enqueueSessionContentEventInDb(db, {
      userId,
      sessionId,
      eventType: 'message.upsert',
      payload: {
        message: messageContentSnapshot({
          id: persisted.id,
          role: persisted.role,
          content: persisted.content,
          modelContextJson: persisted.model_context_json,
          createdAt: persisted.created_at,
          updatedAt: persisted.updated_at,
        }),
      },
      createdAt: contentEventTimestamp(updatedAt),
    })
  })()
  return {
    id,
    sessionId,
    userId,
    role,
    content: String(content ?? ''),
    modelContext: parseModelContext(serializedContext),
    createdAt,
    updatedAt,
  }
}

export function listMessages({ userId, sessionId, limit = 500, offset = 0, recent = false } = {}) {
  if (!userId || !sessionId) return []
  const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 500))
  const safeOffset = clampOffset(offset)
  const order = recent ? 'DESC' : 'ASC'
  const rows = getDb().prepare(`
    SELECT id, session_id, user_id, role, content, model_context_json, created_at, updated_at, rowid
    FROM messages
    WHERE user_id = ? AND session_id = ?
    ORDER BY created_at ${order}, rowid ${order}
    LIMIT ? OFFSET ?
  `).all(userId, sessionId, safeLimit, safeOffset)
  if (recent) rows.reverse()
  return rows.map(mapMessage)
}

export function getMessage({ userId, sessionId, messageId } = {}) {
  if (!userId || !messageId) return null
  const row = sessionId
    ? getDb().prepare(`
      SELECT id, session_id, user_id, role, content, model_context_json, created_at, updated_at, rowid
      FROM messages
      WHERE user_id = ? AND session_id = ? AND id = ?
      LIMIT 1
    `).get(userId, sessionId, messageId)
    : getDb().prepare(`
      SELECT id, session_id, user_id, role, content, model_context_json, created_at, updated_at, rowid
      FROM messages
      WHERE user_id = ? AND id = ?
      LIMIT 1
    `).get(userId, messageId)
  return row ? mapMessage(row) : null
}

export function getPreviousUserMessage({ userId, sessionId, messageId } = {}) {
  if (!userId || !sessionId || !messageId) return null
  const row = getDb().prepare(`
    SELECT previous.id, previous.session_id, previous.user_id, previous.role,
      previous.content, previous.model_context_json, previous.created_at,
      previous.updated_at, previous.rowid
    FROM messages AS current
    JOIN messages AS previous
      ON previous.user_id = current.user_id
      AND previous.session_id = current.session_id
    WHERE current.id = ?
      AND current.user_id = ?
      AND current.session_id = ?
      AND current.role = 'user'
      AND previous.role = 'user'
      AND (
        previous.created_at < current.created_at
        OR (previous.created_at = current.created_at AND previous.rowid < current.rowid)
      )
    ORDER BY previous.created_at DESC, previous.rowid DESC
    LIMIT 1
  `).get(messageId, userId, sessionId)
  return row ? mapMessage(row) : null
}

function snapshotArtifactsByTurn(db, { userId, sessionId }, messages) {
  const requested = Object.create(null)
  for (const message of messages) {
    const turnId = String(message.modelContext?.turnId || '')
    if (!turnId || requested[turnId] === null) continue
    const ids = message.modelContext?.artifactIds
    // Legacy messages without an explicit selection need every artifact in their turn.
    if (!Array.isArray(ids)) {
      requested[turnId] = null
    } else if (ids.length) {
      const selected = requested[turnId] ??= []
      for (const id of ids) selected.push(String(id))
    }
  }
  const byTurn = new Map()
  if (!Object.keys(requested).length) return byTurn
  const artifacts = db.prepare(`
    SELECT a.turn_id, a.id, a.type, a.title, a.url, a.filename, a.created_at AS createdAt
    FROM json_each(?) AS selection CROSS JOIN turn_artifacts AS a
    WHERE a.user_id = ? AND a.session_id = ? AND a.turn_id = selection.key
      AND (selection.type = 'null' OR a.id IN (SELECT value FROM json_each(selection.value)))
    ORDER BY a.created_at ASC
  `).iterate(JSON.stringify(requested), userId, sessionId)
  for (const { turn_id: turnId, ...artifact } of artifacts) {
    const entries = byTurn.get(turnId) || []
    entries.push({ ...artifact, ...artifactPreviewIdentity(artifact) })
    byTurn.set(turnId, entries)
  }
  return byTurn
}

export function getSessionSnapshot({ userId, sessionId, limit = 2000, offset = 0, tail = false } = {}) {
  const db = getDb()
  return db.transaction(() => {
    const session = getSessionRecord({ userId, sessionId })
    if (!session) return null
    // Session revisions track transcript mutations, while terminal turn events
    // are append-only and can change independently. Expose both watermarks so
    // a paged client cannot combine pages from different terminal states.
    const turnEventRevision = session.turnEventRevision || 0
    const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 2000))
    const totalMessages = db.prepare(`
      SELECT COUNT(*) AS count
      FROM messages
      WHERE user_id = ? AND session_id = ?
    `).get(userId, sessionId).count
    const safeOffset = tail ? Math.max(0, totalMessages - safeLimit) : clampOffset(offset)
    const suppressedTurnIds = suppressedTranscriptRecoveryTurnIds(db, { userId, sessionId })
    const storedMessages = listMessages({ userId, sessionId, limit: safeLimit, offset: tail ? 0 : safeOffset, recent: tail })
      .map(withRecoveredVerifiedLocalFiles)
      .map((message) => withTranscriptRecoveryFence(message, suppressedTurnIds))
    const pageMessageIds = new Set(storedMessages.map(message => message.id))
    const assistantTurnIds = new Set(storedMessages
      .filter(message => message.role === 'assistant')
      .map(message => String(message.modelContext?.turnId || '').trim())
      .filter(Boolean))
    let missingEvidenceMessages = 0
    const terminalBoundaries = latestTurnBoundaries(db, {
      userId,
      sessionId,
      includeBoundary(row) {
        if (suppressedTurnIds.has(row.turn_id)) return false
        if (!row.has_evidence_message) missingEvidenceMessages++
        if (assistantTurnIds.has(row.turn_id) || pageMessageIds.has(`${row.turn_id}:assistant`)) return true
        if (row.has_evidence_message) return false
        return row.evidence_anchor_id ? pageMessageIds.has(row.evidence_anchor_id) : safeOffset === 0
      },
    })
    const terminalRecovery = recoverTerminalEvidenceMessages(
      storedMessages,
      terminalBoundaries,
      { userId, sessionId },
      {
        synthesizeMissing: true,
        synthesisAnchorIds: pageMessageIds,
        includeUnanchored: safeOffset === 0,
      },
    )
    const incompleteMetadataByTurn = loadIncompleteCheckpointMetadata(db, {
      userId,
      sessionId,
      messages: terminalRecovery.messages,
    })
    const artifactsByTurn = snapshotArtifactsByTurn(db, { userId, sessionId }, terminalRecovery.messages)
    const messages = terminalRecovery.messages
      .map((message) => withRecoveredIncompleteFailure(message, incompleteMetadataByTurn))
      .map((message) => {
        const turnId = String(message?.modelContext?.turnId || '')
        if (!turnId) return message
        const artifacts = artifactsByTurn.get(turnId) || []
        if (!artifacts.length) return message
        const requestedIds = Array.isArray(message.modelContext?.artifactIds)
          ? new Set(message.modelContext.artifactIds.map(String))
          : null
        // An explicit empty list means this terminal message owns no managed
        // artifacts. Only legacy messages that omit artifactIds may fall back
        // to every durable artifact recorded for the turn.
        const matched = requestedIds
          ? artifacts.filter((artifact) => requestedIds.has(String(artifact.id)))
          : artifacts
        return matched.length ? { ...message, artifacts: matched } : message
      })
    const activeLease = db.prepare(`
      SELECT turn_id
      FROM turn_execution_leases
      WHERE user_id = ? AND session_id = ? AND expires_at > ?
      ORDER BY acquired_at DESC
      LIMIT 1
    `).get(userId, sessionId, Date.now())
    let activeTurnId = null
    if (activeLease?.turn_id) {
      const candidateTurnId = String(activeLease.turn_id).trim()
      const latestEvent = candidateTurnId ? db.prepare(`
        SELECT type
        FROM turn_events
        WHERE user_id = ? AND session_id = ? AND turn_id = ?
        ORDER BY sequence DESC
        LIMIT 1
      `).get(userId, sessionId, candidateTurnId) : null
      const latestType = String(latestEvent?.type || '')
      if (candidateTurnId && !['turn.completed', 'turn.cancelled', 'turn.failed', 'turn.paused', 'turn.blocked'].includes(latestType)) {
        activeTurnId = candidateTurnId
      }
    }
    const durableNextOffset = safeOffset + storedMessages.length
    const snapshotTotalMessages = totalMessages + missingEvidenceMessages
    const complete = durableNextOffset >= totalMessages
    return {
      session,
      messages,
      revision: session.revision,
      turnEventRevision,
      ...(activeTurnId ? { activeTurnId } : {}),
      totalMessages: snapshotTotalMessages,
      durableMessageCount: storedMessages.length,
      durableTotalMessages: totalMessages,
      complete,
      // Virtual terminal rows are returned beside their unique durable anchor
      // but never consume an OFFSET position in the messages table.
      nextOffset: complete ? null : durableNextOffset,
    }
  })()
}

export function replaceSessionMessages({
  userId,
  sessionId,
  expectedRevision,
  messages,
  now = Date.now(),
} = {}) {
  if (!userId || !sessionId) return null
  const revision = normalizeSessionExpectedRevision(expectedRevision)
  const db = getDb()
  return db.transaction(() => {
    const session = db.prepare(`
      SELECT token, title, revision
      FROM sessions
      WHERE user_id = ? AND token = ? AND (id IS NOT NULL OR title IS NOT NULL)
    `).get(userId, sessionId)
    if (!session) return null
    if (Number(session.revision) !== revision) {
      throw new SessionRevisionConflictError(session.revision)
    }

    const existingMessages = db.prepare(`
      SELECT id, session_id, user_id, role, content, model_context_json, created_at, updated_at
      FROM messages
      WHERE user_id = ? AND session_id = ?
      ORDER BY created_at ASC, rowid ASC
    `).all(userId, sessionId).map(mapMessage)
    const suppressedTurnIds = suppressedTranscriptRecoveryTurnIds(db, { userId, sessionId })
    const currentBoundaries = latestTurnBoundaries(db, { userId, sessionId })
      .filter((row) => !suppressedTurnIds.has(row.turn_id))
    // Preserve the currently visible evidence before fencing old events. UI
    // edits carry only partial context; a prior failed message write must not
    // make editing the answer discard its recovered receipts or final state.
    const currentEvidence = recoverTerminalEvidenceMessages(
      existingMessages, currentBoundaries, { userId, sessionId }, { synthesizeMissing: true },
    )
    const existingContexts = new Map(currentEvidence.messages.map((message) => [
      message.id, serializeSessionModelContext(message.modelContext),
    ]))
    const normalized = normalizeSessionReplacementMessages(messages, existingContexts, now)
    fenceSessionTranscriptRecovery(db, { userId, sessionId })
    db.prepare('DELETE FROM messages WHERE user_id = ? AND session_id = ?').run(userId, sessionId)
    const insert = db.prepare(`
      INSERT INTO messages
        (id, session_id, user_id, role, content, session_title, model_context_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const message of normalized) {
      insert.run(
        message.id,
        sessionId,
        userId,
        message.role,
        message.content,
        session.title || '',
        message.modelContextJson,
        message.createdAt,
        message.updatedAt,
      )
    }
    enqueueSessionContentEventInDb(db, {
      userId,
      sessionId,
      eventType: 'session.replace',
      payload: {
        messages: normalized.map((message) => messageContentSnapshot({
          id: message.id,
          role: message.role,
          content: message.content,
          modelContextJson: message.modelContextJson,
          createdAt: message.createdAt,
          updatedAt: message.updatedAt,
        })),
      },
      createdAt: contentEventTimestamp(now),
    })
    db.prepare(`
      UPDATE sessions
      SET updated_at = ?, revision = revision + 1
      WHERE user_id = ? AND token = ? AND (id IS NOT NULL OR title IS NOT NULL)
    `).run(now, userId, sessionId)
    const current = db.prepare('SELECT revision FROM sessions WHERE user_id = ? AND token = ?')
      .get(userId, sessionId)
    return {
      revision: Number(current.revision) || 0,
      totalMessages: normalized.length,
    }
  })()
}

export function deleteMessage({ userId, messageId }) {
  if (!userId || !messageId) return false
  const db = getDb()
  return db.transaction(() => {
    const row = db.prepare(`
      SELECT session_id, role, model_context_json FROM messages WHERE user_id = ? AND id = ?
    `)
      .get(userId, messageId)
    if (!row) return false
    if (row.role === 'assistant') {
      const turnIds = [parseModelContext(row.model_context_json)?.turnId]
      if (String(messageId).endsWith(':assistant')) {
        turnIds.push(String(messageId).slice(0, -':assistant'.length))
      }
      fenceSessionTranscriptRecovery(db, { userId, sessionId: row.session_id, turnIds })
    }
    const result = db.prepare('DELETE FROM messages WHERE user_id = ? AND id = ?').run(userId, messageId)
    if (result.changes > 0) {
      enqueueSessionContentEventInDb(db, {
        userId,
        sessionId: row.session_id,
        eventType: 'message.delete',
        payload: { messageId },
        createdAt: contentEventTimestamp(),
      })
    }
    return result.changes > 0
  })()
}
