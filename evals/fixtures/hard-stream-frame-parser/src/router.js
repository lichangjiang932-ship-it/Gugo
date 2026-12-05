import { createLengthPrefixedParser } from './frameBuffer.js'
import { createNdjsonDecoder } from './decoder.js'
import { createSseParser } from './sseParser.js'

export function createStreamRouter({ mode = 'ndjson', maxFrameBytes = 65536 } = {}) {
  if (mode === 'binary') return createLengthPrefixedParser({ maxFrameBytes })
  if (mode === 'sse') return createSseParser()
  return createNdjsonDecoder()
}
