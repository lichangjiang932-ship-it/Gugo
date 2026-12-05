import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test from 'node:test'
import {
  FrameParseError,
  createLengthPrefixedParser,
  createNdjsonDecoder,
  createSseParser,
} from '../src/index.js'

function frame(payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}

test('binary parser handles split headers and multiple frames in one chunk', () => {
  const parser = createLengthPrefixedParser({ maxFrameBytes: 1024 })
  const combined = Buffer.concat([frame('alpha'), frame('beta')])
  const out = []
  out.push(...parser.push(combined.subarray(0, 2)))
  out.push(...parser.push(combined.subarray(2, 6)))
  out.push(...parser.push(combined.subarray(6)))
  assert.deepEqual(out.map((b) => b.toString('utf8')), ['alpha', 'beta'])
  assert.equal(parser.pendingBytes(), 0)
})

test('binary parser throws FRAME_TOO_LARGE and resets buffer cleanly', () => {
  const parser = createLengthPrefixedParser({ maxFrameBytes: 8 })
  assert.throws(
    () => parser.push(frame('0123456789')),
    (err) => err instanceof FrameParseError && err.code === 'FRAME_TOO_LARGE',
  )
  assert.equal(parser.pendingBytes(), 0)
  const recovered = parser.push(frame('ok'))
  assert.deepEqual(recovered.map((b) => b.toString('utf8')), ['ok'])
})

test('ndjson decoder preserves multi-byte UTF-8 split across chunks', () => {
  const decoder = createNdjsonDecoder()
  const raw = Buffer.from(JSON.stringify({ msg: '你好🚀世界' }) + '\n', 'utf8')
  const out = []
  for (let i = 0; i < raw.length; i += 1) {
    out.push(...decoder.push(raw.subarray(i, i + 1)))
  }
  assert.deepEqual(out, [{ msg: '你好🚀世界' }])
})

test('sse parser normalizes CRLF, joins multiline data, and preserves UTF-8', () => {
  const parser = createSseParser()
  const raw = Buffer.from('id: 42\r\nevent: update\r\ndata: line1\r\ndata: 你好🎉\r\n\r\n', 'utf8')
  const out = []
  for (let i = 0; i < raw.length; i += 2) {
    out.push(...parser.push(raw.subarray(i, i + 2)))
  }
  assert.deepEqual(out, [{ id: '42', event: 'update', data: 'line1\n你好🎉' }])
})
