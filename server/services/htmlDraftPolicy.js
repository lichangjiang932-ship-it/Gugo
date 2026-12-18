// A draft proposal constrains one private tool call. Only the real writer and
// acceptance checks can establish that the artifact exists and is usable.
const PUBLICATION_CALLS = 3 // create, select deliverables, final response
const MAX_COMPACT_SECTIONS = 4

export function nextHtmlDraft({ parts, remaining, compact, retry }) {
  if (remaining <= PUBLICATION_CALLS) return null
  if (!parts?.size) {
    if (remaining < PUBLICATION_CALLS + 2) return null
    return {
      key: 'page_head', limit: retry ? 480 : 1600,
      task: retry
        ? 'Write ONLY the opening doctype, html, head, charset, viewport, title and opening body. Stop immediately after <body>. No styles, drawing, logic or design decisions.'
        : 'Write ONLY the document opening through <body>, including title, viewport and compact base styles. End at <body>. Leave all drawing, layout details and scripts for later calls.',
    }
  }
  const keys = [...parts.keys()]
  const tail = parts.get(keys.at(-1))
  if (keys[0] !== 'page_head' || parts.has('page_end') || /<\/html\s*>\s*$/iu.test(tail)) return null
  const finish = remaining === PUBLICATION_CALLS + 1
  if (!finish && parts.size === 1) {
    if (compact) return {
      key: 'page_body', limit: retry ? 910 : 1300,
      task: 'Open only the main container for the requested medium. Establish dimensions, IDs and coordinates as needed. Stop before detailed content or behavior. Record dependencies and the next small unit in handoff.',
    }
    return {
      key: 'page_body', limit: retry ? 3500 : 10000,
      task: 'Continue inside the open body. Write only the static layout and main visual elements with stable IDs. Defer animation and behavior. Leave body and html open.',
    }
  }
  // Continue earlier checkpoints in ledger order, including legacy named
  // sections. Never infer the desired drawing technology from the prompt.
  if (!parts.has('page_body') && parts.size > 1) return null
  if (!keys.every(key => key.startsWith('page_'))) return null
  const section = parts.size - 1
  if (compact && !finish && section <= MAX_COMPACT_SECTIONS && !/<\/body\s*>\s*$/iu.test(tail)) {
    const key = 'page_section_' + section
    if (parts.has(key)) return null
    const left = Math.min(MAX_COMPACT_SECTIONS - section, remaining - PUBLICATION_CALLS - 2)
    return {
      key, limit: retry ? 2100 : 3000,
      task: 'Implement one coherent missing part based on the user requirements and saved handoff. '
        + 'Choose the content and implementation yourself. Keep IDs and interfaces consistent. '
        + 'If complete, close the document now. Otherwise record dependencies and the next step in handoff. '
        + 'After this part there are at most ' + left + ' more content calls before final integration.',
    }
  }
  return {
    key: 'page_end', limit: compact ? (retry ? 2100 : 3000) : (retry ? 4500 : 12000),
    task: 'Finish missing content and requested behavior using existing IDs. Close remaining tags, body and html. Do not repeat completed sections.',
  }
}
