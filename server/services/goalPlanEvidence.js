/**
 * Host-verifiable evidence rules for goal plan steps.
 *
 * The original rule only proved "some tool succeeded in that turn", which meant
 * a step like *"run the tests in project X and pass"* could be completed by a
 * `read_file` success from a completely different session. Two things are
 * separated now:
 *
 *   - `evidence exists`  — the referenced tool call really happened.
 *   - `evidence proves the step` — it satisfies the step's declared acceptance.
 *
 * Checks are machine-verifiable and typed (`command`, `file`, `artifact`).
 * Free-text acceptance stays as a human-readable note and never gates; a step
 * whose acceptance cannot be machine-checked can declare `manual`, which tool
 * success can never satisfy.
 *
 * The caller supplies already-loaded events; the catalog verifies tool roles.
 */
import { posix, win32 } from 'node:path'
import { isSuccessfulTurnCompletedEvent } from '../../shared/turnEventProjection.js'
import { cleanGoalEvidenceId as cleanId, cleanGoalEvidenceText as cleanText, normalizeStepAcceptance } from '../../shared/goalStepAcceptance.js'
import { isSubstantiveToolCall } from '../utils/toolLoopGuard.js'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../utils/toolSchemaMetadata.js'
import { getBuiltinSpec } from './toolRegistry.js'

export const GOAL_EVIDENCE_SCHEMA_VERSION = 2

export const GOAL_EVIDENCE_CODES = Object.freeze({
  MISSING_TURN: 'GOAL_EVIDENCE_TURN_REQUIRED',
  TURN_NOT_FOUND: 'GOAL_EVIDENCE_TURN_NOT_FOUND',
  SESSION_MISMATCH: 'GOAL_EVIDENCE_SESSION_MISMATCH',
  TOOL_CALL_NOT_FOUND: 'GOAL_EVIDENCE_TOOL_CALL_NOT_FOUND',
  TOOL_CALL_FAILED: 'GOAL_EVIDENCE_TOOL_CALL_FAILED',
  TURN_NOT_COMPLETED: 'GOAL_EVIDENCE_TURN_NOT_COMPLETED',
  ACCEPTANCE_UNSATISFIED: 'GOAL_EVIDENCE_ACCEPTANCE_UNSATISFIED',
  TOOL_CALL_IRRELEVANT: 'GOAL_EVIDENCE_TOOL_CALL_IRRELEVANT',
  MANUAL_CONFIRMATION_REQUIRED: 'GOAL_EVIDENCE_MANUAL_CONFIRMATION_REQUIRED',
  INVALID: 'GOAL_EVIDENCE_INVALID',
})

export { GOAL_ACCEPTANCE_KINDS, normalizeStepAcceptance } from '../../shared/goalStepAcceptance.js'

export const DEFAULT_COMMAND_TOOLS = Object.freeze([
  'run_command', 'run_test', 'run_project_check', 'bash_exec', 'bash_background',
  'docker_exec', 'run_code',
])

function payloadOf(event) {
  return event?.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
    ? event.payload
    : {}
}

/** A tool.completed event that carries a real, successful result. */
export function isSuccessfulToolCompletedEvent(event) {
  if (event?.type !== 'tool.completed') return false
  const payload = payloadOf(event)
  if (payload.error) return false
  const result = payload.result
  if (result === false) return false
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    if (result.ok === false || result.executed === false || result.isError === true || result.denied === true) return false
    if (result.cancelled === true || result.interrupted === true || result.dryRun === true || result.dry_run === true) return false
    if (['failed', 'blocked', 'cancelled', 'interrupted', 'running', 'pending', 'queued', 'partial'].includes(String(result.status || '').toLowerCase())) return false
    // A command that ran but failed is not evidence of a passing step.
    if (Number.isFinite(Number(result.exitCode)) && Number(result.exitCode) !== 0) return false
  }
  return true
}

