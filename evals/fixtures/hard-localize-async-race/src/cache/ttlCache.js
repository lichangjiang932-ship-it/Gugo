export function createTtlCache({ maxEntries = 256, now = () => Date.now() } = {}) {
  const entries = new Map()

  function get(key) {
    const entry = entries.get(key)
    if (!entry) return { hit: false, value: undefined }
    if (entry.expiresAt <= now()) {
      entries.delete(key)
      return { hit: false, value: undefined }
    }
    return { hit: true, value: entry.value }
  }

  function set(key, value, ttlMs) {
    if (!(ttlMs > 0)) return
    if (entries.has(key)) entries.delete(key)
    entries.set(key, { value, expiresAt: now() + ttlMs })
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      entries.delete(oldest)
    }
  }

  function clear() {
    entries.clear()
  }

  return { get, set, clear, size: () => entries.size }
}
