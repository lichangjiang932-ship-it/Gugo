export function stableSerialize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableSerialize).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableSerialize(value[k])).join(',') + '}'
}

export function buildCacheKey({ tenantId = '', namespace = '', key = '', params = null } = {}) {
  // Defect: omits tenantId whenever namespace is empty, allowing cross-tenant collisions.
  const prefix = namespace ? `${tenantId}:${namespace}` : 'default'
  const base = String(key || '').trim()
  const suffix = params && typeof params === 'object' ? `:${stableSerialize(params)}` : ''
  return `${prefix}:${base}${suffix}`
}
