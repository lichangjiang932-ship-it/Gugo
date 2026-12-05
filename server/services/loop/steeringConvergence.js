import { discardContinuedAnswer } from './outputContinuation.js'
import { hasMutationExecutionIntent } from '../../utils/executionIntent.js'
import { attachJobBudget, createJobBudget, getJobBudget } from '../../utils/jobBudget.js'
import { createToolLoopGuard } from '../../utils/toolCallHarness.js'
import { createSubagentApprovalContext } from '../subagentApprovalContext.js'
import { LIVE_STEERING_GUARD_MARKER, MAX_INSTALL_ATTEMPT_SIGNATURES, installAttemptSignature, requestedArtifactOutputDirective } from '../toolLoopHeuristics.js'

const CANCEL_MUTATION_STEERING = /(?:^|[;；。，,\r\n])\s*(?:please\s+|请\s*)?(?:(?:skip|cancel|stop|avoid|drop|do\s+not|don't|no\s+longer)\s+(?:the\s+|that\s+|this\s+)?(?:shell|command|script|deploy|deployment|edit|write|mutation|modify|change|delete|run|executing|running)\b|(?:跳过|取消|停止|不要|别|不用|不再)(?:执行|运行|部署|修改|编辑|写入|改动|删除|跑))/iu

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
  const { isProbeLikeCall } = s.d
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
    // In light loop policy mode (frontier tool-capable models), convergence
    // stays advisory-only so multi-round codebase exploration is never aborted.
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
