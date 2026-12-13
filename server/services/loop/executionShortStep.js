import path from 'node:path'
import { normalizeEditExistingPaths, validEditExistingPaths } from '../../../shared/existingFileEditScope.js'
import { currentExistingFileEditBinding } from '../../core/existingFileEditPolicy.js'
import { directFileMaintenanceTarget } from '../../utils/executionIntent.js'
import { isInside } from '../localFileGrantIdentity.js'
import { toolNameFromSpec } from '../toolLoopHeuristics.js'
import { parseToolResultMessage } from './heuristics/capabilityChecks.js'
import { targetsMatch } from './heuristics/mutationClassification.js'
import { requestedFileMutations } from './requestedMutationContract.js'

export const EXECUTION_SHORT_STEP_MARKER = '[EXECUTION SHORT STEP]'
const RETRY_MARKER = `${EXECUTION_SHORT_STEP_MARKER} Continue from the committed tool results.`
const DEFAULT_REASONING_CHARS = 16_000
const ARTIFACT_CREATION_REASONING_CHARS = 32_000
const ARTIFACT_CREATION_SHORT_STEP_TOOLS = new Set(['create_html_app', 'create_pptx', 'create_docx', 'create_pdf', 'create_xlsx'])
const WORKSPACE_WRITERS = ['write_file', 'edit_file', 'apply_patch']
const MAX_SCOPED_EDIT_CHOICES = 8
const SCOPED_EDIT_HISTORY_LIMIT = 80
export const SCOPED_VISIBLE_EDIT_CUE = 'observed_visible_files'
const SCOPED_CHOICE_LABEL = 'Choose one of these files with a current complete read_file receipt: '
const SCOPED_CHOICE_CLAUSE = /Choose one of these files with a current complete read_file receipt: (\[[^\]\r\n]*\])\./u

