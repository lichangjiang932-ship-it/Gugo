import { textTokens } from '../../shared/textTokenEstimate.js'

const COUNTERS = ['pendingChecks', 'openItems', 'remainingSteps', 'remainingTargets']

function pack(fields, fits, initial = {}) {
  const parts = { ...initial }
  for (const [key, value] of Object.entries(fields)) {
    if (!value || (Array.isArray(value) && !value.length)) continue
    const candidate = { ...parts, [key]: value }
    if (fits(candidate)) parts[key] = value
  }
  return parts
}

// Use the original representation whenever it fits. Under pressure reserve
// room for the action and outstanding counts before adding optional details.
// Only prose gets an ellipsis; a partial path, command or id is not actionable.
export function fitWorkBrief(work, header, budget, legacy = false) {
  const fits = value => textTokens(header + JSON.stringify(value)) + 6 <= budget
  const original = pack(work, fits)
  const lost = (work.next && !original.next) || (work.delegation && !original.delegation)
    || COUNTERS.some(key => work[key] && !original[key])
  if (legacy || !lost) return original

  const base = {}
  if (work.next?.action && fits({ next: { action: work.next.action } })) base.next = { action: work.next.action }
  for (const key of COUNTERS) {
    if (work[key] && fits({ ...base, [key]: work[key] })) base[key] = work[key]
  }
  if (work.delegation) {
    const { completed, total, needsVerification } = work.delegation
    const counts = { completed, total, ...(needsVerification ? { needsVerification } : {}) }
    if (fits({ ...base, delegation: counts })) base.delegation = counts
  }
  if (base.next) {
    for (const key of ['kind', 'stepId', 'item', 'title', 'path', 'strategy', 'sameFailureCount']) {
      const value = work.next[key]
      if (!value) continue
      const choices = [value]
      if (typeof value === 'string' && (key === 'item' || key === 'title')) {
        const points = Array.from(value)
        for (const size of [80, 40, 16]) if (points.length > size) choices.push(points.slice(0, size).join('') + '…')
      }
      const selected = choices.find(choice => fits({ ...base, next: { ...base.next, [key]: choice } }))
      if (selected) base.next[key] = selected
    }
  }
  return pack(work, fits, base)
}