function normalizePath(value) {
  const raw = String(value ?? '').trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  return /^[a-z]:\//iu.test(raw) || raw.startsWith('//') ? raw.toLowerCase() : raw
}

function absoluteEvidencePath(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw || raw.includes('\0')) return null
  const slashes = raw.replaceAll('\\', '/')
  if (/^[a-z]:\//iu.test(slashes) || /^\/\/[^/]+\/[^/]+(?:\/|$)/u.test(slashes)) {
    const normalized = win32.normalize(raw).replaceAll('\\', '/').toLowerCase()
    return /^[a-z]:\/$/u.test(normalized) ? normalized : normalized.replace(/\/+$/u, '')
  }
  if (!raw.startsWith('/')) return null
  return posix.normalize(raw).replace(/\/+$/u, '') || '/'
}

function commandDirectory(value) {
  return absoluteEvidencePath(value) ?? normalizePath(value)
}

function toolNameOf(event) {
  const payload = payloadOf(event)
  return cleanId(payload.name || payload.toolName)
}

function argsOf(event) {
  const payload = payloadOf(event)
  const args = payload.args
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {}
}

function resultOf(event) {
  const result = payloadOf(event).result
  return result && typeof result === 'object' && !Array.isArray(result) ? result : {}
}

function patchFileOutputs(result) {
  // Modern receipts identify the final surviving files, including moves. An
  // empty list is authoritative even if an earlier operation wrote the path.
  if (Array.isArray(result.writtenFileDigests)) {
    return result.writtenFileDigests.flatMap(item => [item?.path, item?.displayPath]
      .filter(path => typeof path === 'string' && path)
      .map(path => ({ path, sha256: item.sha256 })))
  }
  const files = new Map()
  for (const change of result.changes) {
    if (!change?.path) continue
    if (change.op === 'delete' || change.movedTo) files.delete(normalizePath(change.path))
    if (change.op === 'delete') continue
    const path = change.movedTo || change.path
    files.set(normalizePath(path), { path, sha256: change.sha256 })
  }
  return [...files.values()]
}

function resultFileOutputs(event) {
  const outputs = []
  const result = resultOf(event)
  if (['apply_patch', 'patch_file'].includes(toolNameOf(event))
    && (Array.isArray(result.writtenFileDigests) || Array.isArray(result.changes) && !result.path)) {
    return patchFileOutputs(result)
  }
  const path = result.path || result.filePath || result.target || result.fullPath || result.output
  if (typeof path === 'string') outputs.push({ path, sha256: result.sha256 })
  for (const key of ['paths', 'changedPaths', 'files', 'verifiedOutputs']) {
    for (const entry of Array.isArray(result[key]) ? result[key] : []) {
      if (typeof entry === 'string') outputs.push({ path: entry })
      else if (entry && typeof entry === 'object') outputs.push({ path: entry.path, sha256: entry.sha256 })
    }
  }
  return outputs.filter((entry) => typeof entry.path === 'string' && entry.path.trim())
}

function commandExecutionCwd(event) {
  const result = resultOf(event)
  // New host receipts are authoritative. A malformed new receipt is not an
  // invitation to fall back to the model's requested directory.
  if (Object.hasOwn(result, 'executionCwd')) {
    return absoluteEvidencePath(result.executionCwd)
  }
  // Historical receipts did not separate the request, display and execution
  // locations. Preserve their old comparison; do not rewrite persisted data.
  return commandDirectory(argsOf(event).cwd || result.cwd)
}

const FILE_MUTATION_TOOLS = new Set([
  ...BUILTIN_FILE_EDIT_TOOL_NAMES,
  'create_pdf', 'create_docx', 'create_xlsx', 'create_pptx', ...DEFAULT_COMMAND_TOOLS,
])
const SUCCESS_STATUSES = new Set(['pass', 'passed', 'success', 'succeeded', 'complete', 'completed', 'ok'])

function isBuiltinFileMutationEvidence(event) {
  const name = toolNameOf(event)
  return FILE_MUTATION_TOOLS.has(name) && getBuiltinSpec(name) !== null
}

