import { discardContinuedAnswer } from './outputContinuation.js'
import { hasMutationExecutionIntent } from '../../utils/executionIntent.js'
import { attachJobBudget, createJobBudget, getJobBudget } from '../../utils/jobBudget.js'
import { createToolLoopGuard } from '../../utils/toolCallHarness.js'
import { createSubagentApprovalContext } from '../subagentApprovalContext.js'
import { LIVE_STEERING_GUARD_MARKER, MAX_INSTALL_ATTEMPT_SIGNATURES, installAttemptSignature, requestedArtifactOutputDirective, isProbeLikeCall } from '../toolLoopHeuristics.js'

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
  } = {}) => {
    if (!completionGate) return { closed: true, prepared: false }
    try {
      if (leaseId) {
        if (text && appendCandidate) appendCandidate(text, assistantMessage)
        if (persistState) await persistState()
        await acknowledgeDurable(leaseId)
      }
      const closed = await completionGateAllowsFinish({ text, incomplete, reason })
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

export function installSteeringMessageRuntime(s) {
  s.appendSteeringMessages = (messages = []) => {
    if (!messages.length) return 0
    discardContinuedAnswer(s)
    s.repeatCallGuard.reset()
    s.loopGuard.resetRepetition?.()
    s.pendingRepeatCallReminder = null
    if (!s.hasRuntimeMarker(LIVE_STEERING_GUARD_MARKER)) {
      s.convo.push({
        role: 'system',
        content: `${LIVE_STEERING_GUARD_MARKER} The user sent steering updates while this task was running. Apply them now; newer user direction takes precedence.`,
      })
    }
    for (const steering of messages) {
      const id = String(steering?.id || '').trim()
      if (id) s.appliedSteeringIds.add(id)
      s.convo.push({ role: 'user', content: steering.content })
      if (requestedArtifactOutputDirective(steering.content).hasDirective) {
        s.activeArtifactOutputPrompt = String(steering.content || '').trim()
      }
      s.refreshArtifactContractFromSteering(steering.content)
      s.requestedMutationContract.steer(steering.content)
      const steeringText = String(steering?.content || '')
      if (hasMutationExecutionIntent(steeringText)) {
        s.mutationSteeringPending = true
        s.verifiedRecoveredMutationObserved = false
        s.recoveredMutationVerificationPending = false
      } else if (CANCEL_MUTATION_STEERING.test(steeringText)) {
        s.mutationExecutionRequested = false
        s.mutationSteeringPending = false
      }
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
