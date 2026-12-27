import crypto from 'node:crypto'
import { getDb } from '../db.js'

const MAX_ACTIVE = 128
const MAX_PARKED_ACTIVE = 32
const MAX_PARKED_PER_SENDER = 4
const MAX_PARKED_ROWS = 512
const MAX_ROWS = 10_000
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const VERIFIED_DIRECT_BINDING = 'verified-direct:v1'
const DEDUP_MS = 30 * MAX_AGE_MS
const ACTIVE = "('dispatching','parked','waiting','sending')"

export function bridgeBinding({ userId, integrationId, provider }) {
  const row = getDb().prepare(`
    SELECT enabled, config_json, secret_json FROM integrations
    WHERE id = ? AND user_id = ? AND provider = ? AND kind = 'social'
  `).get(integrationId, userId, provider)
  if (!row || row.enabled !== 1) return null
  // Pre-private-verification receipts cannot prove that an absent group flag
  // was an actual DM. Domain separation revokes only their future execution
  // or delivery, while the original event identities still deduplicate.
  return crypto.createHash('sha256').update(JSON.stringify([
    VERIFIED_DIRECT_BINDING, row.config_json, row.secret_json,
  ])).digest('hex')
}

/** Internal mapping key only. Receipts retain the actual provider chat ID. */
export function privateBridgeRouteKey({ chatId, externalUserId, bindingHash }) {
  const digest = crypto.createHash('sha256').update(JSON.stringify([chatId, externalUserId, bindingHash])).digest('hex')
  return `gugo-private-v1:${digest}`
}

function expireParkedRows(db, scope, now) {
  const cutoff = now - MAX_AGE_MS
  db.prepare(`UPDATE bridge_message_receipts SET state = 'unavailable', reason = 'parked_expired', updated_at = ?
    WHERE user_id = ? AND integration_id = ? AND provider = ? AND state = 'parked'
      AND (created_at <= ? OR EXISTS (
        SELECT 1 FROM bridge_parked_messages p WHERE p.id = bridge_message_receipts.parking_id
          AND p.user_id = bridge_message_receipts.user_id AND p.integration_id = bridge_message_receipts.integration_id
          AND p.provider = bridge_message_receipts.provider AND p.created_at <= ?
      ))`).run(now, ...scope, cutoff, cutoff)
  db.prepare(`UPDATE bridge_parked_messages SET status = 'failed', error = 'parked_expired', updated_at = ?
    WHERE user_id = ? AND integration_id = ? AND provider = ? AND status = 'parked'
      AND (created_at <= ? OR EXISTS (
        SELECT 1 FROM bridge_message_receipts r WHERE r.parking_id = bridge_parked_messages.id
          AND r.user_id = bridge_parked_messages.user_id AND r.integration_id = bridge_parked_messages.integration_id
          AND r.provider = bridge_parked_messages.provider AND r.state = 'unavailable' AND r.reason = 'parked_expired'
      ))`).run(now, ...scope, cutoff)
}

export function expireBridgeParking({ userId, integrationId, provider, now = Date.now() }) {
  if (!userId || !integrationId || !provider) return
  const db = getDb()
  db.transaction(() => expireParkedRows(db, [userId, integrationId, provider], now))()
}

export function expireUserBridgeParking(userId, now = Date.now()) {
  if (!userId) return
  const db = getDb()
  db.transaction(() => {
    const scopes = db.prepare(`SELECT DISTINCT integration_id, provider FROM bridge_parked_messages
      WHERE user_id = ? AND status = 'parked' AND created_at <= ?`).all(userId, now - MAX_AGE_MS)
    for (const row of scopes) expireParkedRows(db, [userId, row.integration_id, row.provider], now)
  })()
}

