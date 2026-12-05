import { Buffer } from 'node:buffer'
import { FrameParseError } from './errors.js'

/**
 * Length-prefixed binary frame parser (uint32BE length + payload bytes).
 */
export function createLengthPrefixedParser({ maxFrameBytes = 65536 } = {}) {
  let chunks = []

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      chunks.push(buf)
      const combined = Buffer.concat(chunks)
      const frames = []
      // BUG 1: assumes full 4-byte header + single frame per push and drops remainder
      if (combined.length < 4) {
        return frames
      }
      const length = combined.readUInt32BE(0)
      // BUG 2: does not reject oversized frames cleanly with FRAME_TOO_LARGE or reset buffer
      if (length > maxFrameBytes) {
        return frames
      }
      if (combined.length >= 4 + length) {
        frames.push(combined.subarray(4, 4 + length))
        chunks = []
      }
      return frames
    },
    pendingBytes() {
      return chunks.reduce((sum, c) => sum + c.length, 0)
    },
    reset() {
      chunks = []
    },
  }
}

export { FrameParseError }
