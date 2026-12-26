import { createHash } from 'node:crypto'
import { textTokens } from '../../shared/textTokenEstimate.js'

const FILE_MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'multi_edit',
  'patch_file',
  'apply_patch',
  'delete_file',
])

const COMMAND_TOOLS = new Set(['bash_exec', 'run_command'])

const REPEATABLE_QUERY_TOOLS = new Set([
  'grep_code',
  'find_symbol',
  'find_files',
  'list_imports',
  'list_directory',
  'glob',
  'git_status',
  'git_diff',
])

function normalizeTargetPath(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const windows = /^[a-z]:[\\/]|^\\\\/iu.test(raw) || (process.platform === 'win32' && !raw.startsWith('/'))
  const path = windows ? raw.replaceAll('\\', '/').toLowerCase() : raw
  return path.replace(/^\.\//u, '')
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

const INCOMPLETE_STATUSES = new Set([
  'cancelled', 'canceled', 'aborted', 'denied', 'interrupted', 'paused', 'incomplete',
  'running', 'pending', 'timeout', 'timed_out', 'expired', 'unknown',
])

// Rolling compaction, checkpoint summaries and retry accounting must agree on execution.
export function compactionToolOutcome(result, toolName) {
  const exitCode = result?.exitCode ?? result?.exit_code
    ?? (COMMAND_TOOLS.has(toolName) ? result?.statusCode : null) ?? null
  const status = String(result?.status ?? '').trim().toLowerCase()
  const failed = result?.ok === false || result?.isError === true || Boolean(result?.error)
    || status === 'failed' || status === 'error' || (Number.isInteger(exitCode) && exitCode !== 0)
  const executed = !failed && result?.ok === true && result.executed !== false
    && !result.dryRun && !result.dry_run && !result.denied && !result.deniedByUser && !result.policyDenied
    && !result.cancelled && !result.interrupted && !result.aborted && !result.timedOut
    && result.timeout !== true && !result.timed_out && !result.expired && !result.incomplete && !result.paused
    && !result.requiresUserVerification && !INCOMPLETE_STATUSES.has(status)
  return { exitCode, failed, executed }
}

function isResultSuccess(parsed, allowClipped = false, toolName) {
  if (parsed?.contextCompacted || (!allowClipped && (parsed?.truncated || parsed?._truncated))) return false
  return compactionToolOutcome(parsed, toolName).executed
}

function extractMutationPaths(name, args, parsedResult, legacyPaths) {
  // Canonical mutation receipts take precedence over proposed paths (including
  // approval edits). An empty change set also proves a no-op, even for patches
  // that list the unchanged file among written destinations.
  if (!legacyPaths && Array.isArray(parsedResult.changedAbsolutePaths)) {
    return parsedResult.changedAbsolutePaths.filter(value => typeof value === 'string' && value.trim())
      .map(normalizeTargetPath)
  }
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
        add(entry?.movedTo)
      }
    }
  }
  return [...paths]
}

// read_file uses zero-based offsets. A requested limit is not evidence of
// how much was actually returned (large slices can stop on a byte budget).
function extractReadRange(args, result) {
  if (typeof result.content !== 'string' || !result.content.length) return null
  const start = result.offset ?? args.offset ?? 0
  let lines = 1
  for (let i = result.content.indexOf('\n'); i >= 0; i = result.content.indexOf('\n', i + 1)) lines++
  const length = result.returnedLines ?? lines
  if (!Number.isSafeInteger(start) || start < 0 || length !== lines || !Number.isSafeInteger(start + length)) return null
  return { start, end: start + length }
}

// Coalesce adjacent or overlapping windows, but only within the same file
// version. Legacy full reads may replace full reads, never partial slices.
function recordCoverage(windows, range) {
  let { start, end } = range
  if (windows.some(item => item.start <= start && item.end >= end)) return true
  for (let i = windows.length - 1; i >= 0; i--) {
    const other = windows[i]
    if (other.end < start || other.start > end) continue
    start = Math.min(start, other.start)
    end = Math.max(end, other.end)
    windows.splice(i, 1)
  }
  windows.push({ start, end })
  return false
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

// The proposed arguments alone cannot establish what an approval actually wrote.
function fileCopyKey(receipt) {
  if (!isResultSuccess(receipt) || receipt.error || receipt.largeFileSlice || receipt.hasMore
    || !receipt.path || !receipt.scope || !/^[a-f0-9]{64}$/u.test(receipt.sha256)) return null
  return JSON.stringify([receipt.scope, receipt.path, receipt.sha256])
}

function projectedWriteBody(args, receipt, read, older) {
  const text = args.content
  if (typeof text !== 'string' || text.length < 2048 || digest(text) !== receipt.sha256) return null
  if (read === text) return '[Identical contents retained in the later read_file result for this version.]'
  // Retain the two most recent batches in full unless there is an exact copy.
  // Do not treat an excerpt as current source for a later edit.
  if (!older || text.length < 4800 || receipt.changed !== true || receipt.bytes !== Buffer.byteLength(text)
    || receipt.diagnostics?.length || receipt.formatValidationCode) return null
  const note = '[Historical write excerpt, ' + receipt.bytes + ' bytes. Use read_file for current source.]'
  return text.slice(0, 640) + '\n' + note + '\n' + text.slice(-960)
}

export function projectConfirmedFileCopies(messages) {
  const start = messages.findLastIndex(message => message?.role === 'user')
  if (start < 0 || !messages.some((message, i) => i > start && message?.name === 'write_file')) return messages
  const reads = new Map()
  let batches = 0
  let projected = messages
  for (let i = messages.length - 1; i > start; i--) {
    const message = messages[i]
    if (message?.providerReplay) return messages
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls) || !message.tool_calls.length) continue
    batches++
    let calls = message.tool_calls
    for (const [j, call] of message.tool_calls.entries()) {
      const name = call?.function?.name
      if (name !== 'write_file' && name !== 'read_file') continue
      const result = messages[i + 1 + j]
      if (!call.id || result?.role !== 'tool' || result.name !== name || result.tool_call_id !== call.id) continue
      const receipt = parseJsonSafe(result.content)
      const key = fileCopyKey(receipt)
      if (!key) continue
      const args = parseCallArgs(call)
      if (!args.path || args.dryRun || args.dry_run) continue
      if (name === 'read_file') {
        const range = extractReadRange(args, receipt)
        if (range?.start === 0 && range.end === receipt.totalLines && receipt.content.length >= 2048) {
          reads.set(key, { content: receipt.content, index: i })
        }
        continue
      }
      const read = reads.get(key)
      const content = projectedWriteBody(args, receipt, read?.index > i ? read.content : null, batches > 2)
      if (!content) continue
      const compact = { ...args, content }
      if (calls === message.tool_calls) calls = calls.slice()
      calls[j] = { ...call, function: { ...call.function, arguments: JSON.stringify(compact) } }
    }
    if (calls === message.tool_calls) continue
    if (projected === messages) projected = messages.slice()
    projected[i] = { ...message, tool_calls: calls }
  }
  return projected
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

