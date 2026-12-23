// @ts-check
import { sanitizeSideEffectFailure, sanitizeSideEffectFailureText } from './sideEffectExecutionSerialization.js'

/** @type {WeakMap<object, Record<string, unknown>>} */
const knownFailedSideEffectOutcomes = new WeakMap()

/**
 * Attach an in-process proof that a built-in executor rejected before mutation or rolled back cleanly.
 * @template T
 * @param {T} error
 * @param {{code?: string, retryable?: boolean, message?: string, hint?: string, causeCode?: string, metadata?: Record<string, unknown>}} [details]
 * @returns {T}
 */
export function markSideEffectOutcomeKnownFailed(error, { code, retryable = false, message, hint, causeCode, metadata } = {}) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return error
  const safeCode = sanitizeSideEffectFailure({ code }).code
  const safeHint = sanitizeSideEffectFailureText(hint)
  const safeCauseCode = causeCode ? sanitizeSideEffectFailure({ code: causeCode }).code : null
  knownFailedSideEffectOutcomes.set(/** @type {object} */ (error), {
    ...(metadata ? structuredClone(metadata) : {}),
    ok: false, code: safeCode,
    error: sanitizeSideEffectFailureText(message, 'The tool failed without leaving an unverified side effect.'),
    retryable: retryable === true,
    ...(safeHint ? { hint: safeHint } : {}),
    ...(safeCauseCode ? { cause: { code: safeCauseCode } } : {}),
  })
  return error
}

/** @param {unknown} error @returns {Record<string, unknown> | null} */
export function knownFailedSideEffectOutcome(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return null
  return knownFailedSideEffectOutcomes.get(error) || null
}
