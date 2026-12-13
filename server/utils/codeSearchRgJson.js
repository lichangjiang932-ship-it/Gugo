export const DEFAULT_CONTEXT = 2

/**
 * 解析 rg --json 的输出。
 * 每行一个 JSON,有 type=begin|match|context|end|summary
 * 我们按 file 聚合,合并 context 行到对应 match。
 */
export function parseRgJson(stdout, maxResults, context = DEFAULT_CONTEXT) {
  const lines = stdout.split('\n').filter(Boolean)
  const matches = []
  let currentFile = null
  const previous = []
  let nearby = []

  for (const raw of lines) {
    let evt
    try { evt = JSON.parse(raw) } catch { continue }
    const t = evt.type
    if (t === 'begin' || t === 'end') {
      if (matches.length >= maxResults) break
      currentFile = t === 'begin' ? evt.data?.path?.text : null
      previous.length = 0
      nearby = []
      continue
    }
    if (t !== 'context' && t !== 'match') continue
    const data = evt.data
    const lineNumber = data?.line_number
    if (!Number.isSafeInteger(lineNumber)) continue
    const lineText = stripTrailingNewline(data.lines?.text || '')
    const row = { line: lineNumber, text: lineText }
    // rg merges overlapping context windows. A match can itself be a
    // neighbouring line, and distant blocks in one file must stay separate.
    nearby = nearby.filter(hit => lineNumber - hit.line <= context)
    for (const hit of nearby) hit.context_after.push(row)
    if (matches.length >= maxResults && !nearby.length) break
    if (t === 'match' && matches.length < maxResults) {
      const submatches = (data.submatches || []).map((sm) => ({
        match: sm.match?.text || '',
        start: sm.start,
        end: sm.end,
      }))
      const hit = {
        file: currentFile,
        line: lineNumber,
        col: (submatches[0]?.start ?? 0) + 1,
        text: lineText,
        submatches,
        context_before: previous.filter(item => lineNumber - item.line <= context),
        context_after: [],
      }
      matches.push(hit)
      nearby.push(hit)
    }
    previous.push(row)
    if (previous.length > context) previous.shift()
  }
  return matches
}

function stripTrailingNewline(s) {
  return String(s || '').replace(/\r?\n$/, '')
}
