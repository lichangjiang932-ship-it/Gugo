import { textTokens } from '../../shared/textTokenEstimate.js'

const FILE_MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'patch_file',
  'apply_patch',
  'delete_file',
])

const COMMAND_TOOLS = new Set(['bash_exec', 'run_command'])

const REPEATABLE_QUERY_TOOLS = new Set([
  'grep_code',
  'list_directory',
  'glob',
  'git_status',
  'git_diff',
])

function normalizeTargetPath(value) {
  const raw = String(value || '').trim().replaceAll('\\', '/')
  if (!raw) return ''
  return raw.replace(/^\.\//u, '').replace(/\/{2,}/gu, '/').toLowerCase()
}

function parseJsonSafe(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string') return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function parseCallArgs(call) {
  const raw = call?.function?.arguments ?? call?.arguments ?? call?.args ?? {}
  if (raw && typeof raw === 'object') return raw
  const parsed = parseJsonSafe(raw)
  return parsed && typeof parsed === 'object' ? parsed : {}
}

function extractToolCallName(call) {
  return String(call?.function?.name || call?.name || '').trim()
}

function isResultSuccess(parsed) {
  if (!parsed || typeof parsed !== 'object') return true
  if (parsed.ok === false) return false
  const exitCode = parsed.exitCode ?? parsed.exit_code
  if (Number.isInteger(exitCode) && exitCode !== 0) return false
  return true
}

function extractMutationPaths(name, args, parsedResult) {
  const paths = new Set()
  const add = (candidate) => {
    const normalized = normalizeTargetPath(candidate)
    if (normalized) paths.add(normalized)
  }
  if (args?.path) add(args.path)
  if (args?.file) add(args.file)
  if (name === 'apply_patch') {
    if (Array.isArray(args?.changes)) {
      for (const change of args.changes) add(change?.path || change?.file)
    }
    if (typeof args?.patch === 'string') {
      for (const match of args.patch.matchAll(/^\*\*\*\s+(?:Update|Add|Delete|Move to)(?:\s+File)?:\s*(.+)$/gmu)) {
        add(match[1])
      }
    }
  }
  if (parsedResult && typeof parsedResult === 'object') {
    add(parsedResult.path)
    if (Array.isArray(parsedResult.changedPaths)) {
      for (const entry of parsedResult.changedPaths) add(entry)
    }
    if (Array.isArray(parsedResult.changes)) {
      for (const entry of parsedResult.changes) {
        add(entry?.path)
        add(entry?.movedFrom)
      }
    }
  }
  return [...paths]
}

function extractReadRange(args, parsedResult) {
  const rawOffset = Number(args?.offset ?? parsedResult?.offset)
  const rawLimit = Number(args?.limit ?? parsedResult?.returnedLines)
  const hasOffset = Number.isFinite(rawOffset) && rawOffset > 0
  const hasLimit = Number.isFinite(rawLimit) && rawLimit > 0
  if (!hasOffset && !hasLimit) {
    return { full: true, start: 1, end: Number.POSITIVE_INFINITY }
  }
  const start = hasOffset ? Math.floor(rawOffset) : 1
  const end = hasLimit ? start + Math.floor(rawLimit) - 1 : Number.POSITIVE_INFINITY
  const totalLines = Number(parsedResult?.totalLines)
  const full = start <= 1 && (!hasLimit || (Number.isFinite(totalLines) && end >= totalLines))
  return { full, start, end }
}

function rangeCovers(later, earlier) {
  if (!later || !earlier) return false
  if (later.full) return true
  if (earlier.full) return false
  return later.start <= earlier.start && later.end >= earlier.end
}

function commandSignature(args, parsedResult) {
  const command = String(args?.command || args?.cmd || parsedResult?.command || '').trim()
  if (!command) return ''
  const cwd = normalizeTargetPath(args?.cwd || parsedResult?.cwd || '')
  return `${cwd}\0${command}`
}

function stableQuerySignature(name, args) {
  const keys = Object.keys(args || {}).sort()
  const normalized = {}
  for (const key of keys) {
    const val = args[key]
    normalized[key] = typeof val === 'string' && (key === 'path' || key === 'cwd' || key === 'directory')
      ? normalizeTargetPath(val)
      : val
  }
  return `${name}\0${JSON.stringify(normalized)}`
}

export function findLatestToolBatchIds(messages = []) {
  const latestBatch = (Array.isArray(messages) ? messages : [])
    .findLast((message) => message?.role === 'assistant' && message.tool_calls?.length)
  return new Set((latestBatch?.tool_calls || []).map((call) => call?.id).filter(Boolean))
}

/**
 * Collapse older tool results that have been semantically superseded by a later
 * tool call in the same conversation (stale file reads after a later read or
 * mutation of the same file, repeated identical shell runs, or repeated
 * identical discovery queries). Preserves exact tool-call pairing and never
 * touches the latest assistant tool batch or already-compacted outputs.
 */
export function collapseSupersededToolResults(messages = [], {
  protectedToolCallIds = null,
  compactContent,
} = {}) {
  const source = Array.isArray(messages) ? messages : []
  if (!source.length || typeof compactContent !== 'function') {
    return { messages: source, compactedCount: 0, supersededIndexes: [] }
  }
  const protectedIds = protectedToolCallIds instanceof Set
    ? protectedToolCallIds
    : findLatestToolBatchIds(source)

  const callsById = new Map()
  const toolEntries = []

  for (let index = 0; index < source.length; index += 1) {
    const message = source[index]
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (call?.id) {
          callsById.set(call.id, { name: extractToolCallName(call), args: parseCallArgs(call) })
        }
      }
      continue
    }
    if (message?.role !== 'tool') continue
    const call = callsById.get(message.tool_call_id)
    const name = String(message.name || call?.name || '').trim()
    const args = call?.args || {}
    const parsed = parseJsonSafe(message.content)
    toolEntries.push({ index, message, name, args, parsed })
  }

  // Track latest superseding events from newest to oldest.
  const latestMutationByPath = new Map()
  const laterReadsByPath = new Map()
  const latestCommandSeen = new Set()
  const latestQuerySeen = new Set()
  const supersededReasons = new Map()

  for (let pos = toolEntries.length - 1; pos >= 0; pos -= 1) {
    const entry = toolEntries[pos]
    const { index, message, name, args, parsed } = entry
    const alreadyCompacted = Boolean(parsed && typeof parsed === 'object' && parsed.contextCompacted === true)
    const isProtected = protectedIds.has(message.tool_call_id)
    const succeeded = isResultSuccess(parsed)

    if (FILE_MUTATION_TOOLS.has(name) && succeeded) {
      for (const target of extractMutationPaths(name, args, parsed)) {
        if (!latestMutationByPath.has(target)) latestMutationByPath.set(target, index)
      }
      continue
    }

    if (name === 'read_file') {
      const target = normalizeTargetPath(args?.path || parsed?.path)
      if (target) {
        const range = extractReadRange(args, parsed)
        if (!isProtected && !alreadyCompacted) {
          if (latestMutationByPath.has(target)) {
            supersededReasons.set(index, 'later_file_mutation')
          } else {
            const laterRanges = laterReadsByPath.get(target) || []
            if (laterRanges.some((later) => rangeCovers(later, range))) {
              supersededReasons.set(index, 'later_read_file')
            }
          }
        }
        if (succeeded) {
          const list = laterReadsByPath.get(target) || []
          list.push(range)
          laterReadsByPath.set(target, list)
        }
      }
      continue
    }

    if (COMMAND_TOOLS.has(name)) {
      const sig = commandSignature(args, parsed)
      if (sig) {
        if (latestCommandSeen.has(sig) && !isProtected && !alreadyCompacted) {
          supersededReasons.set(index, 'later_command_run')
        }
        latestCommandSeen.add(sig)
      }
      continue
    }

    if (REPEATABLE_QUERY_TOOLS.has(name)) {
      const sig = stableQuerySignature(name, args)
      if (latestQuerySeen.has(sig) && !isProtected && !alreadyCompacted) {
        supersededReasons.set(index, 'later_identical_query')
      }
      if (succeeded) latestQuerySeen.add(sig)
    }
  }

  if (supersededReasons.size === 0) {
    return { messages: source, compactedCount: 0, supersededIndexes: [] }
  }

  const output = source.slice()
  const supersededIndexes = []
  let compactedCount = 0

  for (const [index, reason] of supersededReasons.entries()) {
    const message = source[index]
    const originalTokens = 6 + textTokens(message.content)
    const compactedContent = compactContent(message.content, {
      supersededBy: reason,
      note: `Earlier tool output was superseded (${reason}). Use the newer result or re-read if needed.`,
    })
    const compactedTokens = 6 + textTokens(compactedContent)
    if (compactedTokens >= originalTokens) continue
    output[index] = { ...message, content: compactedContent }
    compactedCount += 1
    supersededIndexes.push(index)
  }

  return {
    messages: compactedCount > 0 ? output : source,
    compactedCount,
    supersededIndexes,
  }
}
