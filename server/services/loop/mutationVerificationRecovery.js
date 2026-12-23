import { createHash } from 'node:crypto'
import path from 'node:path'
import { isCommandExecutionTool } from './heuristics/capabilityChecks.js'
import { extractMutationTargets } from './heuristics/deletionTargets.js'
import { isLocalMutationCall } from './heuristics/mutationClassification.js'
import { canRestoreDeferredTool } from './toolDiscovery.js'
import { currentTurnMessageStart, modelAssistantHistoryMessage } from './runtimeState.js'
import { getDynamicToolRegistrationId } from '../../utils/toolSchemaDynamicRegistry.js'
import { getBoundRuntimeTool } from '../../core/runtimeCapabilityState.js'
import { getBuiltinSpec, getToolMetadata } from '../../utils/toolSchemaCatalog.js'
import { buildAssistantToolCallsMessage, normalizeToolCalls } from '../../utils/toolCallHarness.js'
import { PROJECT_SCOPE_TARGET } from './heuristics/constants.js'
import { buildJobToolIdempotencyKey } from './heuristics/capabilityChecks.js'
import { normalizeMutationTarget, targetsMatch } from './heuristics/mutationClassification.js'
import { toolNameFromSpec } from './heuristics/htmlArtifactInput.js'

export const MAX_AUTOMATIC_VERIFICATION_CALLS = 24
const MAX_TARGET_ATTEMPTS = 2
const MAX_BATCH_CALLS = 4
const HASH = /^[a-f0-9]{64}$/u

function freshState(generation = 0) {
  return { version: 1, generation, totalCalls: 0, completedCalls: 0, progressEvents: 0, pendingCount: 0, iterationLimit: 0, attempts: [], blockedFingerprints: [] }
}

export function restoreMutationVerificationRecovery(value) {
  if (value == null) return freshState()
  const invalid = () => ({ ...freshState(), totalCalls: MAX_AUTOMATIC_VERIFICATION_CALLS, invalid: true })
  if (value.version !== 1 || value.invalid === true || !Array.isArray(value.attempts)
    || value.attempts.length > MAX_AUTOMATIC_VERIFICATION_CALLS) return invalid()
  const state = freshState()
  for (const key of ['generation', 'totalCalls', 'completedCalls', 'progressEvents', 'pendingCount', 'iterationLimit']) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) return invalid()
    state[key] = value[key]
  }
  if (state.totalCalls > MAX_AUTOMATIC_VERIFICATION_CALLS || state.completedCalls > state.totalCalls
    || state.progressEvents > state.completedCalls) return invalid()
  const seen = new Set()
  for (const entry of value.attempts) {
    if (!HASH.test(entry?.fingerprint || '') || seen.has(entry.fingerprint)
      || !Number.isInteger(entry.count) || entry.count < 1 || entry.count > MAX_TARGET_ATTEMPTS) return invalid()
    seen.add(entry.fingerprint)
    state.attempts.push({ fingerprint: entry.fingerprint, count: entry.count })
  }
  if (state.attempts.reduce((sum, entry) => sum + entry.count, 0) !== state.totalCalls) return invalid()
  const blocked = value.blockedFingerprints ?? []
  if (!Array.isArray(blocked) || blocked.length > MAX_AUTOMATIC_VERIFICATION_CALLS
    || blocked.some((fingerprint) => !HASH.test(fingerprint))) return invalid()
  state.blockedFingerprints = [...new Set(blocked)]
  return state
}

export function resetMutationVerificationRecovery(value) {
  const previous = restoreMutationVerificationRecovery(value)
  if (previous.generation >= Number.MAX_SAFE_INTEGER) return previous
  return freshState(previous.generation + 1)
}

function pendingCount(s) {
  return (s.pendingMutationTargets?.size || 0) + (s.pendingDeletionTargets?.size || 0)
}

function canonicalReadbackTool(s, name, args) {
  if (!['read_file', 'list_directory', 'git_status'].includes(name)) return false
  const userId = s?.job?.userId || null
  if (getDynamicToolRegistrationId(name, { userId })) return false
  const bound = getBoundRuntimeTool(name)
  if (bound && (bound.name !== name || bound.spec !== getBuiltinSpec(name) || typeof bound.exec === 'function')) return false
  const metadata = getToolMetadata(name, { args, userId })
  return metadata.origin === 'builtin' && metadata.isReadOnly === true
}

