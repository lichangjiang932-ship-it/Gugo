import { decodeJsonObject, sanitizeSideEffectFailure } from './sideEffectExecutionSerialization.js'

export const SIDE_EFFECT_OUTCOME_UNKNOWN = 'SIDE_EFFECT_OUTCOME_UNKNOWN'
export const SIDE_EFFECT_LEDGER_CONFLICT = 'SIDE_EFFECT_LEDGER_CONFLICT'
export const SIDE_EFFECT_LEDGER_OUTCOME_INVALID = 'SIDE_EFFECT_LEDGER_OUTCOME_INVALID'

export function sideEffectRecoveryBlock(code, message, record = null, { failure = null } = {}) {
  const sourceFailure = failure || decodeJsonObject(record?.outcomeJson)?.failure
  const safeFailure = code === SIDE_EFFECT_OUTCOME_UNKNOWN && sourceFailure
    ? sanitizeSideEffectFailure(sourceFailure)
    : null
  return Object.assign(new Error(safeFailure
    ? message + ' Cause: ' + safeFailure.code + ': ' + safeFailure.message
    : message), {
    name: 'SideEffectRecoveryError',
    code,
    retryable: false,
    unsafeToReplay: true,
    requiresUserVerification: true,
    sideEffectExecution: record,
    ...(safeFailure ? { cause: safeFailure } : {}),
  })
}
