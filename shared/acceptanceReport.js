import { z } from 'zod'

const limit = 64
const itemSchema = z.object({
  id: z.string(),
  description: z.string(),
  status: z.enum(['passed', 'failed', 'pending', 'skipped']),
  check_type: z.string(),
})

export const acceptanceReportSchema = z.array(itemSchema.strict()).max(limit)

/** @param {unknown} value */
export function acceptanceReportFields(value) {
  if (!Array.isArray(value)) return {}
  // Strip private evidence fields before persisting or publishing the report.
  /** @type {import('zod').infer<typeof itemSchema>[]} */
  const acceptanceReport = []
  for (const item of value.slice(0, limit)) {
    const parsed = itemSchema.safeParse(item)
    if (parsed.success) acceptanceReport.push(parsed.data)
  }
  return acceptanceReport.length ? { acceptanceReport } : {}
}