// A clipped read never proves coverage of the file. Only the exact same
// delivered page (including its cursor and receipt metadata) is redundant.
function clippedPageIdentity({ message, parsed, args }) {
  if (!parsed?._truncated || !parsed.truncated || !parsed.hasMore || !parsed.scope || !parsed.path
    || parsed.error || !isResultSuccess(parsed, true) || args.dryRun || args.dry_run
    || !/^[a-f0-9]{64}$/u.test(parsed.sha256) || typeof message.content !== 'string') return null
  const range = extractReadRange(args, parsed)
  if (!range || range.end !== parsed.nextOffset) return null
  return digest(message.content)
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
  restoreLegacyFullReads = false,
  legacyPaths = false,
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
  const clippedPages = new Set()
  const allowPageReuse = !legacyPaths && !source.some(message => message?.providerReplay)
  const changedPaths = new Set()
  const mutationKey = (scope, target) => legacyPaths ? target : JSON.stringify([scope, target])
  const laterReadsByPath = new Map()
  const latestCommandSeen = new Set()
  const latestQuerySeen = new Set()
  const supersededReasons = new Map()

  for (let pos = toolEntries.length - 1; pos >= 0; pos -= 1) {
    const entry = toolEntries[pos]
    const { index, message, name, args, parsed } = entry
    const alreadyCompacted = Boolean(parsed && typeof parsed === 'object' && parsed.contextCompacted === true)
    const isProtected = protectedIds.has(message.tool_call_id)
    const succeeded = isResultSuccess(parsed, false, name) && !args?.dryRun && !args?.dry_run

    if (FILE_MUTATION_TOOLS.has(name) && succeeded && parsed.changed !== false) {
      if (!legacyPaths && parsed.error) continue
      for (const target of extractMutationPaths(name, args, parsed, legacyPaths)) {
        changedPaths.add(mutationKey(parsed.scope, target))
      }
      continue
    }

    if (name === 'read_file') {
      if (!succeeded) {
        const page = allowPageReuse && clippedPageIdentity(entry)
        if (page && !isProtected && clippedPages.has(page)) supersededReasons.set(index, 'later_identical_page')
        if (page) clippedPages.add(page)
        continue
      }
      const target = normalizeTargetPath(parsed.absolutePath || parsed.path || args.path)
      if (!target) continue
      if (changedPaths.has(mutationKey(parsed.scope, target))
        || (parsed.absolutePath && changedPaths.has(mutationKey(undefined, target)))) {
        if (!isProtected) supersededReasons.set(index, 'later_file_mutation')
        continue
      }
      const range = extractReadRange(args, parsed)
      if (!range) continue
      // Pre-versioned requests grouped full reads by path even across file
      // versions. Only checkpoint recovery can request that historical view.
      const legacyFull = (restoreLegacyFullReads || (!parsed.sha256 && parsed.returnedLines == null))
        && !parsed.hasMore && !parsed.largeFileSlice && !args.limit && range.start === 0
        && (parsed.totalLines == null || parsed.totalLines <= range.end)
      const identity = legacyFull ? 'legacy-full'
        : typeof parsed.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(parsed.sha256)
          ? parsed.sha256 : [range.start, range.end, digest(parsed.content)]
      if (legacyFull) range.end = Infinity
      const key = JSON.stringify([parsed.scope, target, identity])
      const windows = laterReadsByPath.get(key) || []
      if (recordCoverage(windows, range) && !isProtected) supersededReasons.set(index, 'later_read_file')
      laterReadsByPath.set(key, windows)
      continue
    }

    if (COMMAND_TOOLS.has(name)) {
      const sig = commandSignature(args, parsed)
      if (sig) {
        if (latestCommandSeen.has(sig) && !isProtected && !alreadyCompacted) {
          supersededReasons.set(index, 'later_command_run')
        }
        if (succeeded) latestCommandSeen.add(sig)
      }
      continue
    }

    if (REPEATABLE_QUERY_TOOLS.has(name) && succeeded) {
      const sig = stableQuerySignature(name, args) + '\0' + digest(JSON.stringify(parsed))
      if (latestQuerySeen.has(sig) && !isProtected && !alreadyCompacted) {
        supersededReasons.set(index, 'later_identical_query')
      }
      latestQuerySeen.add(sig)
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
    }, message.name)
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