export function retireUnverifiedBridgeRoutes({ userId, integrationId, provider, bindingHash, now = Date.now() }) {
  if (!userId || !integrationId || !provider || !bindingHash) return
  const db = getDb()
  const scope = [userId, integrationId, provider]
  db.transaction(() => {
    expireParkedRows(db, scope, now)
    // Do not rewrite sending/dispatching outcomes; interruption recovery owns
    // those uncertain side effects. Waiting/parked have no send in progress.
    db.prepare(`UPDATE bridge_message_receipts SET state = 'blocked', reason = 'private_scope_or_binding_unverified', updated_at = ?
      WHERE user_id = ? AND integration_id = ? AND provider = ?
        AND state IN ('parked','waiting') AND (is_group <> 0 OR binding_hash <> ?)`)
      .run(now, ...scope, bindingHash)
    db.prepare(`UPDATE bridge_parked_messages
      SET status = 'failed', error = 'private_scope_or_binding_unverified', updated_at = ?
      WHERE user_id = ? AND integration_id = ? AND provider = ? AND status = 'parked'
        AND NOT EXISTS (
          SELECT 1 FROM bridge_message_receipts r WHERE r.parking_id = bridge_parked_messages.id
            AND r.user_id = bridge_parked_messages.user_id AND r.integration_id = bridge_parked_messages.integration_id
            AND r.provider = bridge_parked_messages.provider AND r.is_group = 0
            AND r.state = 'parked' AND r.binding_hash = ?
        )`).run(now, ...scope, bindingHash)
  })()
}

function trimReceipts(db, scope, now) {
  expireParkedRows(db, scope, now)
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

function countBridgeIntake(db, scope, externalUserId) {
  return db.prepare(`SELECT COUNT(*) AS total,
    SUM(CASE WHEN state IN ('dispatching','waiting','sending') THEN 1 ELSE 0 END) AS trusted_active,
    SUM(CASE WHEN state = 'parked' THEN 1 ELSE 0 END) AS parked_active,
    SUM(CASE WHEN parking_id IS NOT NULL THEN 1 ELSE 0 END) AS parked_rows,
    SUM(CASE WHEN state = 'parked' AND external_user_id = ? THEN 1 ELSE 0 END) AS sender_parked
    FROM bridge_message_receipts WHERE user_id = ? AND integration_id = ? AND provider = ?`)
    .get(externalUserId, ...scope)
}

export function hasTrustedBridgeCapacity({ userId, integrationId, provider }) {
  return countBridgeIntake(getDb(), [userId, integrationId, provider], null).trusted_active < MAX_ACTIVE
}

export function claimBridgeReceipt({ userId, integrationId, provider, chatId, externalUserId,
  eventId, providerMessageId, isGroup, bindingHash, intakeClass = 'trusted', now = Date.now() }) {
  const db = getDb()
  const scope = [userId, integrationId, provider]
  return db.transaction(() => {
    if (!['trusted', 'parked', 'blocked'].includes(intakeClass)) throw new Error('invalid bridge intake class')
    // Refresh parked expiry before observing a duplicate so expired inbox rows
    // cannot remain approvable when the platform replays the original event.
    trimReceipts(db, scope, now)
    if (typeof eventId !== 'string' || !eventId) throw new Error('stable bridge event identity required')
    const event = eventId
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
    // Rejected inputs do not get new durable rows: they have no model, vision,
    // or external send side effect. Existing admitted-event tombstones remain
    // authoritative above. Otherwise a blocked sender could fill trusted
    // storage indefinitely by sending arbitrary IDs.
    if (intakeClass === 'blocked') return { refused: 'contact_blocked' }
    const count = countBridgeIntake(db, scope, externalUserId)
    if (intakeClass === 'parked') {
      if (count.total >= MAX_ROWS - MAX_PARKED_ROWS || count.parked_rows >= MAX_PARKED_ROWS
        || count.parked_active >= MAX_PARKED_ACTIVE || count.sender_parked >= MAX_PARKED_PER_SENDER) {
        return { refused: 'parked_quota_exceeded' }
      }
    } else if (count.total >= MAX_ROWS || count.trusted_active >= MAX_ACTIVE) {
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
    JOIN channels c ON c.id = s.channel_id AND c.user_id = s.user_id AND c.archived_at IS NULL AND c.kind = 'dm'
    JOIN channel_messages m ON m.channel_id = c.id AND m.id = ? AND m.sender_kind = 'user' AND m.sender_id = c.user_id
    WHERE s.user_id = ? AND s.integration_id = ? AND s.provider = ?
      AND s.external_chat_id = ? AND s.channel_id = ? AND s.chat_type = 'dm' AND s.external_user_id = ?`)
    .get(receipt.message_id, receipt.user_id, receipt.integration_id, receipt.provider,
      privateBridgeRouteKey({ chatId: receipt.chat_id, externalUserId: receipt.external_user_id, bindingHash: receipt.binding_hash }),
      receipt.channel_id, receipt.external_user_id)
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
