// Metadata from the provider, never a credential, route selector, billing
// identity or instruction. Do not persist paths, URLs or decorated text.
export function reportedModelName(value) {
  if (typeof value !== 'string' || !/^[\w][\w.:+/-]{0,119}$/u.test(value)
    || /\/\/|\.\.|(?:^|\/)(?:sk-|bearer|api[_-]?key|token[_-])/iu.test(value)) return null
  return value
}

export function createReportedModelTracker() {
  let label = null
  let conflict = false
  return {
    record(value) {
      if (value == null || value === '') return
      const next = reportedModelName(value)
      if (!next || (label && label !== next)) conflict = true
      else label = next
    },
    fields() { return label && !conflict ? { reportedModel: label } : {} },
  }
}
