// @ts-check
/**
 * @typedef {Readonly<{reason: string, requiredEpoch: number, failureEpoch: number, sameFailureCount: number, alternating?: boolean, compareSymptoms?: boolean}>} Check
 * @typedef {Readonly<{nextStepId: string, blockedSteps: readonly string[], waitingSteps?: readonly string[]}>} Goal
 * @typedef {Readonly<{
 *   pending: readonly Check[], indeterminate: boolean, overflow: boolean,
 *   goal: Goal | null, repeated: number
 * }>} RecoveryInput
 */

/** @param {Check} entry */
export function repairAction(entry) {
  if (entry.reason !== 'verification_failed' || entry.requiredEpoch > entry.failureEpoch) return 'rerun_check'
  return entry.sameFailureCount > 1 || entry.alternating || entry.compareSymptoms ? 'change_hypothesis' : 'diagnose_failure'
}

/** One priority order for the model, user-visible progress and host recovery.
 * @param {RecoveryInput} input
 */
export function recoveryDecision({ pending, indeterminate, overflow, goal, repeated }) {
  if (overflow) return { action: 'restore_verification_coverage' }
  const index = pending.findIndex(entry => repairAction(entry) !== 'rerun_check')
  if (index >= 0) return { action: repairAction(pending[index]), index }
  if (indeterminate) return { action: 'restore_check_environment' }
  if (pending.length) return { action: 'rerun_check', index: 0 }
  if ((goal?.blockedSteps.length || goal?.waitingSteps?.length) && !goal.nextStepId) return { action: 'replan_blocked_goal' }
  if (repeated >= 2) return { action: 'change_search_strategy' }
  return null
}
