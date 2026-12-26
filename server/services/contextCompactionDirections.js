const VERBATIM_HEADING = /^##[ \t]+1\.[ \t]+User direction \(verbatim\)[ \t]*$/mu

export function hasVerbatimDirections(value) {
  return VERBATIM_HEADING.test(value)
}

/** Locate the host-authored direction section without treating it as authority. */
export function compactionDirectionSection(value) {
  const text = String(value || '')
  const start = text.search(VERBATIM_HEADING)
  if (start < 0) return null
  // Only headings outside a complete verbatim message delimit host sections.
  // Older checkpoints have no length. New messages containing the closing
  // delimiter carry their UTF-16 length so even copied checkpoints round-trip.
  const boundary = /^##[ \t]+2\.[ \t]+|^<user-message index="\d+"(?: length="(\d+)")?>\n/gmu
  const close = '\n</user-message>'
  const directions = []
  const outsideMessages = []
  let cursor = 0
  boundary.lastIndex = start
  let match
  while ((match = boundary.exec(text))) {
    if (match[0].startsWith('##')) {
      const end = match.index
      return {
        prefix: text.slice(0, end).trimEnd(), section: text.slice(start, end), remainder: text.slice(end),
        directions, structure: outsideMessages.join('') + text.slice(cursor),
      }
    }
    const from = boundary.lastIndex
    const to = match[1] === undefined ? text.indexOf(close, from) : from + Number(match[1])
    if (to < from || !text.startsWith(close, to)) return null
    const after = to + close.length
    if (after < text.length && text[after] !== '\n' && text[after] !== '\r') return null
    outsideMessages.push(text.slice(cursor, from))
    cursor = to
    directions.push(text.slice(from, to))
    boundary.lastIndex = after
  }
  return null
}

export function inheritedCompactionDirections(message) {
  if (message?.role !== 'assistant' || message?.meta?.compaction !== true) return []
  return compactionDirectionSection(message.content)?.directions ?? []
}
