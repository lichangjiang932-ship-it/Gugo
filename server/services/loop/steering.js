import { inspectToolLoopModelResponse } from '../../core/toolLoopModelResponse.js'
import { assertContextRecoveryActive } from '../contextCompactionState.js'
import { modelAssistantHistoryMessage } from './runtimeState.js'
import { hasMutationExecutionIntent } from '../../utils/executionIntent.js'
import { attachJobBudget, createJobBudget, getJobBudget } from '../../utils/jobBudget.js'
import { createToolLoopGuard } from '../../utils/toolCallHarness.js'
import { createSubagentApprovalContext } from '../subagentApprovalContext.js'
import { LIVE_STEERING_GUARD_MARKER } from './heuristics/directoryReview.js'
import { MAX_INSTALL_ATTEMPT_SIGNATURES } from './heuristics/constants.js'
import { installAttemptSignature, isProbeLikeCall } from './heuristics/executionRecovery.js'
import { requestedArtifactOutputDirective } from './heuristics/htmlArtifactInput.js'
import { randomBytes } from 'node:crypto'
import { currentExistingFileEditExecution } from '../../core/existingFileEditPolicy.js'

export const MAX_OUTPUT_CONTINUATIONS = 2
const MAX_CONTINUED_TEXT_CHARS = 128_000
const CONTINUATION_MARKER = '[BOUNDED OUTPUT CONTINUATION]'

export function restoreOutputContinuation(value) {
  if (value == null) return { version: 1, attempts: 0, prefix: '' }
  if (value.version !== 1 || !Number.isSafeInteger(value.attempts)
    || value.attempts < 0 || value.attempts > MAX_OUTPUT_CONTINUATIONS
    || typeof value.prefix !== 'string' || value.prefix.length > MAX_CONTINUED_TEXT_CHARS) {
    throw Object.assign(new Error('The model output continuation checkpoint is invalid'), {
      code: 'MODEL_OUTPUT_CONTINUATION_STATE_INVALID', retryable: false,
    })
  }
  return { version: 1, attempts: value.attempts, prefix: value.prefix }
}

function joinContinuedText(prefix, next) {
  if (!prefix) return next
  if (next.startsWith(prefix)) return next
  for (let overlap = Math.min(prefix.length, next.length, 2048); overlap > 0; overlap -= 1) {
    if (prefix.endsWith(next.slice(0, overlap))) return prefix + next.slice(overlap)
  }
  return prefix + next
}

export function discardContinuedAnswer(s) {
  if (s.outputContinuation) s.outputContinuation.prefix = ''
}

export async function processOutputContinuation(s) {
  assertContextRecoveryActive(s.signal)
  const i = s.iteration
  const inspection = inspectToolLoopModelResponse(i.modelResult)
  const state = s.outputContinuation || (s.outputContinuation = restoreOutputContinuation())
  if (Array.isArray(i.rawToolCalls) && i.rawToolCalls.length) {
    if (state.prefix) {
      discardContinuedAnswer(s)
      s.convo.push({ role: 'system', content: CONTINUATION_MARKER + ' Tool work resumed after the cut response. Produce a fresh complete final answer from the updated evidence, not a continuation of obsolete prose.' })
    }
    return null
  }
  const content = String(i.content || '')
  if (!inspection.truncated && (content.trim() || !state.prefix)) {
    i.content = joinContinuedText(state.prefix, content)
    discardContinuedAnswer(s)
    return null
  }
  const combined = joinContinuedText(state.prefix, content)
  const withinTextLimit = combined.length <= MAX_CONTINUED_TEXT_CHARS
  if (withinTextLimit) state.prefix = combined
  if (content) s.convo.push(modelAssistantHistoryMessage(content, i.modelResult, { meta: { type: 'incomplete_model_output' } }))
  if (inspection.finishReason === 'length' && withinTextLimit
    && state.attempts < MAX_OUTPUT_CONTINUATIONS && s.iter + 1 < s.maxIters) {
    state.attempts += 1
    s.convo.push({
      role: 'system',
      content: CONTINUATION_MARKER + ' The previous response hit the output-token limit and is not a completed answer. Continue exactly from its ending without repeating prior text or adding a new introduction. Preserve every user requirement and finish the remaining work. Prefer smaller complete tool calls if tools are needed; do not repeat completed side effects.',
    })
    await s.persistTurn({ boundary: 'model-output-continuation' })
    await s.steeringController.acknowledge(i.steeringLeaseId)
    i.steeringLeaseId = null
    return { kind: 'continue' }
  }
  const result = await s.finishIncomplete({
    reason: 'model_output_truncated', code: 'MODEL_OUTPUT_TRUNCATED',
    missingRequirements: ['complete_model_response'], steeringLeaseId: i.steeringLeaseId,
  })
  return result.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: result }
}

