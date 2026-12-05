function coerceValue(raw) {
  // BUG: Boolean('false') is true, and numeric '0' handled inconsistently
  if (raw === 'true' || raw === 'false') return Boolean(raw)
  if (/^-?\d+$/.test(raw)) return Number(raw)
  return raw
}

export function parseEnvConfig(env = {}) {
  const result = {}
  for (const [key, raw] of Object.entries(env)) {
    if (!key.startsWith('APP_') || raw === undefined) continue
    const segments = key.slice(4).toLowerCase().split('__')
    let cursor = result
    for (let i = 0; i < segments.length - 1; i += 1) {
      const part = segments[i]
      if (!cursor[part] || typeof cursor[part] !== 'object') cursor[part] = {}
      cursor = cursor[part]
    }
    const last = segments[segments.length - 1]
    // camelCase mapping for known keys like pool_size -> poolSize, api_key -> apiKey
    const camel = last.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase())
    cursor[camel] = coerceValue(String(raw))
  }
  return result
}
