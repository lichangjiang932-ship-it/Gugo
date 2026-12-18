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
const DEFAULT_CLAUSE_MAX_UNIQUE_RATIO = 0.72
const DEFAULT_CLAUSE_MIN_COVERAGE = 0.22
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

function computeShingleStats(normalizedWindow, shingleSize, shingleStep) {
  if (!hasNaturalLanguageStructure(normalizedWindow)) return null
  const seen = new Set()
  let total = 0
  for (let i = 0; i + shingleSize <= normalizedWindow.length; i += shingleStep) {
    seen.add(normalizedWindow.slice(i, i + shingleSize))
    total += 1
  }
  if (total < 30) return null
  return {
    uniqueRatio: Number((seen.size / total).toFixed(3)),
    shinglesChecked: total,
  }
}

function splitReasoningSegments(rawText, minChars) {
  // Split on newlines and sentence boundaries without slicing through file paths
  // or member access (e.g. `ledger.js`, `./errors.js`, `entry.amountCents`).
  return String(rawText || '')
    .split(/(?:\r?\n+|[!?。！？；;]+|\.(?=\s|$)|\s+-\s+)/u)
    .map((part) => normalizeForLoopCheck(part))
    .filter((part) => part.length >= minChars && hasNaturalLanguageStructure(part))
}

function detectRepeatingClause(rawWindow, minChars, minRepeats, shingleStats, maxClauseUniqueRatio, minClauseCoverage) {
  const segments = splitReasoningSegments(rawWindow, minChars)
  if (segments.length < minRepeats) return null
  const windowLength = Math.max(1, normalizeForLoopCheck(rawWindow).length)
  const counts = new Map()
  for (const seg of segments) {
    // The input window is bounded. Compare the entire segment; shared template
    // prefixes alone are not evidence that different files were analyzed twice.
    const key = seg
    const next = (counts.get(key) || 0) + 1
    counts.set(key, next)
    if (next < minRepeats) continue
    // Healthy multi-file code design often repeats identical imports or guard
    // lines across distinct modules while maintaining near-1.0 shingle entropy.
    // Require either a measurable entropy drop in the recent window or material
    // character coverage by the repeated clause before aborting.
    const coverage = (next * Math.min(140, key.length)) / windowLength
    const entropyDropped = shingleStats !== null && shingleStats.uniqueRatio <= maxClauseUniqueRatio
    if (entropyDropped || coverage >= minClauseCoverage) {
      return {
        kind: 'repeated_clause',
        repeats: next,
        coverage: Number(coverage.toFixed(3)),
        ...(shingleStats ? { uniqueRatio: shingleStats.uniqueRatio } : {}),
        sample: key.slice(0, 80),
      }
    }
  }
  return null
}

function detectShingleDegeneration(shingleStats, maxUniqueRatio) {
  if (!shingleStats) return null
  if (shingleStats.uniqueRatio <= maxUniqueRatio) {
    return {
      kind: 'low_entropy_shingles',
      uniqueRatio: shingleStats.uniqueRatio,
      shinglesChecked: shingleStats.shinglesChecked,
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
  clauseMaxUniqueRatio = DEFAULT_CLAUSE_MAX_UNIQUE_RATIO,
  clauseMinCoverage = DEFAULT_CLAUSE_MIN_COVERAGE,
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
      const recentRaw = tail.slice(-windowChars)
      const normalizedRecent = normalizeForLoopCheck(recentRaw)
      const recentShingles = computeShingleStats(normalizedRecent, shingleSize, shingleStep)
      const clauseHit = detectRepeatingClause(
        recentRaw,
        minRepeatedSegmentChars,
        minSegmentRepeats,
        recentShingles,
        clauseMaxUniqueRatio,
        clauseMinCoverage,
      )
      if (clauseHit) {
        return { detected: true, totalReasoningChars, ...clauseHit }
      }
      const normalizedTail = normalizeForLoopCheck(tail)
      const fullWindowShingles = normalizedTail.length >= windowChars
        ? computeShingleStats(normalizedTail.slice(-windowChars), shingleSize, shingleStep)
        : null
      const shingleHit = detectShingleDegeneration(fullWindowShingles, maxUniqueShingleRatio)
      if (shingleHit) {
        return { detected: true, totalReasoningChars, ...shingleHit }
      }
      return null
    },
  }
}
