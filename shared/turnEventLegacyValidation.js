// Validation helpers for legacy persisted terminal presentation fields.
// Extracted from turnEvents.js so the event schema module stays focused on
// schema composition and public constructors.
import { z } from 'zod'
import { modelProviderStopDiagnostic } from './modelProviderStopDiagnostic.js'

const CODE_ONLY_TERMINAL_EVENT_TYPES = new Set([
  'turn.interrupted',
  'turn.blocked',
  'turn.cancelled',
  'turn.failed',
])
/** @type {Readonly<Record<string, readonly string[]>>} */
const LEGACY_PRESENTATION_FIELDS = Object.freeze({
  'turn.interrupted': ['message', 'hint', 'reason'],
  'turn.blocked': ['message', 'hint', 'reason'],
  'turn.cancelled': ['message', 'hint', 'reason'],
  'turn.failed': ['message', 'hint', 'reason'],
  'turn.paused': ['reason'],
})
const STABLE_EVENT_CODE = /^[A-Z][A-Z0-9_]{0,127}$/u

/** @param {string} field @param {unknown} value */
function isProviderDiagnosticReason(field, value) {
  if (!value || typeof value !== 'object' || !('reason' in value)) return false
  const candidate = /** @type {{ reason?: unknown }} */ (value)
  const diagnostic = field === 'reason' ? modelProviderStopDiagnostic(candidate) : ''
  return diagnostic !== '' && candidate.reason === diagnostic
}

/**
 * @param {{ type?: unknown, payload?: unknown }} event
 * @param {import('zod').RefinementCtx} context
 */
export function addLegacyTerminalIssues(event, context) {
  const raw = event.payload && typeof event.payload === 'object' ? event.payload : {}
  const payload = /** @type {Record<string, unknown>} */ (raw)
  if (CODE_ONLY_TERMINAL_EVENT_TYPES.has(String(event.type ?? ''))
    && !STABLE_EVENT_CODE.test(String(payload.code || ''))) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['payload', 'code'],
      message: 'new terminal events require a stable code',
    })
  }
  const legacyFields = LEGACY_PRESENTATION_FIELDS[String(event.type ?? '')] || []
  for (const field of legacyFields) {
    if (Object.hasOwn(payload, field) && !isProviderDiagnosticReason(field, payload[field])) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['payload', field],
        message: `${field} is accepted only when reading persisted legacy events`,
      })
    }
    const nested = payload.error
    if (nested && typeof nested === 'object') {
      const nestedRecord = /** @type {Record<string, unknown>} */ (nested)
      if (Object.hasOwn(nestedRecord, field) && !isProviderDiagnosticReason(field, nestedRecord[field])) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['payload', 'error', field],
          message: `${field} is accepted only when reading persisted legacy events`,
        })
      }
    }
  }
}
