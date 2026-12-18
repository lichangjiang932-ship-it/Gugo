import { checklistUpdate, TODO_LIMIT } from '../../shared/taskChecklist.js'
import { inheritedCompactionDirections } from './contextCompactionDirections.js'

const COMMAND_EXECUTION_TOOL_NAMES = new Set(['bash_exec', 'run_command'])
const FILE_MUTATION_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'multi_edit',
  'patch_file',
  'apply_patch',
  'delete_file',
])
const MAX_SUMMARY_CHARS = 240_000
const MAX_DIAGNOSTIC_TAIL_CHARS = 280
const MAX_FAILED_DIAGNOSTICS = 12

function textOf(message) {
  if (typeof message?.content === 'string') return message.content
  if (Array.isArray(message?.content)) {
    return message.content.map((part) => part?.text || (part?.type === 'image_url' ? '[image]' : '')).join(' ')
  }
  return ''
}

function parseToolArgs(call) {
  const value = call?.function?.arguments ?? call?.arguments ?? call?.args ?? {}
  if (value && typeof value === 'object') return value
  try {
    return JSON.parse(value || '{}')
  } catch {
    return {}
  }
}

function toolName(call) {
  return String(call?.function?.name || call?.name || '').trim()
}

function parseToolResult(message) {
  const content = textOf(message)
  try {
    return JSON.parse(content)
  } catch {
    return { text: content }
  }
}

function addPath(paths, value) {
  const target = String(value || '').trim()
  if (target) paths.add(target)
}

function tailExcerpt(value, maxChars = MAX_DIAGNOSTIC_TAIL_CHARS) {
  const text = String(value || '').trim()
  if (!text) return ''
  return text.length > maxChars ? `…${text.slice(-maxChars)}` : text
}

function collectCompactionToolResultPaths(result, files, modifiedFiles = null) {
  if (!result || typeof result !== 'object') return
  for (const field of ['path', 'localPath', 'outputPath', 'fullPath', 'filename']) {
    if (typeof result[field] === 'string') {
      addPath(files, result[field])
      if (modifiedFiles) addPath(modifiedFiles, result[field])
    }
  }
  for (const listField of ['files', 'changedPaths', 'verifiedOutputs']) {
    if (!Array.isArray(result[listField])) continue
    for (const item of result[listField]) {
      const target = item?.path || item
      addPath(files, target)
      if (modifiedFiles && listField === 'changedPaths') addPath(modifiedFiles, target)
    }
  }
  if (Array.isArray(result.changes)) {
    for (const change of result.changes) {
      addPath(files, change?.path)
      addPath(files, change?.movedTo)
      if (modifiedFiles) addPath(modifiedFiles, change?.path)
      if (modifiedFiles) addPath(modifiedFiles, change?.movedTo)
    }
  }
  if (Array.isArray(result.artifacts)) {
    for (const artifact of result.artifacts) {
      addPath(files, artifact?.localPath || artifact?.outputPath || artifact?.path || artifact?.filename)
    }
  }
}

function rememberRead(reads, args, result) {
  const target = String(result.path || args.path || '').trim()
  if (!target) return
  const measured = Number.isSafeInteger(result.offset) && Number.isSafeInteger(result.returnedLines)
  const start = measured ? result.offset + 1 : Number(args.offset)
  const count = measured ? result.returnedLines : Number(args.limit)
  if (!reads.has(target)) reads.set(target, new Set())
  if (Number.isFinite(start) && start > 0) {
    reads.get(target).add(count > 0 ? `L${start}-L${start + count - 1}` : `from L${start}`)
  }
}

