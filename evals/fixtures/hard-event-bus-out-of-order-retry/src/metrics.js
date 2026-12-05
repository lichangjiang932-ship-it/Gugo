export function createMetrics() {
  return {
    delivered: 0,
    retried: 0,
    deduplicated: 0,
    deadLettered: 0,
    replayed: 0,
  }
}
