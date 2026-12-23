import { createHash } from 'node:crypto'
import { normalizeMutationTarget, targetIsWithinDirectory, targetsMatch, isLocalMutationCall } from './heuristics/mutationClassification.js'
import fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../../utils/toolSchemaMetadata.js'
import { getToolMetadata } from '../../utils/toolSchemaCatalog.js'
import { isCommandExecutionTool } from './heuristics/htmlArtifactInput.js'
import { isTaskVerificationCommand } from './taskVerificationCheckScope.js'

const MAX_TARGETS = 512

function boundedTargets(values) {
  const targets = [...new Set(values)]
  if (targets.length > MAX_TARGETS || targets.some((value) => value.length > 4096)) {
    throw Object.assign(new RangeError('Requested-file contract exceeds its evidence storage limits.'), {
      code: 'REQUESTED_MUTATION_CONTRACT_LIMIT', retryable: false,
    })
  }
  return targets
}

function uniquePaths(values, scope) {
  const output = []
  for (const path of boundedTargets(values.map(value => normalizeMutationTarget(value)).filter(Boolean))) {
    if (!output.some(candidate => targetsMatch(path, candidate, scope))) output.push(path)
  }
  return output
}

function fileDirectivePaths(text, scope, workspaceOutput = () => true) {
  const { actions } = explicitFileDirectives(text)
  const protectedPaths = uniquePaths(actions.filter(action => action.protection).flatMap(action => action.paths), scope)
  let writes = []
  let exclusive = false
  for (const action of actions) {
    if (action.protection) continue
    const requested = uniquePaths(action.paths, scope).filter(path => workspaceOutput(path, action))
    if (!requested.length) continue
    if (action.exclusive) {
      writes = requested.map(target => writes.find(path => targetsMatch(target, path, scope)) || target)
      exclusive = true
    } else writes = uniquePaths([...writes, ...requested], scope)
  }
  return {
    writes: writes.filter(path => !protectedPaths.some(target => targetsMatch(path, target, scope))),
    protectedPaths,
    exclusive,
  }
}

/** Only a direct file-list operand of a user's write order is an obligation. */
export function requestedFileMutations(text) {
  return fileDirectivePaths(text, {}).writes
}

function contractHash(text, scope) {
  return createHash('sha256').update(JSON.stringify([
    scope?.userId, scope?.sessionId, scope?.jobId, scope?.projectDirectory, String(text || ''),
  ])).digest('hex')
}

function validPaths(values) {
  return Array.isArray(values) && values.length <= MAX_TARGETS
    && values.every((value) => typeof value === 'string'
      && value.length > 0 && value.length <= 4096 && !value.includes('\0')
      && normalizeMutationTarget(value) === value)
}

function restoredFileState(restored, hash, scope, initial, enabled) {
  if (restored?.sourceHash !== hash) return {
    required: enabled ? initial.writes : [], observed: new Set(),
    protectedPaths: initial.protectedPaths, exclusive: enabled && initial.exclusive,
  }
  if (restored.version !== 1 || !validPaths(restored.required) || !validPaths(restored.observed)
    || (restored.protectedPaths !== undefined && !validPaths(restored.protectedPaths))
    || (restored.exclusive !== undefined && typeof restored.exclusive !== 'boolean')
    || restored.observed.some((value) => !restored.required.includes(value))) {
    throw Object.assign(new TypeError('Requested-file evidence checkpoint is invalid.'), {
      code: 'REQUESTED_MUTATION_CONTRACT_INVALID', retryable: false,
    })
  }
  // Legacy checkpoints did not represent explicit exclusions as their own
  // state. Rebuild that part from the authenticated prompt, never a tool log.
  const protectedPaths = restored.protectedPaths ?? initial.protectedPaths
  const required = enabled ? uniquePaths(restored.required.filter(path =>
    !protectedPaths.some(target => targetsMatch(path, target, scope))), scope) : []
  const observed = new Set(required.filter(path => restored.observed.includes(path)))
  return { required, observed, protectedPaths, exclusive: enabled && (restored.exclusive ?? initial.exclusive) }
}

/** Host-owned required-file evidence and explicit exclusions, scoped to a
 * user/session/job/root. Neither comes from a model-supplied tool result. */
export function createRequestedMutationContract({
  text = '', scope = {}, enabled = false, enforceScope = enabled, restored = null, workspaceOutput = () => true,
} = {}) {
  const hash = contractHash(text, scope)
  const directives = value => fileDirectivePaths(value, scope, workspaceOutput)
  const initial = enabled || enforceScope ? directives(text) : { writes: [], protectedPaths: [], exclusive: false }
  const state = restoredFileState(enabled || enforceScope ? restored : null, hash, scope, initial, enabled)
  let { required, observed, protectedPaths, exclusive } = state
  const validate = createRequestedMutationGuard({
    scope, current: () => ({ protectedPaths, exclusive, required }),
  })
  return Object.freeze({
    get requiresConcreteMutationEvidence() { return Boolean(scope.projectDirectory) && exclusive && required.length === 1 },
    missing: () => required.filter((value) => !observed.has(value)),
    satisfied: () => required.every((value) => observed.has(value)),
    validate,
    retargetApprovedWrite(original, approved) {
      if (!original || !approved || exclusive || targetsMatch(original, approved, scope)) return
      if (protectedPaths.some(path => targetsMatch(path, approved, scope))) return
      // A changed destination supersedes one pending operand. It does not
      // certify the new file, or collapse two distinct requested outputs.
      const index = required.findIndex(path => targetsMatch(path, original, scope))
      if (index < 0 || observed.has(required[index]) || required.some(path => targetsMatch(path, approved, scope))) return
      const target = normalizeMutationTarget(approved)
      if (target) required[index] = target
    },
    record(paths) {
      let matched = false
      for (const target of required) {
        if ((paths || []).some((candidate) => targetsMatch(candidate, target, scope))) {
          observed.add(target)
          matched = true
        }
      }
      return matched
    },
    invalidateDeleted(path) {
      for (const target of observed) {
        if (targetsMatch(target, path, scope) || targetIsWithinDirectory(target, path, scope)) {
          observed.delete(target)
        }
      }
    },
    steer(content) {
      if (!enabled && !enforceScope) return
      const update = directives(content)
      // Only a new user's explicit write order can retire an older exclusion.
      // Positive and negative directions in the same message fail closed.
      protectedPaths = uniquePaths([
        ...protectedPaths.filter(path => !update.writes.some(target => targetsMatch(path, target, scope))),
        ...update.protectedPaths,
      ], scope)
      if (!enabled) return
      if (update.exclusive && update.writes.length) exclusive = true
      required = (update.exclusive && update.writes.length
        ? update.writes
        : uniquePaths([...required, ...update.writes], scope))
        .filter(path => !protectedPaths.some(target => targetsMatch(path, target, scope)))
      for (const target of observed) {
        if (!required.includes(target)
          || update.writes.some((path) => targetsMatch(path, target, scope))) observed.delete(target)
      }
    },
    snapshot: () => ({
      version: 1, sourceHash: hash, required: [...required], observed: [...observed],
      protectedPaths: [...protectedPaths], exclusive,
    }),
  })
}

