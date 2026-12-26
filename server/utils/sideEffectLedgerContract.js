// @ts-check
const REQUIRED_LEDGER_METHODS = Object.freeze([
  'prepare',
  'read',
  'prepareRecovery',
  'readRecovery',
  'claimExecution',
  'markExecuting',
  'markUnknown',
  'finish',
  'parseOutcome',
])

/**
 * @param {{
 *   configuredLedger?: Record<string, unknown> | null,
 *   usesDefaultExecutor?: boolean,
 *   getDefaultLedger?: () => Record<string, unknown>,
 * }} [options]
 */
export function resolveSideEffectExecutionLedgerContract({
  configuredLedger,
  usesDefaultExecutor = false,
  getDefaultLedger,
} = {}) {
  if (configuredLedger === null) return null
  let ledger = configuredLedger
  if (ledger === undefined) {
    if (!usesDefaultExecutor) return null
    if (typeof getDefaultLedger !== 'function') {
      throw Object.assign(new TypeError('The default executor requires a host ledger factory'), {
        code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding: 'getDefaultLedger', retryable: false,
      })
    }
    ledger = getDefaultLedger()
  }
  if (!ledger || REQUIRED_LEDGER_METHODS.some((name) => typeof ledger[name] !== 'function')) {
    throw new TypeError('sideEffectLedger must implement the durable side-effect ledger contract')
  }
  return ledger
}
