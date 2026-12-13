export function toolName(spec) {
  return String(spec?.function?.name || '').trim()
}

function canonicalizeSpecValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeSpecValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.keys(value)
      .sort((left, right) => left.localeCompare(right, 'en'))
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, canonicalizeSpecValue(value[key])]),
  )
}

function canonicalSpecKey(spec) {
  try {
    return JSON.stringify(canonicalizeSpecValue(spec))
  } catch {
    return String(spec?.function?.description || '')
  }
}

export function stableUniqueSpecs(specs) {
  const candidates = (Array.isArray(specs) ? specs : [])
    .map((spec) => ({ spec, name: toolName(spec), key: canonicalSpecKey(spec) }))
    .filter((entry) => entry.name)
    .sort((left, right) => left.name.localeCompare(right.name, 'en')
      || left.key.localeCompare(right.key, 'en'))
  const byName = new Map()
  for (const entry of candidates) {
    // Duplicate registrations resolve to the lexicographically smallest
    // canonical schema, so provider-visible tools do not depend on load order.
    if (!byName.has(entry.name)) byName.set(entry.name, entry.spec)
  }
  return [...byName.values()]
}
