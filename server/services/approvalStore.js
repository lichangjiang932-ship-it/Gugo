/**
 * 审批 store —— pending_approvals 表的 CRUD。
 *
 * 红线(AGENTS.md 4.1.2):所有函数签名带 userId,prepared statement 不拼字符串。
 * decideApproval 必须幂等 + 竞态安全:双击 / 多标签页 / 多进程同时决策,只有一个能赢。
 */
import crypto from 'node:crypto'
import { getDb } from '../db.js'
import { resolveApprovalTimeoutMs } from '../utils/approvalPolicy.js'

const VALID_ORIGINS = new Set(['job', 'subagent', 'chat'])
const VALID_RISKS = new Set(['low', 'medium', 'high'])
const TERMINAL_STATUSES = new Set(['approved', 'denied', 'edited', 'expired', 'cancelled'])
const MAX_POLICY_PROVENANCE_BYTES = 4_096
/** decision → 落库 status */
const DECISION_STATUS = Object.freeze({ approve: 'approved', deny: 'denied', edit: 'edited' })
const APPROVAL_DEADLINE_REACHED = 'expires_at IS NOT NULL AND expires_at <= @now'

function newId() {
  return crypto.randomUUID?.() || `approval-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

function stringifyArgs(args) {
  try {
    return JSON.stringify(args ?? {})
  } catch {
    return '{}'
  }
}

function stringifyPolicyProvenance(value) {
  if (value == null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('policyProvenance must be an object')
  }
  let serialized
  try {
    serialized = JSON.stringify(value)
  } catch (cause) {
    throw new TypeError('policyProvenance must be JSON serializable', { cause })
  }
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_POLICY_PROVENANCE_BYTES) {
    throw new TypeError('policyProvenance is invalid or too large')
  }
  return serialized
}

function normalizeMetadataSource(source) {
  return source === 'declared' ? 'declared' : 'fallback'
}

function mapApproval(row) {
  if (!row) return null
  const decisionPayload = parseJson(row.decided_args_json)
  const decidedArgs = row.status === 'edited' ? decisionPayload : null
  return {
    id: row.id,
    userId: row.user_id,
    origin: row.origin,
    jobId: row.job_id || null,
    stepId: row.step_id || null,
    sessionId: row.session_id || null,
    toolName: row.tool_name,
    args: parseJson(row.args_json, {}),
    risk: row.risk,
    metadataSource: normalizeMetadataSource(row.metadata_source),
    policyProvenance: parseJson(row.policy_provenance_json),
    reason: row.reason || null,
    status: row.status,
    decidedArgs,
    ...(row.status === 'denied' && decisionPayload?.feedback ? { feedback: decisionPayload.feedback } : {}),
    // 调用方只关心「最终该用哪份参数」,edited 时用改写后的
    effectiveArgs: row.status === 'edited' && decidedArgs ? decidedArgs : parseJson(row.args_json, {}),
    decidedBy: row.decided_by || null,
    decidedAt: row.decided_at || null,
    expiresAt: row.expires_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function createPendingApproval({
  id = newId(),
  userId,
  origin = 'job',
  jobId = null,
  stepId = null,
  sessionId = null,
  toolName,
  args = {},
  risk = 'medium',
  metadataSource = 'fallback',
  policyProvenance = null,
  reason = null,
  expiresAt = null,
} = {}) {
  if (!userId) throw new Error('userId 必填')
  if (!toolName) throw new Error('toolName 必填')
  if (!VALID_ORIGINS.has(origin)) throw new Error(`非法 origin: ${origin}`)
  if (!VALID_RISKS.has(risk)) throw new Error(`非法 risk: ${risk}`)

  const now = Date.now()
  const expiry = Number.isFinite(expiresAt) && expiresAt > 0
    ? Math.floor(expiresAt)
    : now + resolveApprovalTimeoutMs()

  getDb().prepare(`
    INSERT INTO pending_approvals
      (id, user_id, origin, job_id, step_id, session_id, tool_name, args_json,
       risk, metadata_source, policy_provenance_json, reason, status,
       expires_at, created_at, updated_at)
    VALUES
      (@id, @userId, @origin, @jobId, @stepId, @sessionId, @toolName, @argsJson,
       @risk, @metadataSource, @policyProvenanceJson, @reason, 'pending',
       @expiresAt, @now, @now)
  `).run({
    id,
    userId,
    origin,
    jobId,
    stepId,
    sessionId,
    toolName,
    argsJson: stringifyArgs(args),
    risk,
    metadataSource: normalizeMetadataSource(metadataSource),
    policyProvenanceJson: stringifyPolicyProvenance(policyProvenance),
    reason: reason ? String(reason).slice(0, 500) : null,
    expiresAt: expiry,
    now,
  })

  return getPendingApproval({ userId, id })
}

export function getPendingApproval({ userId, id } = {}) {
  if (!userId || !id) return null
  const row = getDb()
    .prepare('SELECT * FROM pending_approvals WHERE id = ? AND user_id = ?')
    .get(id, userId)
  return mapApproval(row)
}

/** 内部用:不带 userId 的读取(gate 轮询自己写的记录时用,不经 HTTP 暴露)。 */
export function getApprovalById(id) {
  if (!id) return null
  return mapApproval(getDb().prepare('SELECT * FROM pending_approvals WHERE id = ?').get(id))
}

// Prefer the approval from the event that actually parked the job. A later
// unrelated approval must not wake it. A legacy latest request is only a
// candidate; recovery still requires matching durable execution evidence.
const PARKED_APPROVAL_JOIN = `
  FROM jobs job
  JOIN pending_approvals approval ON approval.id = COALESCE(
    (SELECT CASE WHEN json_valid(payload_json)
                 THEN NULLIF(json_extract(payload_json, '$.approvalId'), '') END
       FROM job_events WHERE job_id = job.id AND type = 'awaiting_approval'
       ORDER BY created_at DESC, id DESC LIMIT 1),
    (SELECT id FROM pending_approvals WHERE job_id = job.id AND user_id = job.user_id AND origin = 'job'
       ORDER BY created_at DESC, rowid DESC LIMIT 1)
  ) AND approval.job_id = job.id AND approval.user_id = job.user_id AND approval.origin = 'job'
`

export function getParkedJobApproval({ jobId, userId } = {}) {
  if (!jobId || !userId) return null
  return mapApproval(getDb().prepare(`
    SELECT approval.* ${PARKED_APPROVAL_JOIN}
     WHERE job.id = ? AND job.user_id = ? AND job.status = 'awaiting_approval' AND job.cancel_requested = 0
  `).get(jobId, userId))
}

/** Bounded sweep of parked jobs; settlement still rechecks the owner and lease. */
export function listParkedJobApprovalCandidates(now = Date.now()) {
  return getDb().prepare(`
    SELECT job.id, job.user_id AS userId, job.status ${PARKED_APPROVAL_JOIN}
     WHERE job.status = 'awaiting_approval' AND job.cancel_requested = 0
       AND typeof(job.user_id) = 'text' AND LENGTH(TRIM(job.user_id)) > 0
       AND typeof(job.id) = 'text' AND LENGTH(TRIM(job.id)) > 0
       AND approval.status IN ('approved', 'edited', 'denied', 'expired', 'cancelled')
       AND NOT EXISTS (
         SELECT 1 FROM job_execution_leases WHERE job_id = job.id AND expires_at > ?
       )
     ORDER BY job.created_at, job.id LIMIT 100
  `).all(now)
}

export function listPendingApprovals({ userId, status = 'pending', limit = 100 } = {}) {
  if (!userId) return []
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500)
  const db = getDb()
  const rows = status === 'all'
    ? db.prepare(`
        SELECT * FROM pending_approvals WHERE user_id = ?
        ORDER BY created_at DESC LIMIT ?
      `).all(userId, capped)
    : db.prepare(`
        SELECT * FROM pending_approvals WHERE user_id = ? AND status = ?
        ORDER BY created_at DESC LIMIT ?
      `).all(userId, status, capped)
  return rows.map(mapApproval)
}

export function countPendingApprovals({ userId } = {}) {
  if (!userId) return 0
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM pending_approvals WHERE user_id = ? AND status = 'pending'")
    .get(userId)
  return row?.n || 0
}

/**
 * 决策。竞态安全:UPDATE ... WHERE status='pending' 的 changes 判断是否抢到。
 *
 * @returns {{ ok: boolean, approval: object|null, alreadyDecided: boolean }}
 */
export function decideApproval({ userId, id, decision, editedArgs = null, feedback = null, decidedBy = null } = {}) {
  if (!userId || !id) throw new Error('userId 与 id 必填')
  const status = DECISION_STATUS[decision]
  if (!status) throw new Error(`非法 decision: ${decision}`)
  if (status === 'edited' && (!editedArgs || typeof editedArgs !== 'object')) {
    throw new Error('decision=edit 时必须提供 args 对象')
  }

  const db = getDb()
  return db.transaction(() => {
    // Sample the clock after acquiring the write lock, not while waiting for it.
    const now = Date.now()
    const row = db.prepare(`
      UPDATE pending_approvals
         SET status = CASE WHEN ${APPROVAL_DEADLINE_REACHED} THEN 'expired' ELSE @status END,
             decided_args_json = CASE WHEN ${APPROVAL_DEADLINE_REACHED} THEN NULL ELSE @decidedArgs END,
             decided_by = CASE WHEN ${APPROVAL_DEADLINE_REACHED} THEN NULL ELSE @decidedBy END,
             decided_at = @now,
             updated_at = @now
       WHERE id = @id AND user_id = @userId AND status = 'pending'
       RETURNING *
    `).get({
      id, userId, status, now,
      // The decision payload is written atomically with the status. Only an
      // edited decision can ever contribute executable arguments.
      decidedArgs: status === 'edited' ? stringifyArgs(editedArgs)
        : status === 'denied' && feedback ? stringifyArgs({ feedback }) : null,
      decidedBy: decidedBy || userId,
    })
    const approval = row ? mapApproval(row) : getPendingApproval({ userId, id })
    const ok = !!row && approval.status === status
    return { ok, approval, alreadyDecided: !ok && !!approval && TERMINAL_STATUSES.has(approval.status) }
  }).immediate()
}

export function isPendingApprovalDue(approval, now = Date.now()) {
  return approval?.status === 'pending' && Number.isFinite(approval.expiresAt) && approval.expiresAt <= now
}

/** Expire only this approval, even when called by a standalone waiter. */
export function expirePendingApproval({ userId, id, now = Date.now() } = {}) {
  if (!userId || !id) return 0
  return getDb().prepare(`
    UPDATE pending_approvals
       SET status = 'expired', decided_at = @now, updated_at = @now
     WHERE id = @id AND user_id = @userId AND status = 'pending' AND ${APPROVAL_DEADLINE_REACHED}
  `).run({ userId, id, now }).changes || 0
}

/** Process maintenance expires orphaned requests even when nobody is waiting. */
export function expireStaleApprovals({ now = Date.now() } = {}) {
  const db = getDb()
  const due = db.prepare(`
    SELECT 1 FROM pending_approvals WHERE status = 'pending' AND ${APPROVAL_DEADLINE_REACHED} LIMIT 1
  `).get({ now })
  if (!due) return 0
  return db.prepare(`
    UPDATE pending_approvals
       SET status = 'expired', decided_at = @now, updated_at = @now
     WHERE status = 'pending' AND ${APPROVAL_DEADLINE_REACHED}
  `).run({ now }).changes || 0
}

/** job 被取消/失败时,把它名下还挂着的审批一并作废,避免收件箱里留幽灵条目。 */
export function cancelApprovalsForJob({ jobId } = {}) {
  if (!jobId) return 0
  const now = Date.now()
  const result = getDb().prepare(`
    UPDATE pending_approvals
       SET status = 'cancelled', decided_at = @now, updated_at = @now
     WHERE job_id = @jobId AND status = 'pending'
  `).run({ jobId, now })
  return result.changes || 0
}

/** Cancel one still-pending approval owned by a user. */
export function cancelPendingApproval({ userId, id } = {}) {
  if (!userId || !id) return 0
  const now = Date.now()
  const result = getDb().prepare(`
    UPDATE pending_approvals
       SET status = 'cancelled', decided_at = @now, updated_at = @now
     WHERE id = @id AND user_id = @userId AND status = 'pending'
  `).run({ userId, id, now })
  return result.changes || 0
}

export function cancelApprovalsForTurn({ userId, sessionId, turnId } = {}) {
  if (!userId || !sessionId || !turnId) return 0
  const now = Date.now()
  const result = getDb().prepare(`
    UPDATE pending_approvals
       SET status = 'cancelled', decided_at = @now, updated_at = @now
     WHERE user_id = @userId AND origin = 'chat' AND session_id = @sessionId
       AND step_id = @turnId AND status = 'pending'
  `).run({ userId, sessionId, turnId, now })
  return result.changes || 0
}
