import { getDb } from '../db.js'

export function hasUnresolvedJobStepSideEffects({ userId, jobId, stepId } = {}) {
  if (!userId || !jobId || !stepId) return true
  return Boolean(getDb().prepare(`
    SELECT 1 FROM side_effect_executions
     WHERE owner_id = ? AND job_id = ? AND step_id = ?
       AND status IN ('prepared', 'executing', 'unknown')
     LIMIT 1
  `).get(userId, jobId, stepId))
}

export { resolveSideEffectExecutionLedgerContract } from '../utils/sideEffectLedgerContract.js'