// The host can verify a write even when a compact model request omitted
// the reader. Select only this turn's projected schema, never a global one.
export function verificationToolSpec(s, name) {
  if (!['git_status', 'list_directory', 'read_file'].includes(name)) return null
  const active = s.activeToolSpecs?.find(spec => toolNameFromSpec(spec) === name)
  if (active) return active
  const deferred = s.eligibleFallbackToolSpecs?.find(spec => toolNameFromSpec(spec) === name)
  return deferred && canRestoreDeferredTool(s, deferred) ? deferred : null
}

function canUseTool(s, name, args) {
  // A status inventory can include pre-existing credentials. Do not turn its
  // filenames into automatic content disclosure; keep those targets pending.
  if (name === 'read_file') {
    const filename = String(args?.path || '').replaceAll('\\', '/').split('/').at(-1) || ''
    if (/^(?:\.env(?:\..*)?|\.?credentials(?:\..*)?|settings\.ya?ml|.*\.(?:pem|key|pfx|p12))$/iu.test(filename)) return false
  }
  if (s.explicitToolFree || s.disabledToolValidationError?.(name)) return false
  try {
    return Boolean(verificationToolSpec(s, name)) && canonicalReadbackTool(s, name, args)
  } catch { return false }
}

function remainingCallBudget(s) {
  const budget = s.budget?.snapshot?.()
  if (!budget) return 0
  for (const key of ['used', 'maxTotalCalls', 'elapsed', 'maxWallMs', 'modelCalls', 'maxModelCalls', 'modelTokens', 'maxModelTokens']) {
    if (!Number.isSafeInteger(budget[key]) || budget[key] < 0) return 0
  }
  if (budget.maxWallMs > 0 && budget.elapsed >= budget.maxWallMs) return 0
  // Reaching a model limit forbids the next model request, not an already
  // authorized host readback. An actual over-budget stop still stands.
  if (budget.maxModelCalls > 0 && budget.modelCalls > budget.maxModelCalls) return 0
  if (budget.maxModelTokens > 0 && budget.modelTokens > budget.maxModelTokens) return 0
  return Math.max(0, Math.floor(budget.maxTotalCalls - budget.used))
}

function targetEpoch(s, target) {
  let epoch = 0
  for (const [candidate, value] of s.taskWork?.mutationEpochs() || []) {
    if (candidate === PROJECT_SCOPE_TARGET || targetsMatch(candidate, target)) epoch = Math.max(epoch, value)
  }
  return epoch
}

function requestFingerprint(s, name, args, target) {
  return createHash('sha256').update(JSON.stringify([name, args, targetEpoch(s, target)])).digest('hex')
}

// A workspace-wide epoch cannot prove that a missing file reappeared.
// Persist this key with the existing recovery budget until a concrete write.
function missingPathFingerprint(s, target) {
  const root = s.verificationProjectDirectory || s.executionScope?.projectDirectory || ''
  const absolute = path.resolve(root, normalizeMutationTarget(target))
  const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  return createHash('sha256').update(JSON.stringify(['missing_path', key])).digest('hex')
}

export function captureMutationVerificationIntent(call, state = null) {
  if (!call?.verificationRecoveryKey) return () => null
  const name = call.name
  const fingerprint = call.verificationRecoveryKey
  const argumentKey = (args) => JSON.stringify(Object.entries(args || {}).sort(([left], [right]) => left.localeCompare(right)))
  const expectedArgs = argumentKey(call.args)
  return (currentName, args) => currentName === name && argumentKey(args) === expectedArgs
    && (!state || state.mutationVerificationRecovery?.attempts.some((entry) => entry.fingerprint === fingerprint))
    && canonicalReadbackTool(state, name, args) ? null : {
    ok: false, denied: true, policyDenied: true, retryable: false,
    code: 'automatic_verification_scope_changed',
    error: 'An automatic readback must retain its canonical builtin implementation, exact tool, path and read scope. The changed call was not executed.',
  }
}

