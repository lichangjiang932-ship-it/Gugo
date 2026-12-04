import fs from 'node:fs'

const MAX_DIFF_BYTES = 128 * 1024
const MAX_DIFF_LINES = 350
const MAX_LCS_CELLS = 160_000

function isLikelyBinary(buffer) {
  const sampleLen = Math.min(buffer.length, 4096)
  for (let i = 0; i < sampleLen; i += 1) {
    if (buffer[i] === 0) return true
  }
  return false
}

function splitLines(text) {
  if (!text) return []
  return String(text).replace(/\r\n/g, '\n').split('\n')
}

function computeLineDiff(beforeLines, afterLines) {
  const m = beforeLines.length
  const n = afterLines.length
  // Trim common prefix & suffix first so large files with small edits stay fast
  let start = 0
  while (start < m && start < n && beforeLines[start] === afterLines[start]) start += 1
  let endB = m - 1
  let endA = n - 1
  while (endB >= start && endA >= start && beforeLines[endB] === afterLines[endA]) {
    endB -= 1
    endA -= 1
  }

  const midB = beforeLines.slice(start, endB + 1)
  const midA = afterLines.slice(start, endA + 1)
  const raw = []

  const contextStart = Math.max(0, start - 2)
  for (let i = contextStart; i < start; i += 1) {
    raw.push({ type: 'context', text: beforeLines[i] })
  }

  if (midB.length * midA.length <= MAX_LCS_CELLS) {
    const rows = midB.length + 1
    const cols = midA.length + 1
    const dp = new Int32Array(rows * cols)
    for (let i = midB.length - 1; i >= 0; i -= 1) {
      for (let j = midA.length - 1; j >= 0; j -= 1) {
        dp[i * cols + j] = midB[i] === midA[j]
          ? dp[(i + 1) * cols + (j + 1)] + 1
          : Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)])
      }
    }
    let i = 0
    let j = 0
    while (i < midB.length || j < midA.length) {
      if (i < midB.length && j < midA.length && midB[i] === midA[j]) {
        raw.push({ type: 'context', text: midB[i] })
        i += 1
        j += 1
      } else if (j < midA.length && (i === midB.length || dp[i * cols + (j + 1)] >= dp[(i + 1) * cols + j])) {
        raw.push({ type: 'add', text: midA[j] })
        j += 1
      } else {
        raw.push({ type: 'del', text: midB[i] })
        i += 1
      }
    }
  } else {
    for (const line of midB) raw.push({ type: 'del', text: line })
    for (const line of midA) raw.push({ type: 'add', text: line })
  }

  const suffixCount = Math.min(2, m - 1 - endB)
  for (let i = 1; i <= suffixCount; i += 1) {
    raw.push({ type: 'context', text: beforeLines[endB + i] })
  }

  let additions = 0
  let deletions = 0
  for (const entry of raw) {
    if (entry.type === 'add') additions += 1
    else if (entry.type === 'del') deletions += 1
  }
  const truncated = raw.length > MAX_DIFF_LINES
  return {
    additions,
    deletions,
    truncated,
    lines: truncated ? raw.slice(0, MAX_DIFF_LINES) : raw,
  }
}

function readBoundedFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { exists: false, bytes: 0, buffer: null }
  const stat = fs.statSync(filePath)
  if (!stat.isFile()) return { exists: false, bytes: 0, buffer: null }
  if (stat.size > MAX_DIFF_BYTES) return { exists: true, bytes: stat.size, buffer: null, tooLarge: true }
  return { exists: true, bytes: stat.size, buffer: fs.readFileSync(filePath), tooLarge: false }
}

export function buildSnapshotDiff(snapshot) {
  if (!snapshot) return null
  const before = snapshot.beforePath
    ? readBoundedFile(snapshot.beforePath)
    : { exists: false, bytes: 0, buffer: Buffer.alloc(0), tooLarge: false }
  const after = readBoundedFile(snapshot.filePath)

  const binary = before.tooLarge
    || after.tooLarge
    || (before.buffer && isLikelyBinary(before.buffer))
    || (after.buffer && isLikelyBinary(after.buffer))

  if (binary) {
    return {
      binary: true,
      existedBefore: Boolean(snapshot.existedBefore),
      existsNow: after.exists,
      beforeBytes: before.bytes,
      afterBytes: after.bytes,
      additions: 0,
      deletions: 0,
      truncated: false,
      lines: [],
    }
  }

  const beforeText = before.buffer ? before.buffer.toString('utf8') : ''
  const afterText = after.buffer ? after.buffer.toString('utf8') : ''
  const computed = computeLineDiff(splitLines(beforeText), splitLines(afterText))
  return {
    binary: false,
    existedBefore: Boolean(snapshot.existedBefore),
    existsNow: after.exists,
    beforeBytes: before.bytes,
    afterBytes: after.bytes,
    ...computed,
  }
}
