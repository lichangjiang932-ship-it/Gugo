// Bounded lexical directives for explicit local files; never infer a target
// from a quoted payload, example or arbitrary filename later in a sentence.
const QUOTES = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['\x60', '\x60']]
const QUOTED = /"[^"\r\n]*"|(?<![\p{L}\p{N}])'[^'\r\n]*'(?![\p{L}\p{N}])|“[^”\r\n]*”|‘[^’\r\n]*’|「[^」\r\n]*」|\x60[^\x60\r\n]*\x60/gu
const DATA = /\x60{3,}[\s\S]*?(?:\x60{3,}|(?![\s\S]))|~{3,}[\s\S]*?(?:~{3,}|(?![\s\S]))|^[ \t]*>[^\r\n]*|(?:https?|attachment):\/\/[^\s]+/gimu
const BOUNDARY = /[,，;；\r\n。！？!?]+|\.(?=\s|$)|(?:^|(?<=[\s,，;；!?]))(?:(?:(?:and|but)\s+)?then|but|while|however)(?=\s|$)|(?:然后|但是?|不过|而是)|(?<=[\s,，;；!?])and\s+(?=(?:please\s+)?(?:do\s+not|don['’]t|never|only\s+read|leave|keep)\b)|(?:并且?|同时|且|和)(?=(?:不要|别|不动|只读|仅|保留))/giu
const WRITE = /^(?:(?:please|also|then|and|first|next|finally|only|just|help\s+me|can\s+you|could\s+you|would\s+you)\s+|(?:请|帮我|麻烦你|直接|继续|同时|然后|并且|再|只|仅|改为|换成)\s*)*(?:(?:update|edit|modify|change|rewrite|write|create|fix|repair|harden|refactor)\b|修改|编辑|更新|改写|写入|创建|新建|修复|修补|重构)/iu
const OBJECT = /^(?:(?:请|帮我|麻烦你|直接)\s*)*(?:把|将)([\s\S]+?)(?:都|全部)?(?:修改|更新|修复|修好|重构|改好|改成|改为|覆盖|完善)/u
const PROTECT = /^(?:(?:please|also|then|and)\s+|(?:请|同时|然后|并且)\s*)*(?:(?:(?:do\s+not|don['’]t|never|no\s+longer|stop|cancel)\s+(?:edit|update|write|modify|change|touch|delete|remove|move|rename|create)\b)|(?:only\s+read|leave|keep)\b|(?:(?:不要|不得|禁止|别|不再|停止|取消)\s*(?:修改|改动?|更改|动|编辑|更新|写入|创建|删除|移动|重命名))|不动|只读|仅(?:查看|检查)|保留)/iu
const POST_PROTECT = /^(?:(?:must\s+)?(?:stay|remain)\s+(?:unchanged|read[- ]only)|(?:is|are)\s+read[- ]only|(?:不要|别|不能|不得)(?:改|动|修改)|保持不变|不变|只读)$/iu
const FILE_START = /^(?:(?:[a-z]:)?[\\/]{1,2})?(?:[^\s\x60"'“”‘’「」<>|?*，。、；：！？,:;()[\]{}\\/]+?[\\/])*?[^\s\x60"'“”‘’「」<>|?*，。、；：！？,:;()[\]{}\\/]+?\.[a-z0-9]{1,12}(?=$|[\s,，。、;；:：!！?？()]|\.(?=\s|$)|(?:以及|和|与|及|或|的|中|里|都|不变|保持))/iu
const PATH_JOINER = /^(?:\s*(?:and\b|or\b|&|、|以及|和|与|及|或)\s*)/iu
const FILE_LIST_LEAD = /^(?:(?:the\s+files?\s+|files?\s+|both\s+|either\s+|only\s+|just\s+)|(?:文件|以下文件|以下|这两个文件|仅|只)\s*)*/iu
const CREATION_LEAD = /(?:\b(?:create|write)\b|创建|新建|写入)$/iu
const EXCLUSIVE_LEAD = /^(?:(?:please|also|then)\s+)*(?:only|just)\s+|^(?:(?:请|帮我|麻烦你|直接)\s*)*(?:只|仅|改为|换成)/iu
const INSTEAD = /^(?:instead(?:\s+of\b[\s\S]*)?)$/iu
const UNCHANGED = /^(?:unchanged|as[- ]is|unmodified|read[- ]only|不变|原样|保持不变|了)$/iu

export function directiveProse(text) {
  return String(text || '').replace(DATA, value => ' '.repeat(value.length))
}

export function unquotedDirectiveText(text) {
  return text.replace(QUOTED, value => ' '.repeat(value.length))
}

export function instructionClauses(text) {
  const source = directiveProse(text)
  const visible = unquotedDirectiveText(source)
  const clauses = []
  let start = 0
  for (const boundary of visible.matchAll(BOUNDARY)) {
    clauses.push({ text: source.slice(start, boundary.index).trim(), from: start, to: boundary.index, separator: boundary[0] })
    start = boundary.index + boundary[0].length
  }
  clauses.push({ text: source.slice(start).trim(), from: start, to: source.length, separator: '' })
  return { source, clauses }
}

function firstFilename(text) {
  const quote = QUOTES.find(([open]) => text.startsWith(open))
  if (quote) {
    const end = text.indexOf(quote[1], 1)
    if (end < 1) return null
    const filename = text.slice(1, end)
    return /^[^\p{Cc}<>|?*"]+\.[a-z0-9]{1,12}$/iu.test(filename.trim())
      ? [filename.trim(), text.slice(end + 1)] : null
  }
  const match = FILE_START.exec(text)
  return match ? [match[0], text.slice(match[0].length)] : null
}

function fileList(body) {
  let rest = body.trim().replace(FILE_LIST_LEAD, '')
  const paths = []
  let filename
  while ((filename = firstFilename(rest))) {
    paths.push(filename[0])
    const next = PATH_JOINER.exec(filename[1])
    rest = (next ? filename[1].slice(next[0].length) : filename[1]).trim()
    if (!next) break
  }
  return { paths, rest }
}

function fileAction(clause) {
  const text = clause.text.replace(/^(?:[-*+•]\s+|\d+[.)]\s+)/u, '')
  if (!text || /[?？]/u.test(clause.separator)) return null
  const protect = PROTECT.exec(text)
  if (protect) {
    const action = fileList(text.slice(protect[0].length))
    const keep = /(?:leave|keep|保留)$/iu.test(protect[0])
    if (!action.paths.length || (keep && !UNCHANGED.test(action.rest))) return null
    return { ...action, protection: true, complete: !action.rest || UNCHANGED.test(action.rest) }
  }
  const lead = WRITE.exec(text)
  const object = !lead && OBJECT.exec(text)
  const action = lead ? fileList(text.slice(lead[0].length)) : fileList(object ? object[1] : text)
  if (!action.paths.length) return null
  if (!lead && !object && POST_PROTECT.test(action.rest)) return { ...action, protection: true, complete: true }
  if (!lead && !object) return !action.rest ? { ...action, listContinuation: true } : null
  const exclusive = EXCLUSIVE_LEAD.test(text) || /^(?:\s*(?:only|just)\b|只|仅)/iu.test(text.slice(lead?.[0].length || 0))
    || INSTEAD.test(action.rest)
  return { ...action, exclusive, creation: CREATION_LEAD.test(lead?.[0] || '') }
}

// Split only a chain that already starts with an affirmative action. Splitting
// "explain how to edit A and update B" globally would turn B into a write.
function chainedFileActions(clause) {
  if (!WRITE.test(clause.text) || /[?？]/u.test(clause.separator)) return [clause]
  const visible = unquotedDirectiveText(clause.text)
  const parts = []
  let start = 0
  for (const join of visible.matchAll(/\band\s+|(?:并且?|同时|以及|和|且)\s*/giu)) {
    const next = join.index + join[0].length
    if (!WRITE.test(clause.text.slice(next))) continue
    const part = { ...clause, text: clause.text.slice(start, join.index).trim(), separator: join[0] }
    const action = fileAction(part)
    if (!action || action.rest || action.protection || action.listContinuation) continue
    parts.push(part)
    start = next
  }
  parts.push({ ...clause, text: clause.text.slice(start).trim() })
  return parts
}

export function explicitFileDirectives(text) {
  const { source, clauses } = instructionClauses(text)
  const actions = []
  let previous = null
  for (const clause of clauses.flatMap(chainedFileActions)) {
    const followsComma = previous && !previous.rest && /^(?:,|，)$/u.test(previous.separator)
    const action = fileAction(followsComma
      ? { ...clause, text: clause.text.replace(/^(?:and\s+|以及|和|与)/iu, '') }
      : clause)
    if (action?.listContinuation) {
      if (followsComma) {
        previous.paths.push(...action.paths)
        previous.to = clause.to
        previous.separator = clause.separator
      } else previous = null
      continue
    }
    previous = action ? { ...action, from: clause.from, to: clause.to, separator: clause.separator } : null
    if (previous) actions.push(previous)
  }
  return { source, actions }
}

/** Routing may lift a whole-turn read-only filter for a fully scoped file-only
 * clause only if a separate definite write to another file was requested.
 * The actual protected paths are enforced by the runtime workspace guard. */
export function withoutScopedFileProhibitions(text) {
  const { source, actions } = explicitFileDirectives(text)
  const comparison = value => value.replaceAll('\\', '/').replace(/^\.\//u, '').toLowerCase()
  const protectedPaths = new Set(actions.filter(action => action.protection).flatMap(action => action.paths.map(comparison)))
  if (!actions.some(action => !action.protection && action.paths.some(file => !protectedPaths.has(comparison(file))))) return text
  const scoped = actions.filter(action => action.protection && action.complete && action.paths.length > 0)
  let result = source
  for (const action of scoped.toReversed()) {
    result = result.slice(0, action.from) + ' '.repeat(action.to - action.from) + result.slice(action.to)
  }
  return result
}
