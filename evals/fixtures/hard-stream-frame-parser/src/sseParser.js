import { Buffer } from 'node:buffer'

/**
 * Incremental Server-Sent Events parser.
 */
export function createSseParser() {
  let buffer = ''
  let currentEvent = null
  let currentId = null
  let currentData = ''

  function flushEvent(out) {
    if (!currentData && currentEvent === null && currentId === null) return
    out.push({
      event: currentEvent || 'message',
      id: currentId,
      data: currentData,
    })
    currentEvent = null
    currentId = null
    currentData = ''
  }

  return {
    push(chunk) {
      // BUG 1: per-chunk toString('utf8') corrupts split multi-byte UTF-8
      buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      // BUG 2: does not normalize CRLF line endings
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      const events = []
      for (const line of lines) {
        if (line === '') {
          flushEvent(events)
          continue
        }
        if (line.startsWith(':')) continue
        const sep = line.indexOf(':')
        const field = sep === -1 ? line : line.slice(0, sep)
        let value = sep === -1 ? '' : line.slice(sep + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'event') currentEvent = value
        else if (field === 'id') currentId = value
        else if (field === 'data') {
          // BUG 3: overwrites previous data line instead of joining with '\n'
          currentData = value
        }
      }
      return events
    },
  }
}