export function shortStepReasoningChars(env = process.env) {
  const value = String(env.MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()
  if (!value) return DEFAULT_REASONING_CHARS
  const chars = Number(value)
  return Number.isSafeInteger(chars) && chars >= 0 && chars <= 96_000 ? chars : DEFAULT_REASONING_CHARS
}

function isShortStepInstruction(message) {
  return message?.role === 'system' && typeof message.content === 'string'
    && message.content.startsWith(`${EXECUTION_SHORT_STEP_MARKER} `)
}

export function restoreExecutionShortStepContinuation(value) {
  if (!value || !Number.isSafeInteger(value.iteration) || value.iteration < 0
    || !/^[a-zA-Z0-9._:-]{1,200}$/u.test(value.priorInvocationId || '')
    || !/^[a-zA-Z0-9_]{1,64}$/u.test(value.tool || '')) return null
  return { iteration: value.iteration, priorInvocationId: value.priorInvocationId, tool: value.tool,
    ...(value.tool === 'edit_file' && value.editCue === SCOPED_VISIBLE_EDIT_CUE ? { editCue: value.editCue } : {}) }
}

function singleRequestedFile(state) {
  if (!state.executionScope?.projectDirectory || state.appliedSteeringIds?.size || !Array.isArray(state.convo)) return null
  const [target, other] = requestedFileMutations(state.executionIntentText)
  return target && !other ? target : null
}

function hasTextVersionEvidence(receipt) {
  return receipt.ok === true && receipt.executed !== false && !receipt.dryRun && !receipt.dry_run
    && ['workspace', 'grant'].includes(receipt.scope) && !receipt.largeFileSlice
    && receipt.truncated !== true && receipt._truncated !== true && !receipt.mimeType && !receipt.extractionStatus
    && typeof receipt.content === 'string' && receipt.content.length > 0
    && typeof receipt.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(receipt.sha256)
}

function isCompleteTextRead(receipt) {
  return hasTextVersionEvidence(receipt) && receipt.offset === 0 && receipt.totalLines === receipt.returnedLines
    && receipt.totalLines > 0 && receipt.hasMore !== true
}

function isBoundTextWindow(receipt) {
  if (!hasTextVersionEvidence(receipt)) return false
  const { offset, returnedLines, totalLines, hasMore, nextOffset } = receipt
  if (![offset, returnedLines, totalLines].every(Number.isSafeInteger) || offset < 0 || returnedLines <= 0
    || offset + returnedLines > totalLines || receipt.content.split('\n').length !== returnedLines) return false
  // read_file hashes the entire byte buffer even when returning a line window.
  // Clipped tool messages and unversioned large-file slices are not edit evidence.
  const end = offset + returnedLines
  return end < totalLines ? hasMore === true && nextOffset === end : hasMore !== true && nextOffset === undefined
}

function editedTargets(receipt) {
  if (!receipt || receipt.truncated || receipt._truncated) return null
  if (receipt.ok === false && !['FS_STALE_VERSION', 'FS_READ_REFERENCE_INVALID'].includes(receipt.code)) return []
  if (receipt.dryRun || receipt.dry_run) return []
  const paths = [receipt.absolutePath, receipt.path, ...(Array.isArray(receipt.changedAbsolutePaths) ? receipt.changedAbsolutePaths : [])]
    .filter(value => typeof value === 'string' && value.length > 0)
  return paths.length ? paths : null
}

function currentTargetRead(state, target) {
  for (let index = state.convo.length - 1; index >= 0; index--) {
    const message = state.convo[index]
    if (message?.role === 'user') break
    if (message?.role === 'tool' && message.name === 'edit_file') {
      const paths = editedTargets(parseToolResultMessage(message))
      if (!paths || paths.some(name => targetsMatch(name, target, state.executionScope))) return 'none'
      continue
    }
    if (message?.name !== 'read_file') continue
    const receipt = parseToolResultMessage(message)
    const absolute = receipt?.absolutePath
    const display = receipt?.path
    const absoluteMatches = typeof absolute === 'string' && path.isAbsolute(absolute) && !absolute.includes('\0')
      && targetsMatch(absolute, target, state.executionScope)
    const displayMatches = typeof display === 'string' && targetsMatch(display, target, state.executionScope)
    // The host's absolute path is authoritative: display paths may be relative
    // to the workspace root while the repair names a nested project path.
    if (!absoluteMatches && !displayMatches) {
      // An unlocated failure must not make an older receipt current again.
      if (message.role === 'tool' && !display) return 'attempted'
      continue
    }
    if (absolute !== undefined && !absoluteMatches) return 'attempted'
    if (isCompleteTextRead(receipt)) return 'complete'
    return absoluteMatches && isBoundTextWindow(receipt) ? 'window' : 'attempted'
  }
  return 'none'
}

function completeScopedReads(messages, allowed, binding) {
  if (!binding || !validEditExistingPaths(allowed) || !Array.isArray(messages)) return []
  const lastUser = messages.findLastIndex(message => message?.role === 'user')
  if (lastUser < 0) return []
  const byAbsolutePath = new Map(allowed.map(name => [path.join(binding.root, name), name]))
  const seen = new Set()
  const choices = []
  const lower = Math.max(lastUser + 1, messages.length - SCOPED_EDIT_HISTORY_LIMIT)
  for (let index = messages.length - 1; index >= lower && choices.length < MAX_SCOPED_EDIT_CHOICES; index--) {
    const message = messages[index]
    if (message?.role !== 'tool' || !['read_file', 'edit_file'].includes(message.name)) continue
    const receipt = parseToolResultMessage(message)
    if (message.name === 'edit_file') {
      const paths = editedTargets(receipt)
      if (!paths) break
      for (const name of paths) seen.add(byAbsolutePath.get(name) || name)
      continue
    }
    const absolute = byAbsolutePath.get(receipt?.absolutePath)
    const display = allowed.includes(receipt?.path) ? receipt.path : byAbsolutePath.get(receipt?.path)
    if (!absolute && !display) {
      // An unlocated read error cannot revive an earlier version of any file.
      if (!receipt?.absolutePath && !receipt?.path) break
      continue
    }
    const newerReadSeen = seen.has(absolute || display)
    seen.add(absolute || display)
    if (display && display !== absolute) seen.add(display)
    if (!newerReadSeen && absolute && isCompleteTextRead(receipt) && isBoundTextWindow(receipt)
      && binding.lookup(absolute)?.full === receipt.absolutePath) choices.push(absolute)
  }
  return choices
}

function scopedEditReadChoices(state) {
  const binding = currentExistingFileEditBinding()
  const allowed = normalizeEditExistingPaths(state.toolsConfig)
  if (!binding || (allowed?.length || 0) < 2 || state.appliedSteeringIds?.size) return []
  return completeScopedReads(state.convo, allowed, binding)
}

export function shouldRefreshExecutionShortStep(restored, reservation) {
  return !restored || (restored.status === 'failed' && restored.id === reservation?.priorInvocationId)
}

/** Apply a deterministic narrowing after compaction and before the request fingerprint. */
export function projectScopedEditInstruction(messages) {
  const index = messages.findLastIndex(isShortStepInstruction)
  if (index < 0) return messages
  const message = messages[index]
  const match = SCOPED_CHOICE_CLAUSE.exec(message.content)
  if (!match) return messages
  const binding = currentExistingFileEditBinding()
  let names
  try { names = JSON.parse(match[1]) } catch { names = [] }
  const observed = new Set(completeScopedReads(messages, names, binding))
  const visible = validEditExistingPaths(names) ? names.filter(name => observed.has(name)) : []
  if (visible.length && visible.length === names.length) return messages
  const content = visible.length
    ? message.content.replace(match[0], `${SCOPED_CHOICE_LABEL}${JSON.stringify(visible)}.`)
    : `${RETRY_MARKER} No listed file has a current complete read_file receipt in this request. Make one focused read if needed. Do not edit from a summary, an expired observation, or a guessed fragment.`
  return messages.map((entry, i) => i === index ? { ...entry, content } : entry)
}

function directWorkspaceRepairTarget(state, target) {
  const direct = directFileMaintenanceTarget(state.executionIntentText)
  const root = state.executionScope.projectDirectory
  // This is a relative prompt hint, not a path grant or tool dispatch. Let the
  // normal read/approval pipeline resolve symlinks and validate access.
  return direct && target.length <= 260 && !/[:\p{Cc}]/u.test(target) && !path.isAbsolute(target)
    && isInside(root, path.resolve(root, target)) && targetsMatch(direct, target, state.executionScope)
}

export function selectExecutionShortStep(state, tools, env) {
  if (state.job?.origin !== 'chat' || state.approvalMode === 'plan' || state.explicitReadOnlyConstraint
    || state.explicitToolFree || state.codeSnippetRequested || state.intentMode === 'answer') return null
  const chars = shortStepReasoningChars(env)
  if (!chars) return null
  const offered = new Set(tools.map(toolNameFromSpec))
  const missing = state.requiresPersistedArtifact ? state.missingArtifactTools() : []
  // Do not impose a tighter ceiling on multi-file architecture/planning. A
  // single unfulfilled deliverable (or one bounded local write) is a short step.
  let tool = missing.length === 1 && offered.has(missing[0]) ? missing[0] : null
  if (!tool && !state.requiresPersistedArtifact && state.requiresLocalArtifactDelivery
    && state.mutationExecutionRequested && !state.mutationExecutionObserved
    && (state.requestedMutationContract?.missing().length || 0) <= 1
    && (state.exactWorkspaceTargetPaths?.length || 0) <= 1) {
    const reservedTool = currentExecutionShortStepReservation(state)?.tool
    const order = state.revisesAdjacentArtifact ? ['edit_file', 'apply_patch', 'write_file'] : WORKSPACE_WRITERS
    tool = order.find((name) => offered.has(name)) || null
    const target = tool && offered.has('edit_file') ? singleRequestedFile(state) : null
    const read = target ? currentTargetRead(state, target) : null
    const direct = (read === 'window' || read === 'none') && directWorkspaceRepairTarget(state, target)
    if (!reservedTool || reservedTool === 'edit_file') {
      if (read === 'complete') return { tool: 'edit_file', chars, groundedEdit: true }
      if (read === 'window' && direct) return { tool: 'edit_file', chars, groundedEdit: true, partialRead: true }
    }
    if ((!reservedTool || reservedTool === 'read_file') && offered.has('read_file') && read === 'none' && direct) {
      return { tool: 'read_file', chars, readTarget: target }
    }
    if (tool === 'edit_file' && (!reservedTool || reservedTool === tool) && !target
      && !state.exactWorkspaceTargetPaths?.length && !state.requestedMutationContract?.missing().length
      && requestedFileMutations(state.executionIntentText).length === 0) {
      const scopedEditChoices = scopedEditReadChoices(state)
      if (scopedEditChoices.length) return { tool, chars, scopedEditChoices }
    }
  }
  const envCharsRaw = String((env || process.env).MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()
  const toolChars = tool && !envCharsRaw && ARTIFACT_CREATION_SHORT_STEP_TOOLS.has(tool)
    ? Math.max(chars, ARTIFACT_CREATION_REASONING_CHARS)
    : chars
  return tool ? { tool, chars: toolChars } : null
}

function shortStepAction(plan, continuing) {
  if (continuing && plan.scopedEditChoices?.length) {
    return `For this response, address exactly one small, justified change and submit only one edit_file call. ${SCOPED_CHOICE_LABEL}${JSON.stringify(plan.scopedEditChoices)}. Set old_string to an exact excerpt of that receipt's content and expected_sha256 to its version_ref when present, otherwise its full sha256. Provide only the minimal replacement and set replace_all=false. Leave the other fixes for following steps. If no exact edit is justified, do one focused read instead; do not guess.`
  }
  if (plan.partialRead) return 'The current read_file receipt contains a line window of the named file and the whole-file SHA-256. If the fix is clear and the exact old_string is visible in that window, call edit_file now with a minimal exact replacement from that read, its sha256 as expected_sha256, and replace_all=false. Do not edit outside the observed window or rewrite the file. If a necessary line is missing, read only that range.'
  if (plan.groundedEdit) return 'The current tool receipt already contains the named file. If the fix is clear, call edit_file now with a minimal exact replacement from that read and its sha256 as expected_sha256; do not rewrite the whole file or repeat a completed read.'
  if (plan.readTarget) return `The repair names an exact workspace file. Use the existing permissions and call read_file for ${JSON.stringify(plan.readTarget)} now. No directory listing is needed to locate this named file; if reading fails, use the actual error rather than guessing its contents.`
  return `If the inputs are ready, call ${plan.tool} now with complete arguments for a complete, polished result that meets the current objective.`
}

export function setExecutionShortStepInstruction(conversation, plan, { continuing = false } = {}) {
  const messages = conversation.filter((message) => !isShortStepInstruction(message))
  if (plan) {
    messages.push({ role: 'system', content: [
      continuing ? RETRY_MARKER : `${EXECUTION_SHORT_STEP_MARKER} Make one concrete, verifiable step now.`,
      ...(continuing ? ['The last request stopped before any output or tool call. Do not repeat work already confirmed by tool results.'] : []),
      shortStepAction(plan, continuing),
      'Do not draft the entire file in reasoning. If a necessary input is missing, make only the next required read or ask one focused question using request_clarification when available.',
      'Do not overwrite an existing file without checking it. Continue from the tool receipt in the next step; do not claim completion until the required file and verification are evidenced.',
    ].join(' ') })
  }
  conversation.splice(0, conversation.length, ...messages)
}

export function hasArmedExecutionShortStep(conversation) {
  return conversation.some(isShortStepInstruction)
}

export function currentExecutionShortStepReservation(state) {
  const { iter, executionShortStepContinuation: reservation } = state
  return Number.isSafeInteger(iter) && iter >= 0 && reservation?.iteration === iter ? reservation : null
}

/** No third request if the process died between the second failure and terminal commit. */
export function stoppedExecutionShortStepOnRestore(state) {
  const invocation = state.restoredModelInvocation
  const reservation = currentExecutionShortStepReservation(state)
  if (reservation) {
    if (!invocation || invocation.iteration !== state.iter) return true
    return invocation.status === 'failed' && invocation.id !== reservation.priorInvocationId
  }
  if (invocation?.iteration !== state.iter || invocation?.status !== 'failed') return false
  return invocation.status === 'failed' && invocation.errorCode === 'REASONING_RUNAWAY'
    && hasArmedExecutionShortStep(state.convo)
}
