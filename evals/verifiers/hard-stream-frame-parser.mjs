import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const cwd = process.cwd()
execFileSync(process.execPath, ['--test', 'test/parser.test.js'], { cwd, stdio: 'inherit', windowsHide: true })

const mod = await import(pathToFileURL(path.join(cwd, 'src/index.js')).href)
const { FrameParseError, createLengthPrefixedParser, createNdjsonDecoder, createSseParser } = mod

// 1-byte-at-a-time streaming of 3 binary frames including empty payload and CJK/emoji payload
const makeFrame = (s) => {
  const body = Buffer.from(s, 'utf8')
  const h = Buffer.alloc(4)
  h.writeUInt32BE(body.length, 0)
  return Buffer.concat([h, body])
}
const p = createLengthPrefixedParser({ maxFrameBytes: 64 })
const stream = Buffer.concat([makeFrame(''), makeFrame('中文🚀测试'), makeFrame('tail')])
const got = []
for (let i = 0; i < stream.length; i += 1) got.push(...p.push(stream.subarray(i, i + 1)))
assert.deepEqual(got.map((b) => b.toString('utf8')), ['', '中文🚀测试', 'tail'])
assert.equal(p.pendingBytes(), 0)

// Oversized header split 1 byte at a time must fail closed and recover
const bad = makeFrame('x'.repeat(65))
let threw = false
for (let i = 0; i < bad.length; i += 1) {
  try {
    p.push(bad.subarray(i, i + 1))
  } catch (err) {
    assert.equal(err instanceof FrameParseError, true)
    assert.equal(err.code, 'FRAME_TOO_LARGE')
    threw = true
    break
  }
}
assert.equal(threw, true)
assert.equal(p.pendingBytes(), 0)
assert.deepEqual(p.push(makeFrame('clean')).map((b) => b.toString('utf8')), ['clean'])

// NDJSON 1-byte streaming with flush of trailing record without newline
const nd = createNdjsonDecoder()
const ndRaw = Buffer.from('{"a":"甲乙丙"}\n{"b":"🌟🔥"}', 'utf8')
const ndOut = []
for (let i = 0; i < ndRaw.length; i += 1) ndOut.push(...nd.push(ndRaw.subarray(i, i + 1)))
ndOut.push(...nd.flush())
assert.deepEqual(ndOut, [{ a: '甲乙丙' }, { b: '🌟🔥' }])

// SSE 1-byte streaming with comments, CRLF, multi-line data, and default event
const sse = createSseParser()
const sseRaw = Buffer.from(': keepalive\r\ndata: a\r\ndata: b\r\n\r\nid: 9\r\nevent: ping\r\ndata: 汉字🌍\r\n\r\n', 'utf8')
const sseOut = []
for (let i = 0; i < sseRaw.length; i += 1) sseOut.push(...sse.push(sseRaw.subarray(i, i + 1)))
assert.deepEqual(sseOut, [
  { id: null, event: 'message', data: 'a\nb' },
  { id: '9', event: 'ping', data: '汉字🌍' },
])

console.log('VERIFIED hard-stream-frame-parser')