function successfulCommandExit(event) {
  const result = resultOf(event)
  if (result.executed === false || result.timedOut === true || result.timed_out === true) return false
  const exit = result.exitCode ?? result.exit_code
  if (exit === null || exit === undefined || exit === '' || typeof exit === 'boolean') return false
  if (!Number.isFinite(Number(exit)) || Number(exit) !== 0) return false
  const status = String(result.status || '').toLowerCase()
  return !status || SUCCESS_STATUSES.has(status) || status === 'exited'
}

function passingVerification(verification) {
  if (!verification || typeof verification !== 'object' || Array.isArray(verification)) return false
  if (verification.ok === false || verification.passed === false || verification.error) return false
  if (verification.ok !== true && verification.passed !== true) return false
  if (verification.status && !SUCCESS_STATUSES.has(String(verification.status).toLowerCase())) return false
  if (verification.checks === undefined) return true
  return Array.isArray(verification.checks) && verification.checks.every((check) => (
    check && typeof check === 'object' && check.ok !== false && check.passed !== false && !check.error
    && (SUCCESS_STATUSES.has(String(check.status || '').toLowerCase()) || check.ok === true || check.passed === true)
  ))
}

/**
 * One acceptance entry -> a predicate over the turn's successful tool calls.
 * `label` is what gets reported back so a user can see *which* condition passed.
 */
function checkFor(entry) {
  const kind = entry.kind
  if (kind === 'tool') {
    return { label: 'a successful tool call', test: (event) => isSubstantiveToolCall({ name: toolNameOf(event) }) }
  }
  if (kind === 'verification') {
    // Evaluated against the terminal event, never against a tool result; the
    // predicate exists only so the label is reported consistently.
    return { label: 'host task verification passing', test: () => false }
  }
  if (kind === 'command') {
    const tools = entry.tools.length > 0 ? entry.tools : [...DEFAULT_COMMAND_TOOLS]
    const cwd = entry.cwd ? commandDirectory(entry.cwd) : ''
    const identifies = (event, allowUnknownDirectory = false) => {
      if (!tools.includes(toolNameOf(event))) return false
      const args = argsOf(event)
      const actual = commandExecutionCwd(event)
      if (cwd && actual !== cwd) {
        // Request data can mark an uncertain attempt as relevant, never prove a success.
        const requested = commandDirectory(args.cwd)
        if (!allowUnknownDirectory || actual || (requested && requested !== cwd)) return false
      }
      const command = args.command ?? args.cmd ?? resultOf(event).command
      return !entry.command || (typeof command === 'string' && command.trim() === entry.command)
    }
    return {
      label: `command ${entry.command || tools.join('/')}${cwd ? ` in ${entry.cwd}` : ''} succeeding`,
      identifies,
      test: (event) => identifies(event) && successfulCommandExit(event),
    }
  }
  if (kind === 'file') {
    const path = normalizePath(entry.path)
    const sha256 = entry.sha256 ? entry.sha256.toLowerCase() : ''
    return {
      label: `file ${entry.path}${sha256 ? ` @${sha256.slice(0, 12)}` : ''} written`,
      test: (event) => {
        if (!isBuiltinFileMutationEvidence(event)) return false
        if (DEFAULT_COMMAND_TOOLS.includes(toolNameOf(event)) && !successfulCommandExit(event)) return false
        return resultFileOutputs(event).some((output) => normalizePath(output.path) === path
          && (!sha256 || String(output.sha256 || '').toLowerCase() === sha256))
      },
    }
  }
  if (kind === 'artifact') {
    return {
      label: entry.artifactId ? `artifact ${entry.artifactId}` : `artifact of type ${entry.type || 'any'}`,
      test: (event) => {
        const payload = payloadOf(event)
        const artifacts = [...(Array.isArray(payload.artifacts) ? payload.artifacts : [])]
        if (payload.artifactId) artifacts.push({ id: payload.artifactId, type: payload.artifactType })
        return artifacts.some((item) => cleanId(item?.id || item?.artifactId)
          && (!entry.artifactId || cleanId(item.id || item.artifactId) === entry.artifactId)
          && (!entry.type || cleanId(item.type) === entry.type))
      },
    }
  }
  return null
}

