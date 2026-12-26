import path from 'node:path'
import { complexExecutionIntent, cycleInstruction, workCycle } from './workCycle.js'
import { normalizeEditExistingPaths, validEditExistingPaths } from '../../../shared/existingFileEditScope.js'
import { currentExistingFileEditBinding } from '../../core/existingFileEditPolicy.js'
import { directFileMaintenanceTarget } from '../../utils/executionIntent.js'
import { isInside } from '../localFileGrantIdentity.js'
import { toolNameFromSpec } from './heuristics/htmlArtifactInput.js'
import { parseToolResultMessage } from './heuristics/capabilityChecks.js'
import { targetsMatch } from './heuristics/mutationClassification.js'
import { requestedFileMutations } from './requestedMutationContract.js'
import { hasNewMilestone, remainingStepContext } from './workMilestones.js'

export const EXECUTION_SHORT_STEP_MARKER = '[EXECUTION SHORT STEP]'
export const FIRST_EXECUTION_ACTION_MARKER = '[FIRST EXECUTION ACTION]'
const RETRY_MARKER = `${EXECUTION_SHORT_STEP_MARKER} Continue from the committed tool results.`
const DEFAULT_REASONING_CHARS = 16_000
const ARTIFACT_CREATION_REASONING_CHARS = 32_000
const ARTIFACT_CREATION_SHORT_STEP_TOOLS = new Set(['create_html_app', 'create_pptx', 'create_docx', 'create_pdf', 'create_xlsx'])
const FIRST_ACTION_TOOLS = new Set(['read_file', 'list_directory', 'find_files', 'grep_code', 'find_symbol',
  'git_status', 'git_diff', 'read_artifact_source', 'draft_text', 'run_project_check', 'run_test'])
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
    ...(Number.isSafeInteger(value.progressMark) && value.progressMark >= 0 && value.progressMark <= 64 ? { progressMark:value.progressMark } : {}),
    ...(value.afterMilestone === true && value.tool === 'checkpoint_progress' ? {afterMilestone:true} : {}),
    ...(value.repetition === true ? { repetition: true } : {}),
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

