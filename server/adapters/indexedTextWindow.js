import { open } from 'node:fs/promises'

// Caller resolves and authorizes the path on every request. Only byte
// positions survive a read, never source, handles, or permission decisions.
const positions = new Map()
const MAX_FILES = 48
const MAX_MARKS = 512
const CHUNK = 64 * 1024
const MAX_BYTES = 512 * 1024

function stamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function seek(marks, offset) {
  let line = 0, position = 0
  for (const [index, byte] of marks) {
    if (index > line && index <= offset) { line = index; position = byte }
  }
  return { line, position }
}

function remember(marks, line, position) {
  marks.set(line, position)
  if (marks.size > MAX_MARKS) marks.delete(marks.keys().next().value)
}

function readError(code, statusCode, text) {
  return Object.assign(new Error(text), { code, statusCode })
}

async function scan(handle, size, marks, { offset, limit, signal }) {
  const buffer = Buffer.allocUnsafe(CHUNK)
  let { line, position } = seek(marks, offset)
  const startByte = position
  const lines = []
  let bytesRead = 0
  let length = 0
  let carry = []
  while (position < size && lines.length < limit) {
    signal?.throwIfAborted()
    const read = await handle.read(buffer, 0, CHUNK, position)
    if (!read.bytesRead) break
    bytesRead += read.bytesRead
    const chunk = buffer.subarray(0, read.bytesRead)
    let from = 0
    while (from < chunk.length && lines.length < limit) {
      const end = chunk.indexOf(10, from)
      const until = end < 0 ? chunk.length : end
      if (line >= offset) {
        length += until - from + (end < 0 ? 0 : 1)
        if (length > MAX_BYTES) {
          if (!lines.length) throw readError('LINE_TOO_LONG', 413, 'A single line exceeds the text window limit.')
          return { lines, hasMore: true, bytesRead, startByte }
        }
        const piece = chunk.subarray(from, until)
        if (end < 0) carry.push(Buffer.from(piece))
        else {
          lines.push((carry.length ? Buffer.concat([...carry, piece]) : piece).toString('utf8'))
          carry = []
        }
      }
      if (end < 0) break
      line++
      from = end + 1
      if (line % 256 === 0 || line === offset || lines.length === limit) remember(marks, line, position + from)
      if (lines.length === limit) return { lines, hasMore: position + from < size, bytesRead, startByte }
    }
    position += chunk.length
  }
  if (carry.length && lines.length < limit) lines.push(Buffer.concat(carry).toString('utf8'))
  return { lines, hasMore: false, bytesRead, startByte }
}

export async function readIndexedWindow(file, { offset = 0, limit, userId = null, signal } = {}) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    throw readError('INVALID_WINDOW', 400, 'Provide a zero-based line offset and a positive limit.')
  }
  signal?.throwIfAborted()
  const handle = await open(file, 'r')
  try {
    const stat = await handle.stat({ bigint: true })
    const revision = stamp(stat)
    const key = JSON.stringify([userId, file])
    const cached = positions.get(key)
    const marks = new Map(cached?.revision === revision ? cached.marks : [])
    const probe = Buffer.alloc(8192)
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0)
    if (probe.subarray(0, bytesRead).includes(0)) {
      throw readError('BINARY_FILE_UNSUPPORTED', 415, '大文件为二进制格式，无法按 UTF-8 文本分片读取。')
    }
    const result = await scan(handle, Number(stat.size), marks, { offset, limit, signal })
    signal?.throwIfAborted()
    if (stamp(await handle.stat({ bigint: true })) !== revision) {
      throw readError('FILE_CHANGED_DURING_READ', 409, 'The file changed during this read. Request the window again.')
    }
    positions.delete(key)
    positions.set(key, { revision, marks })
    if (positions.size > MAX_FILES) positions.delete(positions.keys().next().value)
    return { ...result, bytesRead: bytesRead + result.bytesRead }
  } finally {
    await handle.close()
  }
}