const FILE_TOOL_NAMES = new Set(BUILTIN_FILE_EDIT_TOOL_NAMES)
const WORKSPACE_DELEGATION = new Set(['Agent', 'git_rollback', 'rewind_files'])
const PATCH_FILE_NAMES = new Set(['apply_patch', 'patch_file'])

function workspacePath(raw, root) {
  if (typeof raw !== 'string' || !raw.trim() || !root) return null
  return path.resolve(root, raw.replaceAll('\\', '/'))
}

function canonicalFile(raw, root) {
  const resolved = workspacePath(raw, root)
  if (!resolved) return null
  const below = path.relative(root, resolved)
  if (!below.startsWith('..') && !path.isAbsolute(below)) {
    try { return fs.realpathSync.native(resolved) } catch { /* new or inaccessible target */ }
    try { return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved)) } catch { /* not resolved */ }
  }
  return resolved
}

function sameFile(a, b, root) {
  const left = canonicalFile(a, root)
  const right = canonicalFile(b, root)
  if (!left || !right) return false
  const same = (x, y) => path.relative(x, y) === ''
  // A path-spelled prohibition covers both its direct and resolved spelling.
  return same(workspacePath(a, root), workspacePath(b, root)) || same(left, right)
}

function proposedFileWrites(name, args) {
  const paths = [args.path, args.file_path, args.filePath]
  for (const edit of Array.isArray(args.edits) ? args.edits : []) {
    paths.push(edit?.path, edit?.file_path, edit?.filePath)
  }
  if (PATCH_FILE_NAMES.has(name)) {
    const patch = String(args.patch || args.diff || '')
    for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): +(.+)\r?$/gmu)) {
      paths.push(match[1])
    }
  }
  return [...new Set(paths.filter(value => typeof value === 'string' && value.trim()))]
}

function uncertainWorkspaceWrite(name, args, scope) {
  const meta = getToolMetadata(name, { args, userId: scope.userId })
  if (meta.isReadOnly === true && !args.expected_outputs?.length) return false
  if (name === 'run_project_check') return typeof args.command === 'string' || args.expected_outputs?.length > 0
  if (name === 'run_test' || isCommandExecutionTool({ name, args })) {
    // Treat only already-recognized check invocations as verification here.
    // The regular host/tool policy still authorizes their executable content.
    return args.expected_outputs?.length > 0 || !isTaskVerificationCommand(args.command)
  }
  return WORKSPACE_DELEGATION.has(name) || meta.riskClass === 'write_local' || meta.riskClass === 'exec'
    || isLocalMutationCall({ name, args }, scope)
}

function scopeDenied(rejectedPaths = [], locale = 'zh') {
  return {
    ok: false, denied: true, policyDenied: true, executed: false, retryable: false,
    code: 'requested_file_scope_violation',
    rejectedPaths,
    error: locale === 'en'
      ? 'This call cannot be proven to respect the user’s explicit file restrictions; it did not execute.'
      : '无法确认此调用遵守用户明确指定的文件限制，未执行。',
    hint: locale === 'en'
      ? 'Use a scoped file-edit tool for the allowed path and preserve explicitly excluded files.'
      : '请用指定路径的文件工具修改允许的文件，保留明确排除的文件。',
  }
}

/** Applies only to explicit path restrictions, not general intent routing,
 * before execution (including revalidating the effective approved arguments). */
export function createRequestedMutationGuard({ scope, current }) {
  return (name, args = {}, locale = 'zh') => {
    const { protectedPaths, exclusive, required } = current()
    if (!protectedPaths.length && !exclusive) return null
    if (!FILE_TOOL_NAMES.has(name)) return uncertainWorkspaceWrite(name, args, scope) ? scopeDenied([], locale) : null
    if (PATCH_FILE_NAMES.has(name) && args.dry_run === true) return null
    if (!scope.projectDirectory) return scopeDenied([], locale)
    const paths = proposedFileWrites(name, args)
    const same = (left, right) => sameFile(left, right, scope.projectDirectory)
    const rejected = paths.filter(path => protectedPaths.some(target => same(path, target))
      || (exclusive && !required.some(target => same(path, target))))
    return paths.length && !rejected.length ? null : scopeDenied(rejected, locale)
  }
}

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
