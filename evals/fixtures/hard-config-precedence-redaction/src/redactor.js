const SECRET_KEY = /(?:key|secret|token|password|authorization|credential)/i

export function redactConfig(config) {
  // BUG 1: mutates input in place and only checks top-level keys, missing nested objects and arrays
  for (const key of Object.keys(config || {})) {
    if (SECRET_KEY.test(key) && config[key]) {
      config[key] = '[REDACTED]'
    }
  }
  return config
}

export function formatConfigError(message) {
  // BUG 2: leaks Bearer tokens, sk- keys, and password= values verbatim
  return String(message || '')
}
