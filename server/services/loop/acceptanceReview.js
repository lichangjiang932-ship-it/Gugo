const heading = /^(?:#{1,6}\s*)?(?:验收标准|验收条件|验收要求|验收|acceptance criteria)(?:\s*[:：]\s*|$)/i
const bullet = /^(?:[-*+]|\d+[.)、])\s*/
const subjective = /可读性|可维护|易读|(?:易于?|便于)(?:理解|阅读|维护)|(?:代码|逻辑|结构|命名|表达|布局)(?:要|应|需|必须)?(?:清晰|简洁|直观)|美观|易用性|\b(?:readable|readability|maintainable|maintainability|easy to (?:read|maintain|understand))\b/i

export function subjectiveCriteria(text) {
  if (typeof text !== 'string') return []
  const criteria = new Set()
  let inSection = false
  for (const raw of text.split(/\r?\n|(?<=[。；;，,])(?=\s*(?:验收|acceptance criteria))/i)) {
    const line = raw.trim()
    const header = line.match(heading)
    if (header) inSection = true
    else if (!line || line.startsWith('#') || /^[^:：]+[:：]/.test(line)) inSection = false
    if (!inSection) continue
    const content = line.slice(header?.[0].length ?? 0)
    for (const part of content.split(/[，,；;。]|\.(?=\s|$)/)) {
      const criterion = part.trim().replace(bullet, '')
      if (subjective.test(criterion)) criteria.add(criterion)
    }
    if (header && content && !bullet.test(content)) inSection = false
  }
  return [...criteria]
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function validateReview(verdict, evidenceIds) {
  if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) return false
  return (verdict.verdict === 'passed' || verdict.verdict === 'failed')
    && nonEmpty(verdict.ac_id)
    && nonEmpty(verdict.reason)
    && nonEmpty(verdict.evidence_id)
    && evidenceIds instanceof Set
    && evidenceIds.has(verdict.evidence_id)
}
