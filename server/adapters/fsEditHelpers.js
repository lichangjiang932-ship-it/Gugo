export function lineNumberAtOffset(text, offset) {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

export function findAllMatchLineNumbers(text, needle, limit = 6) {
  const lines = []
  let pos = 0
  while (pos <= text.length && lines.length < limit) {
    const found = text.indexOf(needle, pos)
    if (found === -1) break
    lines.push(lineNumberAtOffset(text, found))
    pos = found + Math.max(1, needle.length)
  }
  return lines
}

export function closestLineHint(fileText, needle) {
  const anchors = String(needle || '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length >= 4)
    .sort((left, right) => right.length - left.length)
  if (anchors.length === 0) return ''
  const lines = fileText.split(/\r?\n/u)
  for (const anchor of anchors) {
    const lowerAnchor = anchor.toLowerCase()
    for (let index = 0; index < lines.length; index += 1) {
      const trimmed = lines[index].trim()
      if (!trimmed) continue
      const lower = trimmed.toLowerCase()
      if (lower.includes(lowerAnchor) || (trimmed.length >= 4 && lowerAnchor.includes(lower))) {
        const preview = trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed
        return `（最接近匹配在第 ${index + 1} 行：\`${preview}\`）`
      }
    }
  }
  return ''
}

export function adaptLineEndings(fileText, oldString, newString) {
  if (fileText.includes(oldString)) return { oldText: oldString, newText: newString }
  const fileUsesCrlf = fileText.includes('\r\n')
  if (fileUsesCrlf && !oldString.includes('\r\n') && oldString.includes('\n')) {
    const crlfOld = oldString.replace(/\n/g, '\r\n')
    if (fileText.includes(crlfOld)) {
      return { oldText: crlfOld, newText: newString.replace(/\r?\n/g, '\r\n') }
    }
  }
  if (!fileUsesCrlf && oldString.includes('\r\n')) {
    const lfOld = oldString.replace(/\r\n/g, '\n')
    if (fileText.includes(lfOld)) {
      return { oldText: lfOld, newText: newString.replace(/\r\n/g, '\n') }
    }
  }
  return { oldText: oldString, newText: newString }
}

function splitLinesWithOffsets(text) {
  const lines = []
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      const hasCr = i > start && text.charCodeAt(i - 1) === 13
      lines.push({
        raw: text.slice(start, hasCr ? i - 1 : i),
        start,
        end: hasCr ? i - 1 : i,
        lineEnd: i + 1,
      })
      start = i + 1
    }
  }
  if (start < text.length || text.length === 0) {
    lines.push({ raw: text.slice(start), start, end: text.length, lineEnd: text.length })
  }
  return lines
}

function leadingWhitespace(line) {
  const match = /^([ \t]*)/u.exec(line)
  return match ? match[1] : ''
}

function applyIndentPrefix(newLines, oldFirstIndent, actualFirstIndent) {
  if (oldFirstIndent === actualFirstIndent) return newLines
  return newLines.map((line) => {
    if (!line.trim()) return line
    if (oldFirstIndent && line.startsWith(oldFirstIndent)) {
      return actualFirstIndent + line.slice(oldFirstIndent.length)
    }
    return line
  })
}

/**
 * Unambiguous whitespace-tolerant fallback for `edit_file` when exact + EOL
 * matching fails. Only succeeds if a unique line-block match exists:
 *   1. Trailing-whitespace-tolerant (`trimEnd`)
 *   2. Uniform indentation-shifted multi-line block (`>= 2` non-empty lines)
 */