function unknownCommandsBelongToProject(s, root) {
  const calls = new Map()
  // A new "continue" has no shell call of its own. Only inherit a project
  // inventory when every paired prior workspace mutation ran in this root.
  const inherited = s.inheritedLocalMutationContinuation && s.recoveredMutationVerificationPending
    ? s.recoveredHistoricalTargets?.workspaceCommandRoots || [] : []
  if (inherited.some(cwd => typeof cwd !== 'string' || !path.isAbsolute(cwd) || !targetsMatch(cwd, root))) return false
  let witnessed = inherited.length > 0
  const messages = s.convo || []
  const start = currentTurnMessageStart(messages, { steeringCount: s.appliedSteeringIds?.size })
  for (const message of messages.slice(start)) {
    for (const wire of message?.role === 'assistant' && Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      const name = wire.function?.name || wire.name
      if (!isCommandExecutionTool({ name })) continue
      try {
        const raw = wire.function?.arguments ?? wire.args
        calls.set(wire.id, { name, args: typeof raw === 'string' ? JSON.parse(raw) : raw })
      } catch { return false }
    }
    if (message.role !== 'tool' || !calls.has(message.tool_call_id)) continue
    const call = calls.get(message.tool_call_id)
    let result
    try { result = JSON.parse(message.content) } catch { return false }
    // A command which never ran has no workspace effects. A known nonzero
    // exit can have effects, so check its root too, but never count it as a
    // successful command. Ambiguous outcomes still block automatic recovery.
    if (result?.executed === false || result?.policyDenied === true || result?.denied === true
      || result?.code === 'SHELL_PATH_NOT_AUTHORIZED') continue
    if (result?.ok !== true && !(result?.ok === false && Number.isInteger(result.exitCode) && result.exitCode !== 0)) return false
    if (!extractMutationTargets(call, result).has(PROJECT_SCOPE_TARGET)) continue
    const cwd = result.executionCwd || result.cwd || call.args?.cwd
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !targetsMatch(cwd, root)) return false
    if (result.ok === true) witnessed = true
  }
  return witnessed
}

function parentListing(target) {
  const separator = target.lastIndexOf('/')
  const parent = separator < 0 ? '.' : separator === 0 ? '/'
    : separator === 2 && /^[a-z]:\//iu.test(target) ? target.slice(0, 3) : target.slice(0, separator)
  return { path: parent, limit: 500 }
}

function recoveryPlan(s, state, limit) {
  const ceiling = Math.min(MAX_BATCH_CALLS, MAX_AUTOMATIC_VERIFICATION_CALLS - state.totalCalls, limit)
  if (!Number.isSafeInteger(ceiling) || ceiling < 1) return []
  const proposed = new Map()
  const add = (name, target, args, maxAttempts = MAX_TARGET_ATTEMPTS) => {
    if (proposed.size >= ceiling) return
    if (!canUseTool(s, name, args)) return
    if (name === 'read_file' && state.blockedFingerprints.includes(missingPathFingerprint(s, target))) return
    const fingerprint = requestFingerprint(s, name, args, target)
    if (state.blockedFingerprints.includes(fingerprint)) return
    if ((state.attempts.find((entry) => entry.fingerprint === fingerprint)?.count || 0) >= maxAttempts) return
    proposed.set(fingerprint, { name, args, fingerprint })
  }
  // Resolve the inventory before scheduling individual reads. A single
  // cleanup can remove dozens of temporary files in the same directory.
  if (s.pendingMutationTargets?.has(PROJECT_SCOPE_TARGET)) {
    const cwd = s.verificationProjectDirectory || s.executionScope?.projectDirectory || s.outputDirectoryContext?.projectDirectory
    if (typeof cwd === 'string' && path.isAbsolute(cwd) && unknownCommandsBelongToProject(s, cwd)) {
      if (s.workspaceFsBaseline && !s.workspaceGitBaseline) add('list_directory', PROJECT_SCOPE_TARGET, { path: cwd, limit: 500 })
      else add('git_status', PROJECT_SCOPE_TARGET, { cwd })
    }
  }
  for (const target of s.pendingCleanupTargets || []) {
    if (!s.pendingMutationTargets.has(target)) continue
    add('list_directory', PROJECT_SCOPE_TARGET, parentListing(target), 1)
    if (proposed.size >= ceiling) break
  }
  if (proposed.size > 0) return [...proposed.values()]
  for (const value of s.pendingMutationTargets || []) {
    const target = normalizeMutationTarget(value)
    if (!target || target === PROJECT_SCOPE_TARGET) continue
    add('read_file', target, { path: target })
    if (proposed.size >= ceiling) return [...proposed.values()]
  }
  for (const value of s.pendingDeletionTargets || []) {
    const target = normalizeMutationTarget(value)
    if (!target || target === PROJECT_SCOPE_TARGET || target.endsWith('/')) continue
    add('list_directory', target, parentListing(target))
    if (proposed.size >= ceiling) break
  }
  return [...proposed.values()]
}