function collectPriorOutcomeFiles(message, files, priorOutcomes) {
  if (message?.role !== 'system') return
  const text = textOf(message)
  if (!text.startsWith('[PRIOR TURN OUTCOME]')) return
  const jsonLine = text.split(/\r?\n/, 3)[1]
  try {
    const parsed = JSON.parse(jsonLine || '{}')
    for (const list of [parsed.verifiedLocalFiles, parsed.retainedLocalFiles]) {
      if (!Array.isArray(list)) continue
      for (const item of list) addPath(files, item?.path || item?.filename)
    }
    const detail = [parsed.state, parsed.error?.incompleteReason || parsed.error?.code, parsed.error?.message]
      .filter(Boolean).join(': ')
    if (detail) priorOutcomes.push(detail.slice(0, 300))
  } catch { /* ignore malformed legacy marker */ }
}

function normalizeTodoItems(items) {
  if (!Array.isArray(items)) return []
  return items
    .map((item) => ({
      content: String(item?.content || '').trim().slice(0, 240),
      status: String(item?.status || 'pending').trim(),
    }))
    .filter((item) => item.content)
    .slice(0, TODO_LIMIT)
}

function normalizeActiveState(activeState) {
  if (!activeState || typeof activeState !== 'object') return null
  const pendingMutations = Array.isArray(activeState.pendingMutations)
    ? activeState.pendingMutations.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 24)
    : []
  const pendingDeletions = Array.isArray(activeState.pendingDeletions)
    ? activeState.pendingDeletions.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 24)
    : []
  const repairRequired = typeof activeState.repairRequired === 'string'
    ? activeState.repairRequired.trim().slice(0, 400)
    : ''
  // An explicit empty list supersedes older manage_todos receipts, including
  // when a steering message replaced the previous task.
  const todos = Array.isArray(activeState.todos) ? normalizeTodoItems(activeState.todos) : null
  const work = activeState.work
  const progress = work?.toolResults ? {
    next: work.next, ...(work.delegation ? { delegation: work.delegation } : {}),
    remainingTargets: work.remainingTargets, missing: work.missing?.slice(0, 3),
    changed: work.changed?.slice(-3), checksPassed: work.checksPassed?.slice(-3), pendingChecks: work.pendingChecks,
    openItems: work.openItems, tests: work.impact?.tests?.slice(0, 3),
    dependentTests: work.impact?.dependentTests?.slice(0, 3), impactPartial: work.impact?.partial,
  } : null
  if (!pendingMutations.length && !pendingDeletions.length && !repairRequired && !todos && !progress) return null
  return { pendingMutations, pendingDeletions, repairRequired, todos, progress }
}

function formatReadEntry(path, rangeLabel) {
  return rangeLabel ? `${path} (${rangeLabel})` : path
}