export function findWhitespaceTolerantEditMatch(fileText, oldString, newString) {
  const normalizedOld = String(oldString || '').replace(/\r\n/g, '\n')
  const normalizedNew = String(newString || '').replace(/\r\n/g, '\n')
  const oldHasTrailingEol = normalizedOld.endsWith('\n')
  const oldLines = (oldHasTrailingEol ? normalizedOld.slice(0, -1) : normalizedOld).split('\n')
  if (oldLines.length === 0) return null
  if (oldLines.length === 1 && oldLines[0].trim().length < 8) return null

  const eol = fileText.includes('\r\n') ? '\r\n' : '\n'
  const fileLines = splitLinesWithOffsets(fileText)
  if (fileLines.length < oldLines.length) return null

  const buildReplacement = (startLineIdx, adjustIndent = false) => {
    const newHasTrailingEol = normalizedNew.endsWith('\n')
    const rawNewLines = (newHasTrailingEol ? normalizedNew.slice(0, -1) : normalizedNew).split('\n')
    let finalNewLines = rawNewLines
    if (adjustIndent) {
      const firstOldNonEmpty = oldLines.findIndex((line) => line.trim().length > 0)
      if (firstOldNonEmpty >= 0) {
        finalNewLines = applyIndentPrefix(
          rawNewLines,
          leadingWhitespace(oldLines[firstOldNonEmpty]),
          leadingWhitespace(fileLines[startLineIdx + firstOldNonEmpty].raw),
        )
      }
    }
    const startOffset = fileLines[startLineIdx].start
    const lastMatched = fileLines[startLineIdx + oldLines.length - 1]
    const endOffset = oldHasTrailingEol ? lastMatched.lineEnd : lastMatched.end
    const suffix = oldHasTrailingEol && lastMatched.lineEnd > lastMatched.end ? eol : ''
    return {
      startOffset,
      endOffset,
      replacement: finalNewLines.join(eol) + suffix,
    }
  }

  // Tier 1: trailing-whitespace-tolerant (`trimEnd`)
  const rstripHits = []
  for (let i = 0; i <= fileLines.length - oldLines.length; i += 1) {
    let matched = true
    for (let j = 0; j < oldLines.length; j += 1) {
      if (fileLines[i + j].raw.trimEnd() !== oldLines[j].trimEnd()) {
        matched = false
        break
      }
    }
    if (matched) {
      rstripHits.push(i)
      if (rstripHits.length > 1) break
    }
  }
  if (rstripHits.length === 1) {
    return { ...buildReplacement(rstripHits[0], false), matchStrategy: 'trailing_whitespace' }
  }

  // Tier 2: uniform indentation-shifted multi-line block (>= 2 non-empty lines)
  const nonEmptyCount = oldLines.filter((line) => line.trim().length > 0).length
  if (nonEmptyCount < 2) return null
  const indentHits = []
  for (let i = 0; i <= fileLines.length - oldLines.length; i += 1) {
    let matched = true
    let expectedDelta = null
    for (let j = 0; j < oldLines.length; j += 1) {
      const fileLine = fileLines[i + j].raw
      const oldLine = oldLines[j]
      if (!fileLine.trim() && !oldLine.trim()) continue
      if (fileLine.trim() !== oldLine.trim()) {
        matched = false
        break
      }
      const delta = leadingWhitespace(fileLine).length - leadingWhitespace(oldLine).length
      if (expectedDelta === null) expectedDelta = delta
      else if (delta !== expectedDelta) {
        matched = false
        break
      }
    }
    if (matched) {
      indentHits.push(i)
      if (indentHits.length > 1) break
    }
  }
  if (indentHits.length === 1) {
    return { ...buildReplacement(indentHits[0], true), matchStrategy: 'indentation_normalized' }
  }
  return null
}

export function applySingleEditOperation(fullPath, orig, {
  old_string,
  new_string,
  replace_all = false,
  codeMatchOffset,
  badReq,
}) {
  if (typeof old_string !== 'string' || old_string.length === 0) {
    throw badReq('old_string 必填且不能为空')
  }
  if (typeof new_string !== 'string') throw badReq('new_string 必填')
  if (old_string === new_string) throw badReq('old_string 与 new_string 相同,没有改动')

  const { oldText, newText } = adaptLineEndings(orig, old_string, new_string)
  if (replace_all) {
    const parts = orig.split(oldText)
    const replacedCount = parts.length - 1
    if (replacedCount === 0) throw badReq(`old_string 在文件里未找到${closestLineHint(orig, old_string)}`)
    return { next: parts.join(newText), replacedCount, matchStrategy: 'exact' }
  }
  const idx = orig.indexOf(oldText)
  if (idx === -1) {
    const fuzzy = findWhitespaceTolerantEditMatch(orig, old_string, new_string)
    if (fuzzy) {
      return {
        next: orig.slice(0, fuzzy.startOffset) + fuzzy.replacement + orig.slice(fuzzy.endOffset),
        replacedCount: 1,
        matchStrategy: fuzzy.matchStrategy,
      }
    }
    throw badReq(`old_string 在文件里未找到${closestLineHint(orig, old_string)}`)
  }
  const second = orig.indexOf(oldText, idx + oldText.length)
  let target = idx
  if (second !== -1) {
    const codeIdx = typeof codeMatchOffset === 'function' ? codeMatchOffset(fullPath, orig, oldText) : null
    if (codeIdx == null) {
      const hitLines = findAllMatchLineNumbers(orig, oldText)
      const locationHint = hitLines.length ? `（第 ${hitLines.join('、')} 行）` : ''
      throw badReq(`old_string 在文件里出现多次${locationHint},请加上下文使其唯一,或传 replace_all:true`)
    }
    target = codeIdx
  }
  return {
    next: orig.slice(0, target) + newText + orig.slice(target + oldText.length),
    replacedCount: 1,
    matchStrategy: 'exact',
  }
}
