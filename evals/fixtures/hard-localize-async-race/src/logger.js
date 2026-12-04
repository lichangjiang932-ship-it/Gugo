export function createLogger(sink = null) {
  const records = []
  return {
    info(event, detail = {}) {
      const entry = { level: 'info', event, detail, at: Date.now() }
      records.push(entry)
      if (typeof sink === 'function') sink(entry)
    },
    warn(event, detail = {}) {
      const entry = { level: 'warn', event, detail, at: Date.now() }
      records.push(entry)
      if (typeof sink === 'function') sink(entry)
    },
    getRecords() {
      return records.slice()
    },
  }
}