const CANCEL_MUTATION_STEERING = /(?:^|[;；。，,\r\n])\s*(?:please\s+|请\s*)?(?:(?:skip|cancel|stop|avoid|drop|do\s+not|don't|no\s+longer)\s+(?:the\s+|that\s+|this\s+)?(?:shell|command|script|deploy|deployment|edit|write|mutation|modify|change|delete|run|executing|running)\b|(?:跳过|取消|停止|不要|别|不用|不再)(?:执行|运行|部署|修改|编辑|写入|改动|删除|跑))/iu

function optionalFunction(value, name) {
  if (value == null) return null
  if (typeof value !== 'function') throw new TypeError(`${name} must be a function`)
  return value
}

export function freshSteeringMessages(messages = [], appliedIds = []) {
  const seen = new Set(Array.from(appliedIds || [], (id) => String(id || '').trim()).filter(Boolean))
  return (Array.isArray(messages) ? messages : []).filter((message) => {
    const id = String(message?.id || '').trim()
    if (id && seen.has(id)) return false
    if (id) seen.add(id)
    return true
  })
}

export async function rethrowUnsettledSummaryFailure(s, error) {
  const cancelled = error?.name === 'AbortError' || s.signal?.aborted
  if (!cancelled && error?.code !== 'MODEL_REQUEST_OUTCOME_UNKNOWN' && error?.unsafeToReplay !== true) return
  const leaseId = s.iteration?.steeringLeaseId
  if (leaseId) {
    try { await s.steeringController.release(leaseId) } catch { /* retain the original failure; the lease remains unacknowledged */ }
  }
  throw error
}

/**
 * Own the durable steering lease lifecycle. A lease is acknowledged only
 * after the checkpoint containing its messages is durable; every failure
 * before that acknowledgement releases the lease for recovery.
 */
export function createSteeringController({
  claim = null,
  acknowledge = null,
  release = null,
  persist,
  appendAssistant = null,
  beforeFinalCompletion = null,
  onCompletionDeferred = null,
} = {}) {
  const claimLease = optionalFunction(claim, 'claim')
  const acknowledgeLease = optionalFunction(acknowledge, 'acknowledge')
  const releaseLease = optionalFunction(release, 'release')
  const persistState = optionalFunction(persist, 'persist')
  const appendCandidate = optionalFunction(appendAssistant, 'appendAssistant')
  const completionGate = optionalFunction(beforeFinalCompletion, 'beforeFinalCompletion')
  const completionDeferred = optionalFunction(onCompletionDeferred, 'onCompletionDeferred')

  const acknowledgeDurable = async (leaseId) => {
    if (leaseId && acknowledgeLease) await acknowledgeLease(leaseId)
  }

  const releaseClaim = async (leaseId) => {
    if (leaseId && releaseLease) await releaseLease(leaseId)
  }

  const persistAndAcknowledge = async (leaseId, persistOptions) => {
    try {
      if (persistState) await persistState(persistOptions)
      await acknowledgeDurable(leaseId)
    } catch (error) {
      await releaseClaim(leaseId)
      throw error
    }
  }

  const claimFresh = async (appliedIds = []) => {
    if (!claimLease) return { leaseId: null, messages: [] }
    const claimed = await claimLease()
    if (!claimed?.messages?.length) {
      return { leaseId: claimed?.leaseId || null, messages: [] }
    }
    const messages = freshSteeringMessages(claimed.messages, appliedIds)
    if (messages.length === 0 && claimed.leaseId) {
      // The checkpoint already contains these ids but the prior ACK was lost.
      await persistAndAcknowledge(claimed.leaseId)
    }
    return {
      leaseId: messages.length > 0 ? claimed.leaseId || null : null,
      messages,
    }
  }

  const completionGateAllowsFinish = async (details) => {
    if (!completionGate) return true
    const result = await completionGate(details)
    return typeof result === 'boolean' ? result : result?.closed !== false
  }

  const prepareCompletion = async ({
    text = '',
    leaseId = null,
    incomplete = false,
    reason = null,
    assistantMessage = null,
    deferForSteering = true,
  } = {}) => {
    if (!completionGate) return { closed: true, prepared: false }
    try {
      if (leaseId) {
        if (text && appendCandidate) appendCandidate(text, assistantMessage)
        if (persistState) await persistState()
        await acknowledgeDurable(leaseId)
      }
      const closed = await completionGateAllowsFinish({ text, incomplete, reason })
      // A safety stop may save a terminal checkpoint with steering still queued.
      // Preserve the lease check above, but do not start a fresh model request.
      if (!closed && !deferForSteering) return { closed: true, prepared: Boolean(leaseId) }
      if (!closed) {
        if (!leaseId) {
          if (text && appendCandidate) appendCandidate(text, assistantMessage)
          if (persistState) await persistState()
        }
        if (completionDeferred) completionDeferred()
      }
      return { closed, prepared: Boolean(leaseId) || !closed }
    } catch (error) {
      await releaseClaim(leaseId)
      throw error
    }
  }

  return Object.freeze({
    acknowledge: acknowledgeDurable,
    claimFresh,
    completionGateAllowsFinish,
    persistAndAcknowledge,
    prepareCompletion,
    release: releaseClaim,
  })
}

export function applySteeringDirectiveContracts(s, content = '') {
  const steeringText = String(content || '').trim()
  if (!steeringText) return
  if (requestedArtifactOutputDirective(steeringText).hasDirective) {
    s.activeArtifactOutputPrompt = steeringText
  }
  s.refreshArtifactContractFromSteering(steeringText)
  s.requestedMutationContract.steer(steeringText)
  s.taskWork?.acceptance?.steer(steeringText)
  if (hasMutationExecutionIntent(steeringText)) {
    s.mutationSteeringPending = true
    s.verifiedRecoveredMutationObserved = false
    s.recoveredMutationVerificationPending = false
  } else if (CANCEL_MUTATION_STEERING.test(steeringText)) {
    s.mutationExecutionRequested = false
    s.mutationSteeringPending = false
  }
}

export function applyResumeSteering(s, content = '') {
  const steeringText = String(content || '').trim()
  if (!steeringText) return
  clearScopedReadReferences()
  s.taskWork?.steer()
  discardContinuedAnswer(s)
  s.repeatCallGuard.reset()
  s.loopGuard.resetRepetition?.()
  s.pendingRepeatCallReminder = null
  if (!s.hasRuntimeMarker(LIVE_STEERING_GUARD_MARKER)) {
    s.convo.push({
      role: 'system',
      content: `${LIVE_STEERING_GUARD_MARKER} The user sent a new message. Read the latest user message carefully and decide the next step; newer user direction takes precedence.`,
    })
  }
  applySteeringDirectiveContracts(s, steeringText)
}

export function installSteeringMessageRuntime(s) {
  s.appendSteeringMessages = (messages = []) => {
    if (!messages.length) return 0
    clearScopedReadReferences()
    s.taskWork?.steer()
    discardContinuedAnswer(s)
    s.repeatCallGuard.reset()
    s.loopGuard.resetRepetition?.()
    s.pendingRepeatCallReminder = null
    if (!s.hasRuntimeMarker(LIVE_STEERING_GUARD_MARKER)) {
      s.convo.push({
        role: 'system',
        content: `${LIVE_STEERING_GUARD_MARKER} The user sent a new message while this task was running. Read the latest user message carefully and decide the next step; newer user direction takes precedence.`,
      })
    }
    for (const steering of messages) {
      const id = String(steering?.id || '').trim()
      if (id) s.appliedSteeringIds.add(id)
      s.convo.push({ role: 'user', content: steering.content })
      applySteeringDirectiveContracts(s, steering?.content)
    }
    return messages.length
  }
}

export function initializeExecutionBudget(s, resolveExecutionBudgetOptions) {
  s.restoredBudget = s.restoredState?.budget && typeof s.restoredState.budget === 'object'
    ? {
        maxTotalCalls: s.restoredState.budget.maxTotalCalls,
        maxWallMs: s.restoredState.budget.maxWallMs,
        maxModelCalls: s.restoredState.budget.maxModelCalls,
        maxModelTokens: s.restoredState.budget.maxModelTokens,
        maxCostUsd: s.restoredState.budget.maxCostUsd,
        initialUsed: s.restoredState.budget.used,
        initialElapsedMs: s.restoredState.budget.elapsed,
        initialModelMs: s.restoredState.budget.modelMs,
        initialModelCalls: s.restoredState.budget.modelCalls,
        initialModelTokens: s.restoredState.budget.modelTokens,
        initialCostUsd: s.restoredState.budget.costUsd,
        initialCostEvidenceComplete: s.restoredState.budget.costEvidenceComplete,
      }
    : undefined
  const usesSharedJobBudget = s.job && s.job.origin !== 'chat'
  const options = resolveExecutionBudgetOptions(s.job, s.restoredBudget)
  s.budget = s.runtimeBudget || (usesSharedJobBudget
    ? (getJobBudget(s.job) || attachJobBudget(s.job, options))
    : createJobBudget(options))
}

export function installConvergenceRuntime(s) {

  s.subagentApprovalContext = s.approvalContext || createSubagentApprovalContext()
  s.loopGuard = createToolLoopGuard({
    maxRepeatedCalls: 2,
    maxConsecutiveErrors: 20,
    maxSameToolFailures: 20,
    initialState: s.restoredState?.loopGuard,
  })
  s.rememberInstallAttempt = (signature) => {
    if (!signature) return
    s.executionConvergence.installAttempts = s.executionConvergence.installAttempts
      .filter((item) => item !== signature)
    s.executionConvergence.installAttempts.push(signature)
    s.executionConvergence.installAttempts = s.executionConvergence.installAttempts
      .slice(-MAX_INSTALL_ATTEMPT_SIGNATURES)
  }
  s.convergenceBlockFor = (call) => {
    if (!s.executionConvergenceEnabled || !s.executionConvergence.interventionActive) return null
    if (s.loopPolicyMode === 'light') return null
    if (isProbeLikeCall(call)) {
      return {
        ok: false,
        code: 'execution_convergence_probe_blocked',
        error: 'The call was blocked because this execution task already spent several rounds on environment or inspection probes without producing the requested output.',
        retryable: false,
        blockedKind: 'probe',
        hint: 'Stop creating or running inspection scripts. Execute the requested mutation or artifact generation now, then verify its actual output.',
      }
    }
    const signature = installAttemptSignature(call)
    if (signature && s.executionConvergence.installAttempts.includes(signature)) {
      return {
        ok: false,
        code: 'execution_convergence_install_blocked',
        error: `The repeated dependency installation (${signature}) was blocked after the task failed to converge.`,
        retryable: false,
        blockedKind: 'repeated_install',
        hint: 'Use the dependency state already observed and execute the requested output-producing command. Only report a blocker when a concrete execution error proves the dependency is unusable.',
      }
    }
    return null
  }
}

const READ_VERSION_PREFIX = 'read:'
const READ_VERSION = /^read:[A-Za-z0-9_-]{22}$/u
const READ_SHA = /^[a-f0-9]{64}$/u
const readIssuer = Symbol('scopedReadIssuer')

export const usesScopedReadReference = value => typeof value === 'string' && value.startsWith(READ_VERSION_PREFIX)

function usableReadReceipt(receipt) {
  return receipt?.ok === true && receipt.executed !== false && !receipt.dryRun && !receipt.dry_run
    && !receipt.truncated && !receipt._truncated && !receipt.largeFileSlice && !receipt.mimeType && !receipt.extractionStatus
    && ['workspace', 'grant'].includes(receipt.scope)
    && typeof receipt.absolutePath === 'string' && READ_SHA.test(receipt.sha256 || '')
    && typeof receipt.content === 'string' && receipt.content.length > 0
}

/** A newer real read invalidates an older reference as soon as dispatch starts. */
export function beginScopedVersionRead(targetPath) {
  const execution = currentExistingFileEditExecution()
  const target = execution?.binding?.lookup(targetPath)
  if (!target) return null
  const reads = execution.readVersionsFor(readIssuer)
  const ticket = Object.freeze({ execution, target })
  reads.set(target.full, { ticket })
  return ticket
}

/** Issue only from the actual authorized adapter return, not from transcript data. */
export function exposeScopedReadReference(result, ticket) {
  const execution = currentExistingFileEditExecution()
  if (!execution || execution !== ticket?.execution || !usableReadReceipt(result)
    || result.absolutePath !== ticket.target?.full) return result
  const reads = execution.readVersionsFor(readIssuer)
  if (reads.get(ticket.target.full)?.ticket !== ticket
    || execution.binding.lookup(ticket.target.full)?.identity !== ticket.target.identity) return result
  const reference = `${READ_VERSION_PREFIX}${randomBytes(16).toString('base64url')}`
  reads.set(ticket.target.full, Object.freeze({ reference, sha256: result.sha256 }))
  return { ...result, version_ref: reference }
}

/** Deliberately non-durable: after restart, a new read is required for a short reference. */
export function resolveScopedReadReference({ targetPath, reference }) {
  if (typeof reference !== 'string' || !READ_VERSION.test(reference)) return null
  const execution = currentExistingFileEditExecution()
  const target = execution?.binding?.lookup(targetPath)
  const proof = target && execution.readVersionsFor(readIssuer).get(target.full)
  return proof?.reference === reference ? proof.sha256 : null
}

export function invalidateScopedReadTarget(targetPath) {
  const execution = currentExistingFileEditExecution()
  const target = execution?.binding?.lookup(targetPath)
  if (target) execution.readVersionsFor(readIssuer).delete(target.full)
}

export function clearScopedReadReferences() {
  const execution = currentExistingFileEditExecution()
  execution?.readVersionsFor(readIssuer).clear()
}