function inspectionPlan(s, state, mode) {
  if (s.job?.origin !== 'chat' || s.approvalMode === 'plan' || s.explicitReadOnlyConstraint || s.explicitToolFree
    || !s.mutationExecutionRequested || !s.mutationExecutionObserved || s.iteration?.hostAnswerOnly
    || s.iter + 2 >= s.maxIters || s.appliedSteeringIds?.size) return []
  const args = mode === 'missing_target'
    ? s.taskWork?.missingTarget(s.requestedMutationContract.missing()) : s.taskWork?.inspection()
  if (!args || !canUseTool(s, 'read_file', args)) return []
  const fingerprint = requestFingerprint(s, 'read_file', args, args.path)
  if (state.blockedFingerprints.includes(missingPathFingerprint(s, args.path))) return []
  if (state.blockedFingerprints.includes(fingerprint) || state.attempts.some(entry => entry.fingerprint === fingerprint)) return []
  return [{ name: 'read_file', args, fingerprint }]
}

/** Schedule host-owned reads through the ordinary checkpoint/permission/tool pipeline. */
export async function scheduleMutationVerificationRecovery(s, {
  content = '', steeringLeaseId = null, atBoundary = false, mode = 'readback', guidance = null,
} = {}) {
  if (s.signal?.aborted) throw s.signal.reason || Object.assign(new Error('Turn cancelled'), { name: 'AbortError' })
  const state = s.mutationVerificationRecovery
  if (!state || state.invalid || s.checkpointCalls?.length
    || s.taskWork?.exhausted() || Boolean(s.hasPendingTaskVerificationRepair?.()) !== (mode === 'diagnostic')
    || (mode === 'readback' && !pendingCount(s))
    || s.restoredModelInvocation || s.modelInvocation?.status === 'in_flight'
    || s.compactionCheckpoint?.modelInvocation?.status === 'in_flight') return false
  const limit = Math.min(MAX_BATCH_CALLS, MAX_AUTOMATIC_VERIFICATION_CALLS - state.totalCalls, remainingCallBudget(s))
  if (!Number.isSafeInteger(limit) || limit < 1) return false
  const plan = mode === 'readback' ? recoveryPlan(s, state, limit) : inspectionPlan(s, state, mode)
  if (!plan.length) return false
  const calls = plan.map(({ name, args, fingerprint }) => {
    state.totalCalls += 1
    const entry = state.attempts.find((candidate) => candidate.fingerprint === fingerprint)
    if (entry) entry.count += 1
    else state.attempts.push({ fingerprint, count: 1 })
    const id = 'host_verify_' + createHash('sha256').update(JSON.stringify([
      s.job?.id, s.step?.id, state.generation, state.totalCalls, fingerprint,
    ])).digest('hex').slice(0, 32)
    return { id, type: 'function', function: { name, arguments: JSON.stringify(args) }, verificationRecoveryKey: fingerprint }
  })
  const recoverySpecs = [...new Set(plan.map(item => verificationToolSpec(s, item.name)))]
  s.checkpointCalls = normalizeToolCalls(calls, { toolSpecs: recoverySpecs }).map((call, index) => ({
    ...call,
    verificationRecoveryKey: calls[index].verificationRecoveryKey,
    idempotencyKey: buildJobToolIdempotencyKey({ jobId: s.job?.id, stepId: s.step?.id, toolCallId: call.id }),
    checkpointStatus: 'pending', checkpointApprovalId: null,
    checkpointPolicyProvenance: null, checkpointHookAuthorizationProvenance: null,
  }))
  state.pendingCount = pendingCount(s)
  const neededLimit = s.iter + (atBoundary ? 2 : 3)
  if (neededLimit > s.maxIters) {
    s.maxIters = neededLimit
    state.iterationLimit = neededLimit
  }
  s.finalText = ''
  s.finalCheckpointPersisted = false
  if (content) s.convo.push(modelAssistantHistoryMessage(content, s.iteration?.modelResult))
  const instruction = mode === 'diagnostic' ? s.taskWork.repairPrompt() : guidance
  s.convo.push({ role: 'system', content: instruction || '[POST-MUTATION VERIFICATION REQUIRED] [HOST POST-MUTATION READBACK] The host is checking the exact pending paths with authorized read-only tools. These are verification requests, not proof of success. Read failures, incomplete directory listings and format-validation failures remain pending; do not rerun generation scripts merely to verify an existing file. Pending readback request data: ' + JSON.stringify(plan.map(({ name, args }) => ({ name, args }))) })
  s.convo.push(buildAssistantToolCallsMessage(s.checkpointCalls, ''))
  s.d.observeToolCalls(s.progressState, s.checkpointCalls)
  // The planned calls and consumed recovery allowance are one durable fence.
  await s.persistTurn({ boundary: 'mutation-verification-scheduled' })
  if (steeringLeaseId) await s.steeringController.acknowledge(steeringLeaseId)
  if (typeof s.onToolCall === 'function') {
    for (const call of s.checkpointCalls) await s.onToolCall(call)
  }
  await s.emitToolProgress('tools_scheduled')
  return true
}

