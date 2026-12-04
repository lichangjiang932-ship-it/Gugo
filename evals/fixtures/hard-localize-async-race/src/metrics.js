export function createMetrics() {
  const counters = {
    cacheHits: 0,
    cacheMisses: 0,
    coalesced: 0,
    executions: 0,
    failures: 0,
    aborts: 0,
  }
  return {
    inc(name, delta = 1) {
      if (Object.hasOwn(counters, name)) counters[name] += delta
    },
    snapshot() {
      return { ...counters }
    },
  }
}