export function extractCompactionState(messages = [], activeState = null) {
  const userMessages = []
  const assistantProgress = []
  const files = new Set()
  const modifiedFiles = new Set()
  const readRangesByPath = new Map()
  const commands = []
  const commandsByToolCallId = new Map()
  const toolResults = []
  const failedDiagnostics = []
  const priorOutcomes = []
  const pending = new Map()
  let latestTodos = []

  for (const message of messages) {
    collectPriorOutcomeFiles(message, files, priorOutcomes)
    if (message?.role === 'user') {
      const content = textOf(message)
      if (content) userMessages.push(content)
    }
    if (message?.role === 'assistant') {
      userMessages.push(...inheritedCompactionDirections(message))
      const content = textOf(message)
      if (content) assistantProgress.push(content)
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const name = toolName(call)
        const args = parseToolArgs(call)
        if (call?.id) pending.set(call.id, { id: call.id, name, args })
        if (['write_file', 'edit_file', 'read_file', 'patch_file', 'delete_file'].includes(name)) {
          addPath(files, args.path)
        }
        // Proposals are useful references but become work only after a receipt.
        if (name === 'apply_patch') {
          for (const change of Array.isArray(args.changes) ? args.changes : []) addPath(files, change.path || change.file)
          if (typeof args.patch === 'string') {
            for (const match of args.patch.matchAll(/^\*\*\*\s+(?:Update|Add|Delete|Move to)(?:\s+File)?:\s*(.+)$/gmu)) addPath(files, match[1])
          }
        }
        if (COMMAND_EXECUTION_TOOL_NAMES.has(name)) {
          const command = { command: String(args.command || args.cmd || ''), exitCode: null }
          commands.push(command)
          if (call?.id) commandsByToolCallId.set(call.id, command)
        }
      }
    }
    if (message?.role === 'tool') {
      const result = parseToolResult(message)
      const call = pending.get(message.tool_call_id)
      const name = message.name || call?.name || 'tool'
      const exitCode = result?.exitCode ?? result?.exit_code ?? result?.statusCode ?? null
      if (COMMAND_EXECUTION_TOOL_NAMES.has(name)) {
        const command = commandsByToolCallId.get(message.tool_call_id)
        if (command) command.exitCode = exitCode
      }
      const failed = result?.ok === false || (Number.isInteger(exitCode) && exitCode !== 0)
      const executed = !failed && result?.ok === true && result.executed !== false && !result.denied
        && !result.dryRun && !result.dry_run && !result.cancelled && !result.interrupted
      if (executed && name === 'manage_todos') {
        const update = checklistUpdate(result, call?.args)
        if (update) latestTodos = normalizeTodoItems(update)
      }
      if (executed && name === 'read_file') rememberRead(readRangesByPath, call?.args || {}, result)
      const changed = executed && FILE_MUTATION_TOOL_NAMES.has(name) && result.changed !== false
        && (!Array.isArray(result.changedAbsolutePaths) || result.changedAbsolutePaths.length > 0)
      collectCompactionToolResultPaths(result, files, changed ? modifiedFiles : null)
      toolResults.push({ name, ok: executed ? true : failed ? false : null, exitCode })
      if (failed) {
        const target = String(
          call?.args?.command || call?.args?.cmd || call?.args?.path || result?.command || result?.path || '',
        ).trim().slice(0, 180)
        const errorText = tailExcerpt(result?.error || result?.code || '', 220)
        const stderrTail = tailExcerpt(result?.stderrTail || result?.stderr || '')
        const stdoutTail = tailExcerpt(result?.stdoutTail || result?.stdout || '')
        const fullOutputPath = String(result?.fullOutputPath || result?.logPath || '').trim()
        failedDiagnostics.push({
          tool: name,
          ...(target ? { target } : {}),
          ...(exitCode != null ? { exitCode } : {}),
          ...(errorText ? { error: errorText } : {}),
          ...(stderrTail ? { stderrTail } : {}),
          ...(stdoutTail && stdoutTail !== stderrTail ? { stdoutTail } : {}),
          ...(fullOutputPath ? { fullOutputPath } : {}),
        })
      }
      if (message.tool_call_id) {
        pending.delete(message.tool_call_id)
        commandsByToolCallId.delete(message.tool_call_id)
      }
    }
  }

  const normalizedActive = normalizeActiveState(activeState)
  const todos = normalizedActive?.todos ?? latestTodos
  const readFiles = [...readRangesByPath.entries()].map(([target, ranges]) => (
    formatReadEntry(target, [...ranges].slice(0, 4).join(', '))
  ))

  return {
    userMessages,
    assistantProgress,
    files: [...files],
    modifiedFiles: [...modifiedFiles],
    readFiles,
    commands,
    toolResults,
    failedDiagnostics: failedDiagnostics.slice(-MAX_FAILED_DIAGNOSTICS),
    todos,
    ...(normalizedActive?.progress ? { progress: normalizedActive.progress } : {}),
    verificationDebt: normalizedActive
      ? {
          pendingMutations: normalizedActive.pendingMutations,
          pendingDeletions: normalizedActive.pendingDeletions,
          repairRequired: normalizedActive.repairRequired,
        }
      : { pendingMutations: [], pendingDeletions: [], repairRequired: '' },
    priorOutcomes,
    pendingToolCalls: [...pending.values()],
  }
}

function verbatimUserBlock(messages) {
  if (!messages.length) return '- No user text was present in the compacted range.'
  return messages.map((content, index) => [
    `<user-message index="${index + 1}">`,
    content,
    '</user-message>',
  ].join('\n')).join('\n\n')
}

