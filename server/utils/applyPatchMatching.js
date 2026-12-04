/**
 * Codex-grade 4-tier unambiguous hunk matcher for `apply_patch`.
 *
 * Tiers (strictest first; a looser tier only activates when all stricter tiers
 * find 0 matches, and every tier requires a unique match to avoid silent mis-edits):
 *   1. Exact line equality
 *   2. Trailing-whitespace-tolerant (`trimEnd`)
 *   3. Leading/trailing-whitespace-tolerant (`trim`)
 *   4. Unicode punctuation normalization (smart quotes, dashes, NBSP) + `trim`
 */

function normalizeUnicodeLine(line) {
  return String(line || '')
    .replace(/[\u2018\u2019\u201A\u201B]/gu, '\'')
    .replace(/[\u201C\u201D\u201E\u201F]/gu, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/gu, '-')
    .replace(/\u00A0/gu, ' ')
    .trim()
}

const MATCH_TIERS = Object.freeze([
  { name: 'exact', transform: (line) => line },
  { name: 'rstrip', transform: (line) => line.trimEnd() },
  { name: 'trim', transform: (line) => line.trim() },
  { name: 'unicode_trim', transform: normalizeUnicodeLine },
])

function findMatchesWithTransform(lines, oldLines, fromIdx, transform) {
  if (oldLines.length === 0) return [fromIdx]
  const normalizedOld = oldLines.map(transform)
  const hits = []
  const maxStart = lines.length - oldLines.length
  outer: for (let i = Math.max(0, fromIdx); i <= maxStart; i += 1) {
    for (let j = 0; j < oldLines.length; j += 1) {
      if (transform(lines[i + j]) !== normalizedOld[j]) continue outer
    }
    hits.push(i)
    if (hits.length > 1) return hits
  }
  return hits
}

function findAnchorIndex(lines, anchor, fromIdx) {
  const trimmedAnchor = String(anchor || '').trim()
  if (!trimmedAnchor) return -1
  // Ignore standard unified-diff line number headers like `@@ -10,4 +10,5 @@`
  const cleaned = trimmedAnchor.replace(/^-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s*(?:@@\s*)?/u, '').trim()
  if (!cleaned) return -1
  for (const tier of MATCH_TIERS) {
    const needle = tier.transform(cleaned)
    if (!needle) continue
    for (let i = Math.max(0, fromIdx); i < lines.length; i += 1) {
      const candidate = tier.transform(lines[i])
      if (candidate === needle || candidate.includes(needle)) return i
    }
  }
  return -1
}

/**
 * Locate an unambiguous hunk position starting at `fromIdx`, honoring optional
 * `@@ <anchor>` context first before falling back to full scan from `fromIdx`.
 * Returns `{ status: 'ok', pos, tier }` | `{ status: 'ambiguous', tier }` | `{ status: 'not_found' }`.
 */
export function locateHunkPosition(lines, oldLines, fromIdx, anchor = '') {
  const searchStarts = []
  const anchorIdx = findAnchorIndex(lines, anchor, fromIdx)
  if (anchorIdx >= 0) searchStarts.push(anchorIdx)
  if (!searchStarts.includes(fromIdx)) searchStarts.push(fromIdx)

  for (const startIdx of searchStarts) {
    for (const tier of MATCH_TIERS) {
      const hits = findMatchesWithTransform(lines, oldLines, startIdx, tier.transform)
      if (hits.length === 1) return { status: 'ok', pos: hits[0], tier: tier.name }
      if (hits.length > 1) return { status: 'ambiguous', tier: tier.name }
    }
  }
  return { status: 'not_found' }
}