/**
 * Normalize untrusted evidence input into the persisted shape.
 *
 * `manual` confirmation is carried explicitly: it is a human decision, not a
 * tool result, and is only accepted when the step's acceptance asks for it.
 */
export function normalizeStepEvidence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const turnId = cleanId(value.turnId)
  const manualConfirmed = value.manualConfirm === true || value.manualConfirmed === true
  if (!turnId) return null
  const toolCallId = cleanId(value.toolCallId)
  const note = cleanText(value.note)
  const confirmedBy = cleanText(value.confirmedBy)
  return Object.freeze({
    version: GOAL_EVIDENCE_SCHEMA_VERSION,
    turnId,
    ...(toolCallId ? { toolCallId } : {}),
    ...(note ? { note } : {}),
    ...(manualConfirmed ? { manualConfirmed: true } : {}),
    ...(confirmedBy ? { confirmedBy } : {}),
  })
}

function fail(code, detail) {
  return Object.freeze({ verified: false, code, detail })
}

function toolEvidenceTimeline(events) {
  const proposed = new Map()
  const started = new Map()
  const completed = []
  for (const [order, event] of events.entries()) {
    const payload = payloadOf(event)
    const id = cleanId(payload.toolCallId)
    if (id && (event.type === 'tool.call' || event.type === 'tool.started')) {
      const previous = proposed.get(id) || {}
      const declaration = { ...previous, ...payload, args: { ...(previous.args || {}), ...(payload.args || {}) } }
      proposed.set(id, declaration)
      if (event.type === 'tool.started') started.set(id, { ...event, payload: declaration, order, startedOrder: order })
    }
    if (event.type !== 'tool.completed') continue
    const declaration = proposed.get(id) || {}
    // Older successful receipts have no started row; keep their completion order.
    const startedOrder = started.get(id)?.order
    completed.push({ ...event, order, startedOrder: startedOrder ?? order, observedStart: startedOrder !== undefined,
      payload: { ...declaration, ...payload, args: { ...(declaration.args || {}), ...(payload.args || {}) } } })
    started.delete(id)
  }
  return { completed, pending: [...started.values()] }
}

function observedWriteTargets(event) {
  const result = resultOf(event)
  if (result.changed === false || result.dryRun === true || result.dry_run === true) return []
  if (Array.isArray(result.changedAbsolutePaths)) return result.changedAbsolutePaths
  if (Array.isArray(result.changedPaths)) {
    const mapped = new Map((Array.isArray(result.verifiedOutputs) ? result.verifiedOutputs : [])
      .filter(output => absoluteEvidencePath(output?.absolutePath)).map(output => [output.path, output.absolutePath]))
    return result.changedPaths.map(target => mapped.get(target) ?? target)
  }
  if (!isSuccessfulToolCompletedEvent(event) || DEFAULT_COMMAND_TOOLS.includes(toolNameOf(event))) return []
  // Old edit_file receipts recorded a line delta but not an absolute target.
  // A bare historic path/digest alone never implied a change.
  if (result.changed === true) return resultFileOutputs(event).map(output => output.path)
  return (Array.isArray(result.changes) ? result.changes : [])
    .filter(change => change?.additions > 0 || change?.deletions > 0)
    .map(change => change.path)
}

function touchesContractFile(event, target) {
  if (!isBuiltinFileMutationEvidence(event)) return false
  const result = resultOf(event)
  const matches = value => normalizePath(value) === target
  if (matches(argsOf(event).path) || resultFileOutputs(event).some(output => matches(output.path))) return true
  // A later removal or rename supersedes an earlier digest even though the
  // removed path no longer appears in the patch's surviving output list.
  if (Array.isArray(result.changedPaths) && result.changedPaths.some(matches)) return true
  if (Array.isArray(result.changedAbsolutePaths) && result.changedAbsolutePaths.some(matches)) return true
  return Array.isArray(result.changes) && result.changes.some(change => matches(change?.path) || matches(change?.movedTo))
}