function lineList(values, render, empty = '- None recorded.') {
  return values.length ? values.map((value, index) => `- ${render(value, index)}`).join('\n') : empty
}

function renderFilesSection(state, maxItems = 120) {
  const lines = []
  const listed = new Set()
  if (state.modifiedFiles.length) {
    lines.push('Modified / created / deleted:')
    for (const file of state.modifiedFiles.slice(-maxItems)) {
      lines.push(`- ${file}`)
      listed.add(file)
    }
  }
  if (state.readFiles.length) {
    lines.push('Inspected:')
    for (const entry of state.readFiles.slice(-maxItems)) {
      lines.push(`- ${entry}`)
      listed.add(entry.split(' (')[0])
    }
  }
  const otherFiles = state.files.filter((file) => !listed.has(file))
  if (otherFiles.length) {
    if (lines.length) lines.push('Other referenced paths:')
    for (const file of otherFiles.slice(-maxItems)) lines.push(`- ${file}`)
  }
  return lines.length ? lines.join('\n') : '- None recorded.'
}

function renderWorkingStateSection(state) {
  const lines = []
  if (state.progress) lines.push(`Turn progress at compaction (historical data): ${JSON.stringify(state.progress)}`)
  if (state.pendingToolCalls.length) {
    lines.push(`- ${state.pendingToolCalls.length} tool call(s) were still unresolved at the compaction boundary.`)
  } else {
    lines.push('- No unresolved tool call was detected in the compacted range.')
  }
  if (state.todos.length) {
    lines.push('Checklist (`manage_todos`):')
    for (const todo of state.todos) {
      lines.push(`- [${todo.status}] ${todo.content}`)
    }
  }
  const debt = state.verificationDebt
  if (debt?.pendingMutations?.length) {
    lines.push(`- Unverified mutations pending verification: ${debt.pendingMutations.join(', ')}`)
  }
  if (debt?.pendingDeletions?.length) {
    lines.push(`- Unverified deletions pending verification: ${debt.pendingDeletions.join(', ')}`)
  }
  if (debt?.repairRequired) {
    lines.push(`- Active verification repair requirement: ${debt.repairRequired}`)
  }
  return lines.join('\n')
}

function renderFailedDiagnosticLine(item) {
  const parts = [`${item.tool}${item.target ? `(${item.target})` : ''}`]
  if (item.exitCode != null) parts.push(`exit ${item.exitCode}`)
  if (item.error) parts.push(`error: ${item.error.replace(/\s+/g, ' ')}`)
  if (item.stderrTail) parts.push(`stderr: ${item.stderrTail.replace(/\s+/g, ' ')}`)
  if (item.stdoutTail) parts.push(`stdout: ${item.stdoutTail.replace(/\s+/g, ' ')}`)
  if (item.fullOutputPath) parts.push(`fullOutput: ${item.fullOutputPath}`)
  return parts.join(' | ')
}

function renderOpenWorkSection(state) {
  const lines = []
  for (const item of state.pendingToolCalls) {
    lines.push(`- ${item.name || 'unknown tool'} (${item.id}) still needs a matching result before continuing.`)
  }
  const openTodos = state.todos.filter((todo) => todo.status !== 'completed')
  for (const todo of openTodos) {
    lines.push(`- Todo [${todo.status}]: ${todo.content}`)
  }
  const debt = state.verificationDebt
  if (debt?.pendingMutations?.length) {
    lines.push(`- Verify mutated target(s) before declaring completion: ${debt.pendingMutations.join(', ')}`)
  }
  if (debt?.pendingDeletions?.length) {
    lines.push(`- Verify deleted target(s) before declaring completion: ${debt.pendingDeletions.join(', ')}`)
  }
  if (debt?.repairRequired) {
    lines.push(`- Resolve verification repair: ${debt.repairRequired}`)
  }
  for (const outcome of (state.priorOutcomes || []).slice(-4)) {
    lines.push(`- Prior turn outcome: ${outcome}`)
  }
  return lines.length ? lines.join('\n') : '- Resume from the recent tail and verify remaining user-visible work.'
}

