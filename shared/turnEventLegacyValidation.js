// @ts-check
// Validation helpers for legacy persisted terminal presentation fields.
// Extracted from turnEvents.js so the event schema module stays focused on
// schema composition and public constructors.
import { z } from 'zod'
import { modelProviderStopDiagnostic } from './modelProviderStopDiagnostic.js'

const stableCodeMessage = 'new terminal events require a stable code; missing codes are accepted only in persisted legacy events'
export const stableTerminalCode = z.string({ error: stableCodeMessage })
  .regex(/^[A-Z][A-Z0-9_]{0,127}$/u, stableCodeMessage)

export const legacyOnly = z.never({ error: 'field is accepted only when reading persisted legacy events' }).optional()

/**
 * The code and diagnostic must come from the same record, including nested failures.
 * @param {{ code?: string, reason?: string }} record
 * @param {import('zod').RefinementCtx} context
 */
export function checkTerminalWrite(record, context) {
  for (const field of ['message', 'hint', 'reason']) {
    if (!Object.hasOwn(record, field)) continue
    if (field === 'reason' && record.reason && record.reason === modelProviderStopDiagnostic(record)) continue
    context.addIssue({
      code: 'custom',
      path: [field],
      message: field + ' is accepted only when reading persisted legacy events',
    })
  }
}
