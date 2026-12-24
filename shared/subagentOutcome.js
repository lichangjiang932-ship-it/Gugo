// Terminal member receipts, not the enclosing tool status, decide success.
// Only enum values and counts may be reused for context / checkpoint hints.
const TERMINAL = new Set(['completed', 'failed', 'paused', 'cancelled', 'interrupted', 'needs_verification', 'skipped', 'unknown'])
const MAX_RETAINED_STATES = 32

export function memberOutcome(run) {
  if (run?.requiresUserVerification === true) return 'needs_verification'
  const value = typeof run?.status === 'string' ? run.status.trim().toLowerCase() : ''
  if (value === 'needs_verification') return value
  if (['completed', 'success', ''].includes(value)) {
    if (run?.cancelled === true || run?.aborted === true) return 'cancelled'
    if (run?.paused === true) return 'paused'
    if (run?.interrupted === true || run?.deniedByUser === true || run?.incomplete === true
      || run?.budgetExceeded === true || run?.noProgress === true || run?.timedOut === true) return 'interrupted'
    if (run?.ok === false) return 'failed'
    return (value || run?.ok === true) ? 'completed' : 'unknown'
  }
  if (value === 'error') return 'failed'
  return TERMINAL.has(value) ? value : 'unknown'
}

export function summarizeBatch(runs) {
  if (!Array.isArray(runs) || !runs.length) return null
  const states = []
  let completed = 0
  let needsVerification = false
  for (const run of runs) {
    const status = memberOutcome(run)
    if (status === 'completed') completed++
    if (status === 'needs_verification') needsVerification = true
    if (states.length < MAX_RETAINED_STATES) states.push(status)
  }
  return { total: runs.length, completed, states, ...(needsVerification ? { needsVerification } : {}) }
}

const BLOCKED_DELIVERY_REASONS = new Set(['stage_incomplete', 'side_effect_outcome_unknown', 'cancelled'])

// A run status is not artifact approval. No accepted verdict can be restored
// here because this workflow does not yet have a host-verifiable acceptance receipt.
export function restoreDeliveryAcceptance(raw) {
  if (raw?.version !== 1) return null
  const { status, reason } = raw
  if ((status === 'pending_review' && reason === 'verified_receipt_missing')
    || (status === 'blocked' && BLOCKED_DELIVERY_REASONS.has(reason))) {
    return { version: 1, status, reason }
  }
  return null
}

export function deliveryAcceptanceHint(raw) {
  if (raw?.status === 'pending_review') {
    return 'Stages completed; delivery is not independently verified. Check the current output against the requested acceptance criteria before claiming success. Do not replay completed stages.'
  }
  if (raw?.status === 'blocked') {
    return 'Delivery is not accepted. Keep completed work and address only the blocker within existing authorization. Do not replay the cycle.'
  }
  return ''
}

export function withDeliveryAcceptance(batch, raw) {
  const acceptance = restoreDeliveryAcceptance(raw)
  return batch && acceptance ? { ...batch, deliveryAcceptance: acceptance } : batch
}

export function restoreBatchSummary(raw) {
  if (!Array.isArray(raw?.states) || !Number.isSafeInteger(raw.total) || raw.total < 1
    || raw.states.length !== Math.min(raw.total, MAX_RETAINED_STATES)
    || !raw.states.every(state => TERMINAL.has(state))) return null
  const summary = withDeliveryAcceptance(
    summarizeBatch(raw.states.map(status => ({ status }))), raw.deliveryAcceptance,
  )
  if (raw.total === summary.total) return summary
  const omitted = raw.total - summary.total
  if (!Number.isSafeInteger(raw.completed) || raw.completed < summary.completed
    || raw.completed > summary.completed + omitted) return null
  return { ...summary, total: raw.total, completed: raw.completed,
    ...(raw.needsVerification === true ? { needsVerification: true } : {}) }
}