export function structuredMechanicalSummary(messages, activeState = null) {
  const state = extractCompactionState(messages, activeState)
  const progress = state.assistantProgress.slice(-12)
  const commandOutcomeBlocks = [
    lineList(state.commands, (item) => `${item.command || '(empty command)'}${item.exitCode == null ? '' : ` (exit ${item.exitCode})`}`),
    lineList(state.toolResults.slice(-20), (item) => `${item.name}: ${item.ok == null ? 'unconfirmed' : item.ok ? 'ok' : 'failed'}${item.exitCode == null ? '' : `, exit ${item.exitCode}`}`),
  ]
  if (state.failedDiagnostics.length) {
    commandOutcomeBlocks.push(
      `Failed diagnostics:\n${lineList(state.failedDiagnostics.slice(-6), renderFailedDiagnosticLine)}`,
    )
  }
  const summary = [
    '# Compacted Session Context',
    '## 1. User direction (verbatim)',
    verbatimUserBlock(state.userMessages),
    '## 2. Objective and success criteria',
    state.userMessages.length ? '- Continue from the user directions above without weakening their constraints.' : '- No explicit objective was recoverable.',
    '## 3. Decisions and constraints',
    '- Canonical history remains authoritative; this is an outbound context view only.',
    '## 4. Completed work',
    lineList(progress, (value) => value.replace(/\s+/g, ' ').slice(0, 1200)),
    '## 5. Current working state',
    renderWorkingStateSection(state),
    '## 6. Files read or changed',
    renderFilesSection(state),
    '## 7. Commands and tool outcomes',
    commandOutcomeBlocks.join('\n'),
    '## 8. Open work, risks, and next actions',
    renderOpenWorkSection(state),
  ].join('\n\n')
  if (summary.length <= MAX_SUMMARY_CHARS) return summary

  const keptUsers = []
  let used = 0
  const firstUser = state.userMessages[0]
  if (firstUser && firstUser.length <= 12_000) {
    keptUsers.push(firstUser)
    used += firstUser.length
  }
  const recentUsers = []
  const startIndex = keptUsers.length > 0 ? 1 : 0
  for (let index = state.userMessages.length - 1; index >= startIndex; index -= 1) {
    const value = state.userMessages[index]
    if (used + value.length > 30_000 && (keptUsers.length + recentUsers.length) > 0) break
    recentUsers.unshift(value)
    used += value.length
  }
  keptUsers.push(...recentUsers)
  return [
    '# Compacted Session Context',
    '## 1. User direction (verbatim)',
    state.userMessages.length > keptUsers.length
      ? `- ${state.userMessages.length - keptUsers.length} older user message(s) remain verbatim in the canonical archive.\n\n${verbatimUserBlock(keptUsers)}`
      : verbatimUserBlock(keptUsers),
    '## 2. Objective and success criteria',
    '- Follow the preserved user direction and the canonical archive.',
    '## 3. Decisions and constraints',
    '- This outbound view was force-compacted because the first summary exceeded its hard size limit.',
    '## 4. Completed work',
    lineList(progress.slice(-5), (value) => value.replace(/\s+/g, ' ').slice(0, 800)),
    '## 5. Current working state',
    renderWorkingStateSection(state),
    '## 6. Files read or changed',
    renderFilesSection(state, 50),
    '## 7. Commands and tool outcomes',
    [
      lineList(state.commands.slice(-20), (item) => `${item.command || '(empty command)'}${item.exitCode == null ? '' : ` (exit ${item.exitCode})`}`),
      ...(state.failedDiagnostics.length
        ? [`Failed diagnostics:\n${lineList(state.failedDiagnostics.slice(-4), renderFailedDiagnosticLine)}`]
        : []),
    ].join('\n'),
    '## 8. Open work, risks, and next actions',
    renderOpenWorkSection(state),
  ].join('\n\n').slice(0, MAX_SUMMARY_CHARS)
}
