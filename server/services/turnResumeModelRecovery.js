// Automatic model-interruption recovery accounting extracted from
// turnResumeRuntime.js. Pure event projections: no database, runtime, or
// network access, so exhaustion math can be tested in isolation.
import { createHash } from 'node:crypto'
import { isPlainObject } from '../utils/toolCallPrimitives.js'
import { isSubstantiveToolCall } from '../utils/toolLoopGuard.js'
import { compactionToolOutcome } from './contextMicroCompaction.js'
import { recoveryCandidateVersion } from './turnEnginePolicy.js'

export const DEFAULT_MODEL_INTERRUPTION_MAX_ATTEMPTS = 12

export function resolveModelInterruptionMaxAttempts(env = process.env) {
  const parsed = Math.floor(Number(env?.TURN_MODEL_INTERRUPTION_MAX_ATTEMPTS))
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_MODEL_INTERRUPTION_MAX_ATTEMPTS
}

const RECOVERY_RESULT_METADATA = new Set(['createdAt', 'updatedAt', 'durationMs', 'elapsedMs'])

function recoveryEvidenceValue(value) {
  if (Array.isArray(value)) return value.map(recoveryEvidenceValue)
  if (!isPlainObject(value)) return value
  return Object.fromEntries(Object.keys(value).sort()
    .filter((key) => !RECOVERY_RESULT_METADATA.has(key))
    .map((key) => [key, recoveryEvidenceValue(value[key])]))
}

function completedRecoveryWork(payload) {
  const result = payload?.result
  if (payload?.error || !isPlainObject(result)) return false
  const { executed, exitCode } = compactionToolOutcome(result, payload.name)
  if (!executed || (exitCode !== null && exitCode !== 0)) return false
  // An explicit null exit is an unknown process outcome, even with ok: true.
  if (result.exitCode === null || result.exit_code === null) return false
  if (result.status != null && !['completed', 'complete', 'succeeded', 'success', 'ok']
    .includes(String(result.status).trim().toLowerCase())) return false
  return typeof payload.toolCallId === 'string' && payload.toolCallId.trim().length > 0
    && isSubstantiveToolCall(payload)
}

function observeRecoveryWork(event, seenCalls, seenResults) {
  if (event.type !== 'tool.completed' || !completedRecoveryWork(event.payload)) return false
  const { toolCallId, name, args, result } = event.payload
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(recoveryEvidenceValue({ name, args, result }))).digest('hex')
  const fresh = !seenCalls.has(toolCallId) && !seenResults.has(fingerprint)
  seenCalls.add(toolCallId)
  seenResults.add(fingerprint)
  return fresh
}

export function modelInterruptionRecoveryState(events = [], maxAttempts = DEFAULT_MODEL_INTERRUPTION_MAX_ATTEMPTS) {
  const limit = Math.max(1, Math.floor(Number(maxAttempts)) || DEFAULT_MODEL_INTERRUPTION_MAX_ATTEMPTS)
  const seenCalls = new Set()
  const seenResults = new Set()
  let attempts = 0
  let latest = null
  for (const event of [...events]
    .filter((item) => Number.isInteger(item?.sequence))
    .sort((left, right) => left.sequence - right.sequence)) {
    if (event.type === 'turn.blocked'
      && String(event.payload?.code || '').trim().toUpperCase() === 'TURN_MODEL_RECOVERY_EXHAUSTED') {
      // A durable dead-letter boundary closes the previous automatic retry
      // budget. An explicit retry starts a fresh recovery window instead of
      // immediately inheriting the already exhausted counter.
      attempts = 0
      latest = null
      continue
    }
    if (event.type === 'turn.interrupted') {
      attempts += 1
      latest = event
      continue
    }
    const madeProgress = observeRecoveryWork(event, seenCalls, seenResults)
    if (madeProgress && latest && event.sequence > latest.sequence) {
      attempts = 0
      latest = null
    }
  }
  return {
    attempts,
    limit,
    exhausted: attempts >= limit,
    causeCode: String(latest?.payload?.code || 'MODEL_CALL_INTERRUPTED').trim().toUpperCase(),
  }
}

export function persistedPayloadValues(events, field) {
  const values = []
  const fields = Array.isArray(field) ? field : [field]
  for (const event of events) {
    const payload = event?.payload
    for (const fieldName of fields) {
      if (payload && typeof payload === 'object' && Object.hasOwn(payload, fieldName)) {
        values.push(payload[fieldName])
      }
      if (payload?.error && typeof payload.error === 'object'
        && Object.hasOwn(payload.error, fieldName)) {
        values.push(payload.error[fieldName])
      }
    }
  }
  return values
}

export function recoveryStateMatchesBoundary(recoveryState, boundary) {
  return Boolean(
    recoveryState?.candidateVersion
    && boundary?.sequence != null
    && recoveryState.candidateVersion === recoveryCandidateVersion(boundary),
  )
}

export function isModelRecoveryExhaustedBlock(event) {
  return event?.type === 'turn.blocked'
    && String(event.payload?.code || event.payload?.error?.code || '').trim().toUpperCase()
      === 'TURN_MODEL_RECOVERY_EXHAUSTED'
}
