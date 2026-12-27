import crypto from 'node:crypto'
import { getDb } from '../db.js'

const MAX_ACTIVE = 128
const MAX_ROWS = 10_000
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const DEDUP_MS = 30 * MAX_AGE_MS
const ACTIVE = "('dispatching','parked','waiting','sending')"

export function bridgeBinding({ userId, integrationId, provider }) {
  const row = getDb().prepare(`
    SELECT enabled, config_json, secret_json FROM integrations
    WHERE id = ? AND user_id = ? AND provider = ? AND kind = 'social'
  `).get(integrationId, userId, provider)
  if (!row || row.enabled !== 1) return null
  return crypto.createHash('sha256').update(JSON.stringify([row.config_json, row.secret_json])).digest('hex')
}

function trimReceipts(db, scope, now) {
  // Retain pending receipts; terminal/uncertain tombstones expire after the bounded 30-day dedup window.
  db.prepare(`UPDATE bridge_message_receipts SET state = 'unknown', reason = 'interrupted', updated_at = ?
    WHERE user_id = ? AND integration_id = ? AND provider = ?
      AND state IN ('sending','dispatching') AND updated_at < ?`)
    .run(now, ...scope, now - MAX_AGE_MS)
  db.prepare(`UPDATE bridge_message_receipts SET state = 'unavailable', reason = 'reply_expired', updated_at = ?
    WHERE user_id = ? AND integration_id = ? AND provider = ?
      AND state = 'waiting' AND created_at < ?`)
    .run(now, ...scope, now - MAX_AGE_MS)
  db.prepare(`DELETE FROM bridge_message_receipts
    WHERE user_id = ? AND integration_id = ? AND provider = ?
      AND state NOT IN ${ACTIVE} AND updated_at < ?`)
    .run(...scope, now - DEDUP_MS)
}

export function claimBridgeReceipt({ userId, integrationId, provider, chatId, externalUserId,
  eventId, providerMessageId, isGroup, bindingHash, now = Date.now() }) {
  const db = getDb()
  const scope = [userId, integrationId, provider]
  return db.transaction(() => {
    const event = eventId || `local:${crypto.randomUUID()}`
    const existing = db.prepare(`SELECT * FROM bridge_message_receipts
      WHERE user_id = ? AND integration_id = ? AND provider = ? AND chat_id = ? AND event_id = ?`)
      .get(...scope, chatId, event)
    if (existing) {
      if (existing.external_user_id !== externalUserId || existing.is_group !== Number(!!isGroup)
        || (existing.provider_message_id || null) !== (providerMessageId || null)) {
        throw Object.assign(new Error('Bridge event identity conflict'), { statusCode: 409 })
      }
      return { receipt: existing, duplicate: true }
    }
    trimReceipts(db, scope, now)
    const count = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN state IN ${ACTIVE} THEN 1 ELSE 0 END) AS active
      FROM bridge_message_receipts WHERE user_id = ? AND integration_id = ? AND provider = ?`).get(...scope)
    if (count.total >= MAX_ROWS || count.active >= MAX_ACTIVE) {
      throw Object.assign(new Error('Bridge inbox is full; retry later'), { statusCode: 429, code: 'BRIDGE_INBOX_FULL' })
    }
    const id = crypto.randomUUID()
    db.prepare(`INSERT INTO bridge_message_receipts
      (id,user_id,integration_id,provider,chat_id,external_user_id,event_id,binding_hash,
       provider_message_id,is_group,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'dispatching',?,?)`)
      .run(id, ...scope, chatId, externalUserId, event, bindingHash, providerMessageId || null, isGroup ? 1 : 0, now, now)
    return { receipt: getBridgeReceipt(id), duplicate: false }
  })()
}

export function getBridgeReceipt(id) {
  return getDb().prepare('SELECT * FROM bridge_message_receipts WHERE id = ?').get(id) || null
}

export function getParkingReceipt(userId, parkingId) {
  return getDb().prepare('SELECT * FROM bridge_message_receipts WHERE user_id = ? AND parking_id = ?').get(userId, parkingId) || null
}

export function transitionBridgeReceipt(id, from, state, {
  reason = null, channelId = null, messageId = null, parkingId = null,
} = {}) {
  const result = getDb().prepare(`UPDATE bridge_message_receipts
    SET state = ?, reason = ?, updated_at = ?, channel_id = COALESCE(?,channel_id),
        message_id = COALESCE(?,message_id), parking_id = COALESCE(?,parking_id)
    WHERE id = ? AND state = ?`)
    .run(state, reason, Date.now(), channelId, messageId, parkingId, id, from)
  return result.changes > 0
}

export function listWaitingBridgeReceipts({ userId, integrationId, provider }) {
  return getDb().prepare(`SELECT * FROM bridge_message_receipts
    WHERE user_id = ? AND integration_id = ? AND provider = ? AND state = 'waiting'
    ORDER BY created_at LIMIT ?`).all(userId, integrationId, provider, MAX_ACTIVE)
}

export function readReceiptReply(receipt) {
  const valid = getDb().prepare(`SELECT 1 FROM bridge_sessions s
    JOIN channels c ON c.id = s.channel_id AND c.user_id = s.user_id AND c.archived_at IS NULL
    JOIN channel_messages m ON m.channel_id = c.id AND m.id = ? AND m.sender_kind = 'user' AND m.sender_id = c.user_id
    WHERE s.user_id = ? AND s.integration_id = ? AND s.provider = ?
      AND s.external_chat_id = ? AND s.channel_id = ?`)
    .get(receipt.message_id, receipt.user_id, receipt.integration_id, receipt.provider, receipt.chat_id, receipt.channel_id)
  if (!valid) return { valid: false }
  const reply = getDb().prepare(`SELECT content FROM channel_messages
    WHERE channel_id = ? AND sender_kind = 'agent' AND parent_message_id = ?
    ORDER BY created_at, id LIMIT 1`).get(receipt.channel_id, receipt.message_id)
  return { valid: true, text: String(reply?.content || '').trim() }
}

export function receiptExpired(receipt) {
  return receipt.created_at < Date.now() - MAX_AGE_MS
}

export function publicBridgeReceipt(receipt) {
  if (!receipt) return { ok: false, replied: false, deliveryState: 'unavailable' }
  return {
    ok: true,
    receiptId: receipt.id,
    deliveryState: receipt.state,
    replied: receipt.state === 'sent',
    ...(receipt.channel_id ? { channelId: receipt.channel_id } : {}),
    ...(receipt.message_id ? { messageId: receipt.message_id } : {}),
    ...(receipt.state === 'parked' ? { parked: true, parkingId: receipt.parking_id } : {}),
    ...(receipt.state === 'blocked' ? { blocked: true, parked: false } : {}),
    ...(receipt.reason ? { reason: receipt.reason } : {}),
  }
}

// On a fresh runtime, dispatching/sending are in-doubt after interruption.
// They are parked as unknown, never replayed. Waiting receipts retain their route.
export function recoverInterruptedBridgeReceipts({ userId, integrationId, provider }) {
  getDb().prepare(`UPDATE bridge_message_receipts SET state = 'unknown', reason = 'interrupted', updated_at = ?
    WHERE user_id = ? AND integration_id = ? AND provider = ? AND state IN ('dispatching','sending')`)
    .run(Date.now(), userId, integrationId, provider)
}
