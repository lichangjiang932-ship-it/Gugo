/**
 * Streaming detector for degenerate model reasoning loops (e.g. a reasoning
 * model repeating the same clause/paragraph dozens of times before hitting the
 * 24k-char hard cap and wasting 4-8 minutes on a single request).
 *
 * Designed to stay O(1) bounded in memory and only fire on unmistakably
 * repetitive pure-reasoning spirals before any assistant text or tool call is
 * emitted. Once real text or tool-call arguments start streaming, the detector
 * disarms for the response.
 */

const DEFAULT_MIN_CHARS = 1_600
const DEFAULT_CHECK_INTERVAL_CHARS = 350
const DEFAULT_TAIL_BUFFER_CHARS = 6_000
const DEFAULT_WINDOW_CHARS = 2_400
const DEFAULT_SHINGLE_SIZE = 44
const DEFAULT_SHINGLE_STEP = 18
const DEFAULT_MAX_UNIQUE_SHINGLE_RATIO = 0.38
const DEFAULT_MIN_REPEATED_SEGMENT_CHARS = 36
const DEFAULT_MIN_SEGMENT_REPEATS = 4

function normalizeForLoopCheck(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim()
}

function hasNaturalLanguageStructure(text = '') {
  if (!text || text.length < 24) return false
  if (!/[\s\u3000，。！？；,.!?:;]/u.test(text)) return false
  const uniqueChars = new Set()
  for (const ch of text) {
    uniqueChars.add(ch)
    if (uniqueChars.size >= 6) return true
  }
  return false
}

function detectRepeatingClause(normalizedTail, minChars, minRepeats) {
  const segments = normalizedTail
    .split(/(?:[.!?\n;。！？；]+|\s+-\s+)/u)
    .map((part) => part.trim())
    .filter((part) => part.length >= minChars && hasNaturalLanguageStructure(part))
  if (segments.length < minRepeats) return null
  const counts = new Map()
  for (const seg of segments) {
    const key = seg.slice(0, 140)
    const next = (counts.get(key) || 0) + 1
    if (next >= minRepeats) {
      return {
        kind: 'repeated_clause',
        repeats: next,
        sample: key.slice(0, 80),
      }
    }
    counts.set(key, next)
  }
  return null
}

function detectShingleDegeneration(normalizedTail, windowChars, shingleSize, shingleStep, maxUniqueRatio) {
  if (normalizedTail.length < windowChars) return null
  const windowText = normalizedTail.slice(-windowChars)
  if (!hasNaturalLanguageStructure(windowText)) return null
  const seen = new Set()
  let total = 0
  for (let i = 0; i + shingleSize <= windowText.length; i += shingleStep) {
    seen.add(windowText.slice(i, i + shingleSize))
    total += 1
  }
  if (total < 30) return null
  const uniqueRatio = seen.size / total
  if (uniqueRatio <= maxUniqueRatio) {
    return {
      kind: 'low_entropy_shingles',
      uniqueRatio: Number(uniqueRatio.toFixed(3)),
      shinglesChecked: total,
    }
  }
  return null
}

export function createReasoningLoopDetector({
  minChars = DEFAULT_MIN_CHARS,
  checkIntervalChars = DEFAULT_CHECK_INTERVAL_CHARS,
  tailBufferChars = DEFAULT_TAIL_BUFFER_CHARS,
  windowChars = DEFAULT_WINDOW_CHARS,
  shingleSize = DEFAULT_SHINGLE_SIZE,
  shingleStep = DEFAULT_SHINGLE_STEP,
  maxUniqueShingleRatio = DEFAULT_MAX_UNIQUE_SHINGLE_RATIO,
  minRepeatedSegmentChars = DEFAULT_MIN_REPEATED_SEGMENT_CHARS,
  minSegmentRepeats = DEFAULT_MIN_SEGMENT_REPEATS,
} = {}) {
  let totalReasoningChars = 0
  let charsSinceCheck = 0
  let tail = ''
  let disarmed = false

  return {
    disarm() {
      disarmed = true
      tail = ''
    },
    observe(delta) {
      if (disarmed || !delta) return null
      const chunk = String(delta)
      if (!chunk) return null
      totalReasoningChars += chunk.length
      charsSinceCheck += chunk.length
      tail = `${tail}${chunk}`
      if (tail.length > tailBufferChars) {
        tail = tail.slice(-tailBufferChars)
      }
      if (totalReasoningChars < minChars || charsSinceCheck < checkIntervalChars) {
        return null
      }
      charsSinceCheck = 0
      const normalized = normalizeForLoopCheck(tail)
      const clauseHit = detectRepeatingClause(normalized, minRepeatedSegmentChars, minSegmentRepeats)
      if (clauseHit) {
        return { detected: true, totalReasoningChars, ...clauseHit }
      }
      const shingleHit = detectShingleDegeneration(
        normalized,
        windowChars,
        shingleSize,
        shingleStep,
        maxUniqueShingleRatio,
      )
      if (shingleHit) {
        return { detected: true, totalReasoningChars, ...shingleHit }
      }
      return null
    },
  }
}
