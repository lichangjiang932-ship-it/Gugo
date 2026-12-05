import { Buffer } from 'node:buffer'

/**
 * Incremental NDJSON stream decoder accepting Buffer or string chunks.
 */
export function createNdjsonDecoder() {
  let carry = ''

  return {
    push(chunk) {
      // BUG: per-chunk toString('utf8') corrupts multi-byte UTF-8 sequences split across chunks
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      carry += text
      const lines = carry.split('\n')
      carry = lines.pop() ?? ''
      const records = []
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        records.push(JSON.parse(trimmed))
      }
      return records
    },
    flush() {
      const trimmed = carry.trim()
      carry = ''
      return trimmed ? [JSON.parse(trimmed)] : []
    },
  }
}