export function selectExecutionShortStep(state, tools, env, cycle = workCycle(state, tools)) {
  if (!cycle) return selectBoundedAction(state, tools, env)
  const chars = shortStepReasoningChars(env)
  if (cycle.mode === 'plan') return {tool:'manage_todos', chars:Math.min(chars, 8000), cycle}
  const action = selectBoundedAction(state, tools, env)
  if (cycle.active && !action?.groundedEdit && !action?.readTarget && !action?.scopedEditChoices) {
    const explicit = String((env || process.env).MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()
    // Keep the checkpoint identity for recovery. An unfocused artifact step
    // still needs the writer's allowance while the checklist is in progress.
    const composing = !cycle.focus && ARTIFACT_CREATION_SHORT_STEP_TOOLS.has(action?.tool)
    const window = composing ? action.chars : Math.min(chars, 12000)
    const maxOnly = state.job.actionProfile?.fixedEffort === 'max' && state.job.actionProfile.model === state.job.modelName
    return { tool: 'checkpoint_progress', chars: explicit ? chars : window, cycle,
      ...(composing && maxOnly ? { fixedEffortWriter: true } : {}) }
  }
  return { ...(action || {tool:'checkpoint_progress', chars}), cycle }
}

function selectBoundedAction(state, tools, env) {
  if (state.job?.origin !== 'chat' || state.approvalMode === 'plan' || state.explicitReadOnlyConstraint
    || state.explicitToolFree || state.codeSnippetRequested || state.intentMode === 'answer') return null
  const chars = shortStepReasoningChars(env)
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
  if (!tool && wantsBoundedFirstAction(state, offered)) {
    const recoverableFirstAction = complexExecutionIntent(state.executionIntentText)
      && (Boolean(currentExecutionShortStepReservation(state)) || hasFirstActionRecoveryRoom(state))
    return { tool: 'checkpoint_progress', chars, firstAction: true,
      ...(recoverableFirstAction ? { recoverableFirstAction: true } : {}) }
  }
  const envCharsRaw = String((env || process.env).MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()
  // Multi-file work and the final handoff are not single-file writes.
  // Offer one bounded checkpoint continuation only after actual tool work.
  if (!tool && (state.intentMode === 'execute' || state.mutationExecutionRequested) && state.iter > 0 && offered.size
    && typeof state.saveCheckpoint === 'function' && Array.isArray(state.convo)
    && state.convo.findLastIndex(message => message.role === 'tool') > state.convo.findLastIndex(message => message.role === 'user')) {
    return { tool: 'checkpoint_progress', chars: envCharsRaw ? chars : 80000 }
  }
  const toolChars = tool && !envCharsRaw && ARTIFACT_CREATION_SHORT_STEP_TOOLS.has(tool)
    ? Math.max(chars, ARTIFACT_CREATION_REASONING_CHARS)
    : chars
  return tool ? { tool, chars: toolChars } : null
}

// Simple tasks keep the cue-only behavior. For a dependent execution task,
// a certified pre-output short-step stop may reserve one continuation. This
// requires durable checkpointing and sufficient budget, not a larger hard cap.
export function hasFirstActionRecoveryRoom(state, { afterStop = false } = {}) {
  const budget = state.budget?.snapshot?.() || {}
  const remainingCalls = afterStop ? 2 : 3
  const context = state.modelContextUsage || {}
  const observedInput = Math.max(context.inputTokens || 0, context.retainedEstimatedTokens || 0, context.inputEstimatedTokens || 0)
  // After cancellation the already-consumed request may have used budget.
  // Re-reserve observed input plus completion headroom before any new send.
  return typeof state.saveCheckpoint === 'function' && state.maxIters - state.iter >= remainingCalls
    && !(budget.maxModelCalls > 0 && budget.maxModelCalls - (budget.modelCalls || 0) < remainingCalls)
    && !(budget.maxModelTokens > 0 && budget.maxModelTokens - (budget.modelTokens || 0) < observedInput + 8192)
    && !(budget.maxTotalCalls > 0 && budget.used >= budget.maxTotalCalls)
    && !(budget.maxWallMs > 0 && budget.elapsed >= budget.maxWallMs)
}

function wantsBoundedFirstAction(state, offered) {
  const reservation = currentExecutionShortStepReservation(state)
  const continuingComplex = reservation?.tool === 'checkpoint_progress' && state.iter === 0
    && complexExecutionIntent(state.executionIntentText)
  return state.iter === 0 && (state.directExecutionRequested || state.intentMode === 'execute')
    && !state.generatedWorkflowStep && !state.goalPlanBinding?.planId && !state.goalPlanBinding?.unknown
    && !state.appliedSteeringIds?.size && (!reservation || continuingComplex)
    && [...offered].some(name => FIRST_ACTION_TOOLS.has(name))
}

// A creative write may have been planning productively when its soft timer
// fired. Only the already-reserved, single continuation may use headroom.
// Never extend a repeating loop, a read, or an explicit operator cutoff.
export function requestReasoningWindow(plan, reservation, env = process.env) {
  if (!reservation || reservation.repetition || reservation.tool !== plan.tool
    || String(env.MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()
    || !(WORKSPACE_WRITERS.includes(plan.tool) || ARTIFACT_CREATION_SHORT_STEP_TOOLS.has(plan.tool))) return plan.chars
  const hard = Number(env.MODEL_EXECUTION_REASONING_MAX_CHARS ?? env.MODEL_REASONING_MAX_CHARS)
  const ceiling = Number.isSafeInteger(hard) && hard > 0 ? Math.min(64000, hard - 1) : 64000
  return Math.max(plan.chars, Math.min(ceiling, plan.chars + 32000))
}

function shortStepAction(plan, continuing) {
  if (plan.cycle && !plan.groundedEdit && !plan.readTarget && !plan.scopedEditChoices) return cycleInstruction(plan.cycle, continuing)
  if (plan.firstAction) {
    return 'Begin with one small, observable step that advances the user’s request: use an already offered, authorized focused read, requested check, or short draft, or ask one concrete question if blocked. Do not solve the entire task before the first action or make an unrelated edit merely to show progress.'
  }
  if (plan.tool === 'checkpoint_progress') {
    return 'Use only confirmed tool results. Do not repeat a completed write. If the requested checks are satisfied, give the concise final answer now. Otherwise take one missing verification or diagnostic step, or report the exact blocker. Do not claim unverified success.'
  }
  if (continuing && !plan.scopedEditChoices && (plan.tool === 'write_file' || ARTIFACT_CREATION_SHORT_STEP_TOOLS.has(plan.tool))) {
    return `Stop planning variants. Use the current requirements and existing evidence. Take the smallest useful next action: resolve a missing input, compose a bounded part with draft_text if available, or call ${plan.tool} when ready. Do not restart the entire design. If blocked, ask one concrete question instead of guessing.`
  }
  if (continuing && plan.scopedEditChoices?.length) {
    return `For this response, address exactly one small, justified change and submit only one edit_file call. ${SCOPED_CHOICE_LABEL}${JSON.stringify(plan.scopedEditChoices)}. Set old_string to an exact excerpt of that receipt's content and expected_sha256 to its version_ref when present, otherwise its full sha256. Provide only the minimal replacement and set replace_all=false. Leave the other fixes for following steps. If no exact edit is justified, do one focused read instead; do not guess.`
  }
  if (plan.groundedEdit && !plan.partialRead && !continuing) {
    return 'Implementation step. Keep the decision brief (one or two sentences). The current read_file receipt contains the named file. When the fix is clear, call edit_file now with a minimal exact replacement from that read, using version_ref when available or sha256 as expected_sha256 and replace_all=false. Put the implementation directly in the tool arguments. Do not simulate execution, enumerate alternatives or re-read unrelated files.'
  }
  if (continuing && plan.tool === 'edit_file' && plan.groundedEdit && !plan.partialRead) {
    return 'Use the complete read_file receipt already in this request. No alternative designs or test scaffolding. Select a single failing behavior and submit one minimal edit_file replacement with the exact observed old_string, its version_ref or sha256 and replace_all=false. If the current source is no longer available, request only the missing lines.'
  }
  if (plan.partialRead) return 'The current read_file receipt contains a line window of the named file and the whole-file SHA-256. If the fix is clear and the exact old_string is visible in that window, call edit_file now with a minimal exact replacement from that read, its sha256 as expected_sha256, and replace_all=false. Do not edit outside the observed window or rewrite the file. If a necessary line is missing, read only that range.'
  if (plan.readTarget) return `The repair names an exact workspace file. Use the existing permissions and call read_file for ${JSON.stringify(plan.readTarget)} now. No directory listing is needed to locate this named file; if reading fails, use the actual error rather than guessing its contents.`
  return `Take the next useful action toward a complete, polished result. Inspect missing inputs or compose a manageable part first when necessary. Use ${plan.tool} when ready to deliver; never publish a placeholder.`
}

export function setExecutionShortStepInstruction(conversation, plan, { continuing = false, repetition = false, suggestPlanning = false } = {}) {
  const messages = conversation.filter((message) => !isShortStepInstruction(message)
    && !(message?.role === 'system' && message.content?.startsWith?.(FIRST_EXECUTION_ACTION_MARKER + ' ')))
  if (plan?.cycle?.pagePart) {
    messages.push({ role: 'system', content: [
      continuing ? RETRY_MARKER : EXECUTION_SHORT_STEP_MARKER,
      cycleInstruction(plan.cycle, continuing),
    ].join(' ') })
  } else if (plan) {
    messages.push({ role: 'system', content: [
      plan.firstAction && !plan.recoverableFirstAction ? `${FIRST_EXECUTION_ACTION_MARKER} Start the first concrete step.`
        : continuing ? RETRY_MARKER : `${EXECUTION_SHORT_STEP_MARKER} Make one concrete, verifiable step now.`,
      ...(continuing ? ['The last request stopped before any output or tool call. Do not repeat work already confirmed by tool results.'] : []),
      ...(repetition ? ['The last request stopped for repetitive reasoning. Do not restart the same analysis. Use one observable fact to decide the next action.'] : []),
      shortStepAction(plan, continuing),
      ...(plan.scopedEditChoices?.length && !continuing ? ['Implement just one change from a current file receipt. Defer the other modules to the next step.'] : []),
      'Do not draft the entire file in reasoning. If a necessary input is missing, make only the next required read or ask one focused question using request_clarification when available.',
      'Do not overwrite an existing file without checking it. Continue from the tool receipt in the next step; do not claim completion until the required file and verification are evidenced.',
    ].join(' ') })
  }
  if (suggestPlanning) {
    const hint = 'Choose your own approach. Use manage_todos if requested or helpful for dependent steps. For simple tasks or when the user declines planning, act directly.'
    if (plan) messages.at(-1).content += ' ' + hint
    else messages.push({ role: 'system', content: FIRST_EXECUTION_ACTION_MARKER + ' ' + hint })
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

// Character windows are soft, pre-action controls. They never reset the
// per-turn continuation fence or substitute for provider token accounting.
export function adaptiveStepWindow(plan, reservation, sample = {}, env = process.env) {
  const base = requestReasoningWindow(plan, reservation, env)
  if (String(env.MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()) return base
  const { contextWindow, remainingContext, maxModelTokens, modelTokens, modelCalls, maxModelCalls, toolResults } = sample
  const lastCall = maxModelCalls > 0 && modelCalls + 1 >= maxModelCalls
  let chars = base
  // Synthesis after a new output/check is not a discovery action. The same
  // context, model budget, operator cutoff and hard guard still win below.
  if (!lastCall && !reservation?.repetition && sample.milestone && plan.cycle?.mode === 'observe' && !plan.cycle.pagePart) {
    chars = Math.max(chars, reservation ? 48000 : 32000)
  }
  // A short research update can be followed immediately by synthesis. Keep
  // headroom for that action, without minting another retry or a new receipt.
  if (!lastCall && !reservation?.repetition && sample.afterResearchUpdate) chars = Math.max(chars, 32000)
  // A previous step's reservation must not shorten a new, productive writer
  // step. Leave space under the hard stream guard for certified cancellation.
  if (plan.fixedEffortWriter && !lastCall && !reservation?.repetition && sample.milestone) {
    chars = Math.max(chars, sample.currentRetry ? 80000 : 64000)
  }
  if (plan.tool === 'read_file') chars = Math.min(chars, 8000)
  if (!reservation && !lastCall && plan.groundedEdit && !plan.partialRead
      && contextWindow >= 32768 && remainingContext >= 16384 && toolResults > 0) {
    // A real versioned read is progress. Avoid discarding productive work at
    // exactly the same cutoff used when the model was just locating a file.
    chars = Math.max(chars, 32000)
  }
  if (lastCall || reservation?.repetition) chars = Math.min(chars, plan.chars)
  const remaining = maxModelTokens > 0 && Number.isFinite(modelTokens) ? maxModelTokens - modelTokens : Infinity
  const space = Math.min(remaining, Number.isFinite(remainingContext) ? remainingContext : Infinity)
  if (Number.isFinite(space)) {
    // Reserve part of the available window for tool arguments and output.
    chars = Math.min(chars, Math.max(2048, Math.floor(space * 1.5)))
  }
  const hard = Number(env.MODEL_EXECUTION_REASONING_MAX_CHARS ?? env.MODEL_REASONING_MAX_CHARS)
  if (Number.isSafeInteger(hard) && hard > 0) {
    if (hard <= plan.chars) return plan.chars // the hard guard retains priority
    chars = Math.min(chars, hard - 1)
  }
  return chars
}

export function turnReasoningWindow(state, plan, reservation) {
  const budget = state.budget?.snapshot?.() || {}
  const milestone = hasNewMilestone(state, plan)
    || (reservation?.iteration === state.iter && reservation?.afterMilestone === true)
  return adaptiveStepWindow(plan, reservation, {
    ...budget, contextWindow: state.contextWindow, toolResults: budget.used,
    currentRetry: reservation?.iteration === state.iter,
    afterResearchUpdate: state.iter >= 2 && plan.cycle?.mode === 'act' && !plan.cycle.focus
      && state.taskWork?.researchIteration?.() === state.iter - 2,
    milestone, remainingContext: remainingStepContext(state),
  })
}

// A progressing stream has no new deadline except the operator's opt-in or
// the strictly scoped, recoverable first request of a dependent execution.
export function configuredStepLimit(state, plan, reservation, env = process.env) {
  if (!plan || (plan.firstAction && !plan.recoverableFirstAction)) return undefined
  const configured = String(env.MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS ?? '').trim()
  if (configured) {
    const chars = Number(configured)
    return Number.isSafeInteger(chars) && chars > 0 && chars <= 96000 ? chars : undefined
  }
  const complexFirst = plan.recoverableFirstAction || (plan.cycle?.mode === 'plan' && plan.cycle?.complexExecution)
  if (env.MODEL_EXECUTION_ADAPTIVE_STEP_LIMITS === '1'
    || (complexFirst && env.MODEL_EXECUTION_ADAPTIVE_STEP_LIMITS !== '0' && (reservation || hasFirstActionRecoveryRoom(state)))) {
    return turnReasoningWindow(state, plan, reservation)
  }
  return undefined
}