function observedWorkspaceWrite(event, cwd) {
  const root = absoluteEvidencePath(cwd)
  if (!root || !isBuiltinFileMutationEvidence(event)) return false
  const prefix = root.endsWith('/') ? root : `${root}/`
  return observedWriteTargets(event).some(target => {
    const raw = typeof target === 'string' ? target : target?.path
    if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) return false
    const absolute = absoluteEvidencePath(raw)
    // Without a host-bound path, an observed legacy write may affect this check.
    return !absolute || absolute === root || absolute.startsWith(prefix)
  })
}

function latestExactCommandEvidence(predicate, timeline) {
  let latest = null
  for (const event of [...timeline.completed, ...timeline.pending]) {
    // The runner completes skipped/superseded calls for transcript continuity.
    if (event.type === 'tool.completed' && !event.observedStart && resultOf(event).executed === false) continue
    if (!predicate.identifies(event, true)) continue
    if (!latest || event.startedOrder > latest.startedOrder
        || (event.startedOrder === latest.startedOrder && event.order > latest.order)) latest = event
  }
  if (!latest || !isSuccessfulToolCompletedEvent(latest) || !predicate.test(latest)) return []
  const cwd = commandExecutionCwd(latest)
  const invalidated = timeline.completed.some(event => event !== latest && event.order > latest.startedOrder
    && observedWorkspaceWrite(event, cwd))
  return invalidated ? [] : [latest]
}

/**
 * @param {{events?: object[], evidence?: object, sessionId?: string|null, acceptance?: unknown}} input
 */