export function recordMutationVerificationRecoveryOutcome(s, call, result) {
  const state = s.mutationVerificationRecovery
  if (!state) return
  if (state.blockedFingerprints.length && result?.ok === true && result.executed !== false
    && !result.dryRun && !result.dry_run && !result.requiresUserVerification && !result.denied
    && isLocalMutationCall(call, s.executionScope)) {
    const writes = extractMutationTargets(call, result)
    writes.delete(PROJECT_SCOPE_TARGET)
    if (writes.size) {
      const keys = new Set([...writes].map(target => missingPathFingerprint(s, target)))
      state.blockedFingerprints = state.blockedFingerprints.filter(key => !keys.has(key))
    }
  }
  // A conclusive format/permission rejection is feedback for repair, not a
  // reason to repeat the same unchanged read. A later target mutation gets a
  // new fingerprint; an explicit manual retry gets a fresh bounded allowance.
  // The host's own scope fence (a changed automatic read) says nothing about the
  // file; counting it as a blocked read would disable automatic verification of
  // that target for the rest of the turn.
  const hostFence = result?.code === 'automatic_verification_scope_changed'
  const blockedRead = !hostFence && (result?.code === 'PATH_NOT_FOUND' || result?.formatValidated === false || result?.denied === true
    || result?.policyDenied === true || result?.requiresUserVerification === true
    || (result?.extractionStatus && result.extractionStatus !== 'text'))
  if (call?.name === 'read_file' && blockedRead) {
    for (const target of s.pendingMutationTargets || []) {
      if (!targetsMatch(target, call.args?.path, s.executionScope)) continue
      const fingerprint = result.code === 'PATH_NOT_FOUND'
        ? missingPathFingerprint(s, target)
        : requestFingerprint(s, 'read_file', { path: normalizeMutationTarget(target) }, target)
      if (!state.blockedFingerprints.includes(fingerprint) && state.blockedFingerprints.length < MAX_AUTOMATIC_VERIFICATION_CALLS) {
        state.blockedFingerprints.push(fingerprint)
      }
    }
  }
  if (call?.name === 'git_status' && result?.ok === false && !hostFence
    && HASH.test(call?.verificationRecoveryKey || '')
    && !state.blockedFingerprints.includes(call.verificationRecoveryKey)
    && state.blockedFingerprints.length < MAX_AUTOMATIC_VERIFICATION_CALLS) {
    state.blockedFingerprints.push(call.verificationRecoveryKey)
  }
  if (!HASH.test(call?.verificationRecoveryKey || '')
    || !state.attempts.some((entry) => entry.fingerprint === call.verificationRecoveryKey)) return
  state.completedCalls = Math.min(state.totalCalls, state.completedCalls + 1)
  const remaining = pendingCount(s)
  if (remaining < state.pendingCount) state.progressEvents += 1
  state.pendingCount = remaining
}
