export function contentLineCount(value) {
  const text = String(value || '')
  if (!text) return 0
  const lines = text.split(/\r?\n/u).length
  return lines - (/\r?\n$/u.test(text) ? 1 : 0)
}

function contentLines(value) {
  const text = String(value || '')
  if (!text) return []
  const lines = text.split(/\r?\n/u)
  if (/\r?\n$/u.test(text)) lines.pop()
  return lines
}

export function lineChangeStats(previous, next) {
  const before = contentLines(previous)
  const after = contentLines(next)
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1
  let beforeEnd = before.length
  let afterEnd = after.length
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1
    afterEnd -= 1
  }
  const left = before.slice(start, beforeEnd)
  const right = after.slice(start, afterEnd)
  const n = left.length
  const m = right.length
  if (n === 0 || m === 0) return { additions: m, deletions: n }

  const max = n + m
  const maxDistance = Math.min(max, 4096)
  const offset = maxDistance + 1
  const frontier = new Int32Array((maxDistance * 2) + 3)
  frontier.fill(-1)
  frontier[offset + 1] = 0
  for (let distance = 0; distance <= maxDistance; distance += 1) {
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const index = offset + diagonal
      let x
      if (diagonal === -distance
        || (diagonal !== distance && frontier[index - 1] < frontier[index + 1])) {
        x = frontier[index + 1]
      } else {
        x = frontier[index - 1] + 1
      }
      let y = x - diagonal
      while (x < n && y < m && left[x] === right[y]) {
        x += 1
        y += 1
      }
      frontier[index] = x
      if (x >= n && y >= m) {
        return {
          additions: (distance - n + m) / 2,
          deletions: (distance + n - m) / 2,
        }
      }
    }
  }
  return { additions: m, deletions: n }
}