export function verifyStepEvidence({ events = [], evidence = null, sessionId = null, acceptance = null } = {}) {
  const normalized = normalizeStepEvidence(evidence)
  if (!normalized) return fail(GOAL_EVIDENCE_CODES.INVALID, 'evidence must include a turnId')
  const planSessionId = cleanId(sessionId)
  const list = (Array.isArray(events) ? events : []).filter((event) => (
    cleanId(event?.turnId) === normalized.turnId
  ))
  if (list.length === 0) {
    return fail(GOAL_EVIDENCE_CODES.TURN_NOT_FOUND, `no persisted events for turn ${normalized.turnId}`)
  }
  // A turn from another session proves nothing about this plan, even for the
  // same user. This is what stopped "another session's read_file" from
  // completing a step about running tests here.
  if (planSessionId) {
    const foreign = list.find((event) => cleanId(event?.sessionId) !== planSessionId)
    if (foreign) {
      return fail(
        GOAL_EVIDENCE_CODES.SESSION_MISMATCH,
        `turn ${normalized.turnId} belongs to session ${cleanId(foreign.sessionId)}, not ${planSessionId}`,
      )
    }
  }

  let plan
  try { plan = normalizeStepAcceptance(acceptance) } catch (error) {
    return fail(GOAL_EVIDENCE_CODES.INVALID, error.message)
  }
  const timeline = toolEvidenceTimeline(list)
  const toolEvents = timeline.completed
  const successful = toolEvents.filter(isSuccessfulToolCompletedEvent)

  // Manual acceptance is a human decision; tool success can never stand in.
  const manualChecks = plan.checks.filter((check) => check.kind === 'manual')
  const machineChecks = plan.checks.filter((check) => check.kind !== 'manual')
  if (manualChecks.length > 0 && normalized.manualConfirmed !== true) {
    return fail(
      GOAL_EVIDENCE_CODES.MANUAL_CONFIRMATION_REQUIRED,
      'this step requires explicit human confirmation (evidence.manualConfirm)',
    )
  }

  if (normalized.toolCallId) {
    const cited = toolEvents.find((event) => cleanId(payloadOf(event).toolCallId) === normalized.toolCallId)
    if (!cited) {
      return fail(
        GOAL_EVIDENCE_CODES.TOOL_CALL_NOT_FOUND,
        `turn ${normalized.turnId} has no tool.completed for ${normalized.toolCallId}`,
      )
    }
    if (!isSuccessfulToolCompletedEvent(cited)) {
      return fail(GOAL_EVIDENCE_CODES.TOOL_CALL_FAILED, `tool call ${normalized.toolCallId} did not succeed`)
    }
  }

  // When no tool call is cited the turn itself must still carry the evidence.
  const terminal = [...list].reverse().find((event) => event?.type === 'turn.completed')
  if (!normalized.toolCallId) {
    if (!terminal || !isSuccessfulTurnCompletedEvent(terminal)) {
      return fail(
        GOAL_EVIDENCE_CODES.TURN_NOT_COMPLETED,
        `turn ${normalized.turnId} has no successful turn.completed`,
      )
    }
  }
  const predicates = machineChecks
    .filter((check) => check.kind !== 'verification')
    .map((check) => ({ check, ...checkFor(check) }))
  const satisfied = []
  const unsatisfied = []
  // A passing host task verification is a stronger signal than a raw tool
  // result, but it still has to be asked for explicitly by the step.
  for (const check of machineChecks.filter((entry) => entry.kind === 'verification')) {
    const payload = payloadOf(terminal)
    const verification = payload.taskVerification
    const passed = isSuccessfulTurnCompletedEvent(terminal) && passingVerification(verification)
      && (!check.contractReceipt || (Array.isArray(verification?.checks) && verification.checks.some(entry =>
        entry.kind === check.checkKind && normalizePath(entry.cwd) === normalizePath(check.cwd) && SUCCESS_STATUSES.has(String(entry.status || '').toLowerCase()))))
    const label = checkFor(check).label
    if (passed) satisfied.push({ label, toolCallIds: [] })
    else unsatisfied.push(label)
  }
  for (const predicate of predicates) {
    const pool = predicate.check.kind === 'file' && predicate.check.contractReceipt
      ? toolEvents.filter(event => touchesContractFile(event, normalizePath(predicate.check.path))).slice(-1) : successful
    const matching = predicate.check.kind === 'command' && predicate.check.command
      ? latestExactCommandEvidence(predicate, timeline)
      : pool.filter((event) => isSuccessfulToolCompletedEvent(event) && predicate.test(event))
    if (matching.length > 0) satisfied.push({ label: predicate.label, toolCallIds: matching.map((event) => cleanId(payloadOf(event).toolCallId)).filter(Boolean) })
    else unsatisfied.push(predicate.label)
  }
  if (unsatisfied.length > 0) {
    return fail(
      GOAL_EVIDENCE_CODES.ACCEPTANCE_UNSATISFIED,
      `step acceptance not satisfied by turn ${normalized.turnId}: ${unsatisfied.join('; ')}`,
    )
  }


  // Citing a specific call must be a call that actually satisfies a check; an
  // unrelated success cannot be attached to a step it has nothing to do with.
  const citedId = normalized.toolCallId || ''
  if (citedId && satisfied.length > 0) {
    const relevant = satisfied.some((item) => item.toolCallIds.includes(citedId))
    if (!relevant) {
      return fail(
        GOAL_EVIDENCE_CODES.TOOL_CALL_IRRELEVANT,
        `tool call ${citedId} does not satisfy any acceptance condition of this step`,
      )
    }
  }
  return Object.freeze({
    verified: true,
    code: 'GOAL_EVIDENCE_VERIFIED',
    turnId: normalized.turnId,
    toolCallId: normalized.toolCallId || null,
    manualConfirmed: normalized.manualConfirmed === true,
    satisfied: Object.freeze(satisfied.map((item) => Object.freeze({
      label: item.label, toolCallIds: Object.freeze([...item.toolCallIds]),
    }))),
    acceptanceDeclared: plan.declared,
  })
}
