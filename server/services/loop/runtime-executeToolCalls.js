import { discardDshAdapterApprovalProof } from '../../utils/dshAdapterApprovalProof.js'
import { TOOL_OUTSIDE_ALLOWLIST } from '../../../shared/turnToolAllowlist.js'
import { assertRuntimeStage } from './runtimeContract.js'
import { unchangedVerification } from './repairProgression.js'
import { captureMutationVerificationIntent, verificationToolSpec } from './mutationVerificationRecovery.js'
import { localizeForState as localize } from './incompleteTerminalPresentation.js'
import { recordKnownFilePaths, validateReadBeforeOverwrite } from './localReadEvidenceGate.js'
import { policyRefusal, toolFreeResponseError, toolStopBoundary, pptxExecutionInputError, preparePptxRepairToolInput, withNativePptxPreflightReceipt, createSideEffectExecution } from './runtimeToolStop.js'
import {
  resolveFreshAuthorization,
  resolveResumedAuthorization,
  revalidateAuthorization,
} from './toolCallAuthorization.js'
import {
  createCallSideEffectBoundary,
  createDynamicRegistrationGuard,
  createToolAuthorizationContext,
  createToolAuditLifecycle,
  executeAuthorizedTool,
  finalizeToolCallOutcome,
  truncatedToolOutcome,
} from './runtime-toolCallExecution.js'
import { isLoopPauseResult } from '../../utils/agenticToolSpecs.js'
import { executeToolWithRetry, normalizeToolError, validateToolCall } from '../../utils/toolCallHarness.js'
import { createToolAbortScope } from '../../utils/toolCancellation.js'
import { isFileArtifactTool } from '../artifactIntent.js'
import { canMountDeferredTool, deferredBuiltinSpec, mountCalledBuiltin } from './toolDiscovery.js'
import { createSideEffectScope } from '../sideEffectExecutionScope.js'
import { SIDE_EFFECT_LEDGER_CONFLICT, SIDE_EFFECT_OUTCOME_UNKNOWN, sideEffectRecoveryBlock } from '../sideEffectRecoveryError.js'
import { rememberApprovedSubagentCall } from '../subagentApprovalContext.js'
import { contradictedCapabilityClarification, isSuccessfulToolResult, supportsIdempotentResume } from './heuristics/capabilityChecks.js'
import { executeServerTool } from './heuristics/toolExecutor.js'
import { toolNameFromSpec } from './heuristics/htmlArtifactInput.js'
import { matchesDynamicToolRegistration } from '../../utils/toolSchemaCatalog.js'
import { CHECKPOINT_FLUSH_ERROR_CODE } from './compactionCheckpoint.js'
import { runPostTool, runPreTool } from './executeToolCalls.js'
import { isTrustedInternalLoopPrincipal } from './executionScope.js'
import { normalizeArtifactIdList } from './runtimeState.js'
import { installToolFailureRecovery } from './executeToolCalls.js'

import { deliveryCue } from './deliverySource.js'

async function prepareToolCallExecution(s, call) {
  if (s.signal?.aborted) {
    const reason = s.signal.reason
    throw reason instanceof Error
      ? reason
      : Object.assign(new Error('Turn cancelled'), { name: 'AbortError' })
  }
  const policyError = s.disabledToolValidationError(call.name)
  const outsideAllowlist = policyError?.code === TOOL_OUTSIDE_ALLOWLIST ? policyError : null
  const inputResolutionError = call.parseError || (s.explicitToolFree || outsideAllowlist ? null : preparePptxRepairToolInput(s, call))
  const automaticVerification = Boolean(call.verificationRecoveryKey)
  const verificationIntentError = captureMutationVerificationIntent(call, s)
  const preparedCall = outsideAllowlist || inputResolutionError || s.explicitToolFree ? call : await runPreTool({
    loopEvents: s.activeLoopEvents,
    call,
    context: s.loopEventContext({ phase: 'pre-tool' }),
  })
  if (preparedCall !== call) Object.assign(call, preparedCall)
  const { name, args } = call
  const audit = createToolAuditLifecycle({
    state: s, call, toolName: name, args, writeToolAudit: s.d.writeToolAudit,
  })
  audit.auditStage('proposed')
  if (!outsideAllowlist) {
    audit.auditStage('started')
    if (typeof s.onToolStarted === 'function') await s.onToolStarted(call)
  }
  const repeatReminder = s.repeatCallGuard.record(name, args)
  if (repeatReminder) {
    s.pendingRepeatCallReminder = repeatReminder
    if (!Array.isArray(s.pendingRepeatCallReminders)) s.pendingRepeatCallReminders = []
    if (!s.pendingRepeatCallReminders.some((item) => item?.content === repeatReminder.content)) {
      s.pendingRepeatCallReminders.push(repeatReminder)
    }
  }
  const dynamicGuard = createDynamicRegistrationGuard({
    state: s, call, toolName: name, args,
    getToolMetadata: s.d.getToolMetadata,
    matchesDynamicToolRegistration: matchesDynamicToolRegistration,
  })
  const validateRegistrationAndIntent = (validationArgs = args) => verificationIntentError(call.name, validationArgs)
    || dynamicGuard.validate(validationArgs)
  const checkpointExecutionArgs = call.checkpointExecutionArgs ?? args
  const sideEffectExecution = createCallSideEffectBoundary({
    state: s,
    call,
    toolName: name,
    getToolMetadata: s.d.getToolMetadata,
    createSideEffectExecution: createSideEffectExecution,
    createSideEffectScope: createSideEffectScope,
    sideEffectRecoveryBlock: sideEffectRecoveryBlock,
    conflictCode: SIDE_EFFECT_LEDGER_CONFLICT,
    unknownCode: SIDE_EFFECT_OUTCOME_UNKNOWN,
  })
  const idempotentResume = call.checkpointStatus === 'executing'
    && supportsIdempotentResume(s.executeTool, {
      name,
      args: checkpointExecutionArgs,
      job: s.job,
      step: s.step,
      toolCallId: call.id,
      idempotencyKey: call.idempotencyKey,
    })
  const recovery = sideEffectExecution.recover(checkpointExecutionArgs, {
    allowIdempotentResume: idempotentResume,
  })
  const context = {
    call, name, args,
    executionArgsUsed: args,
    auditTerminalStage: null,
    toolExecutionAttempted: false,
    result: outsideAllowlist ? recovery.result || outsideAllowlist : inputResolutionError || recovery.result,
    outcomeBudgetExceeded: null,
    outcomeNoProgressReason: null,
    clarification: null,
    artifactId: null,
    artifactIds: [],
    expectedDynamicRegistrationId: dynamicGuard.expectedRegistrationId,
    dynamicRegistrationValidationError: validateRegistrationAndIntent,
    verificationIntentError: (validationArgs = args) => verificationIntentError(call.name, validationArgs),
    automaticVerification,
    checkpointExecutionArgs,
    sideEffectExecution,
    idempotentResume,
    resumedPreparedSideEffect: recovery.resumedPrepared,
    resumedExecutingSideEffect: recovery.resumedExecuting || false,
    isFree: ['load_skill', 'search_tools', 'reflect', 'request_clarification', 'request_directory', 'sleep_until', 'set_deliverables']
      .includes(name),
    audit,
  }
  if (s.explicitToolFree && !recovery.result) context.result = toolFreeResponseError(s, context)
  if (!context.result) {
    context.result = validateRegistrationAndIntent(checkpointExecutionArgs)
      || s.disabledToolValidationError(name)
      || (call.checkpointStatus === 'executing'
        ? s.explicitReadOnlyValidationError(name, checkpointExecutionArgs)
          || (s.toolsConfig?.editExistingPaths ? s.workspaceTargetValidationError(name, checkpointExecutionArgs) : null)
        : null)
  }
  if (!context.result && call.checkpointStatus === 'executing'
    && call.checkpointReadOnly !== true
    && !idempotentResume
    && !context.resumedPreparedSideEffect) {
    context.result = {
      ok: false,
      code: 'tool_execution_outcome_unknown',
      error: `The service restarted while ${name} was executing. It was not replayed because its side effects may already have happened.`,
      retryable: false,
      requiresUserVerification: true,
    }
  }
  return context
}

function withDeferredToolActivationHint(s, name, validationError) {
  if (validationError?.code !== 'unknown_tool') return validationError
  const normalizedName = String(name || '').trim()
  if (!normalizedName) return validationError
  if (!s.activeToolSpecs.some(spec => toolNameFromSpec(spec) === 'search_tools')) return validationError
  const deferred = s.eligibleFallbackToolSpecs.find(spec => toolNameFromSpec(spec) === normalizedName)
  if (!canMountDeferredTool(s, deferred)) return validationError
  return {
    ...validationError,
    deferredTool: true,
    hint: localize(
      s,
      `工具 ${normalizedName} 已授权但尚未挂载到当前轮次。请先调用 search_tools(query="${normalizedName}") 激活该工具，再发起调用。`,
      `The tool ${normalizedName} is authorized but deferred in this turn. Call search_tools(query="${normalizedName}") first to load its schema, then invoke it.`,
    ),
  }
}

function validateExecutionCall(s, call) {
  // Custom executors can supply their own tools. A chat with a host-projected
  // catalog must still enforce that catalog when using an injected executor.
  const allowUnknown = s.executeTool !== executeServerTool
    && !(s.job?.origin === 'chat' && Array.isArray(s.fallbackToolSpecs))
  if (call.verificationRecoveryKey) {
    const reader = verificationToolSpec(s, call.name)
    return validateToolCall(call, reader ? [reader] : [], { allowUnknown: false })
  }
  return validateToolCall(call, s.activeToolSpecs, { allowUnknown })
}

function applyToolExecutionGuards(s, context) {
  const { call, name, args } = context
  const convergenceBlock = s.convergenceBlockFor(call)
  const forcedAttempt = s.forcedArtifactRequestPending()
    && name === s.forcedArtifactToolName
    && !s.hasRequiredArtifacts()
  if (forcedAttempt) s.loopGuard.resetRepetition?.()
  // Even a blocked proposal is a repeated action for the progress guard.
  // It still skips execution and consumes no tool budget.
  const guard = s.loopGuard.before(call)
  if (!guard.ok) {
    context.result = guard.result
    context.outcomeNoProgressReason = guard.reason
    return
  }
  const blocked = convergenceBlock || unchangedVerification(s, call)
  if (blocked) {
    context.result = blocked
    return
  }
  if (!context.isFree) {
    const budget = s.budget.consume(1)
    if (!budget.ok) {
      context.outcomeBudgetExceeded = budget.reason
      context.result = {
        ok: false, code: 'tool_budget_exceeded', error: budget.reason, retryable: false,
      }
    }
  }
  if (!context.result) context.result = s.redundantImageGenerationGuard(name)
  if (!context.result && isFileArtifactTool(name) && !s.stepArtifactTools.has(name)) {
    context.result = {
      ok: false,
      code: 'artifact_tool_not_requested',
      error: localize(s, `用户没有要求生成 ${name} 这类文件产物，该工具在本次任务中不可用。`, `The user did not request generating ${name} artifacts, so this tool is unavailable in this task.`),
      retryable: false,
      hint: localize(s, '直接完成用户真正要求的工作（如修改代码、给出结论），并用文字说明结果；不要用文件代替交付。', 'Complete the work the user actually asked for (such as modifying code or giving a conclusion) and explain the result in text; do not substitute a file for the deliverable.'),
    }
  }
  if (!context.result) {
    context.result = s.artifactReplacementValidationError(name, args)
      || s.workspaceTargetValidationError(name, args)
  }
  if (!context.result) {
    // Scope/intent denial and original JSON errors take precedence over the
    // specialized authoring schema. Full PPT validation still precedes approval.
    const deferred = call.verificationRecoveryKey ? null : deferredBuiltinSpec(s, name)
    const validationError = pptxExecutionInputError(name, args, s.locale)
      || (deferred ? validateToolCall(call, [deferred]) : validateExecutionCall(s, call))
    context.result = withDeferredToolActivationHint(s, name, validationError)
      || s.explicitReadOnlyValidationError(name, args)
    if (!context.result && deferred) mountCalledBuiltin(s, deferred)
  }
  if (!context.result && s.job?.origin === 'chat' && !context.resumedExecutingSideEffect) {
    context.result = validateReadBeforeOverwrite({
      resolveForFileTool: s.context.runtime.services.resolveForFileTool,
      toolName: name,
      args,
      messages: s.convo,
      extraKnownPaths: s.knownReadOrOwnedPaths,
      userId: s.job?.userId || null,
      projectDirectory: s.verificationProjectDirectory || '',
      locale: s.locale,
    })
  }
  if (!context.result && name === 'request_directory' && s.hasVerifiedDirectoryResolution) {
    context.result = {
      ok: false,
      code: 'directory_authorization_already_resolved',
      error: localize(s, '本次任务请求的本地目录授权已持久化并验证通过。', 'The requested local directory authorization is already persisted and verified for this turn.'),
      retryable: false,
      hint: localize(s, '请勿再次请求该目录。请使用 TURN_RESOLUTION 系统消息中给出的精确授权路径和访问模式继续当前任务。', 'Do not request the directory again. Continue the original task now using the exact authorized path and access mode from the TURN_RESOLUTION system message.'),
    }
  }
  if (!context.result && name === 'request_clarification') {
    context.result = contradictedCapabilityClarification(args, s.activeToolSpecs, s.convo)
  }
  if (!context.result && name === 'set_deliverables') {
    try {
      context.result = s.selectDeliverables(args)
      if (context.result?.ok === false) {
        const cue = deliveryCue(s)
        if (cue) context.result = {...context.result, hint:cue}
      }
    } catch (error) {
      context.result = normalizeToolError(error)
    }
  }
}

async function authorizeAndExecuteTool(s, i, context, durableExecution) {
  // Ledger recovery ran before this point. Never replace its completed or
  // unknown outcome with a new plan decision.
  const planBlock = !context.resumedExecutingSideEffect
    ? s.goalExecutionValidationError?.(context.name, context.args) : null
  if (planBlock) {
    context.result = planBlock
    return
  }
  const authorization = createToolAuthorizationContext({
    state: s,
    call: context.call,
    toolName: context.name,
    isTrustedInternalLoopPrincipal: isTrustedInternalLoopPrincipal,
  })
  const resumed = context.idempotentResume || context.resumedPreparedSideEffect
  const resolved = resumed
    ? await resolveResumedAuthorization(s, context, authorization)
    : await resolveFreshAuthorization(s, i, context, authorization)
  if (s.signal?.aborted && !resolved.gate?.proceed) {
    const reason = s.signal.reason
    throw reason instanceof Error
      ? reason
      : Object.assign(new Error('Turn cancelled'), { name: 'AbortError' })
  }
  let { effectiveArgs, gate } = resolved
  if (context.result) return
  gate = revalidateAuthorization(s, context, authorization, effectiveArgs, gate)
  if (gate && !gate.proceed) {
    discardDshAdapterApprovalProof(resolved.gate?.dshAdapterApprovalProof)
    context.result = s.context.runtime.services.approvals.formatDeniedToolResult(gate, s.locale)
    context.auditTerminalStage = 'denied'
    context.audit.auditStage('denied', {
      auditArgs: gate.args ?? effectiveArgs,
      auditResult: context.result,
      status: 'denied',
    })
  } else if (gate) {
    const executionArgs = gate.args ?? effectiveArgs
    context.executionArgsUsed = executionArgs
    context.audit.auditStage(gate.approvalId ? 'approved' : 'auto_allowed', {
      auditArgs: executionArgs,
      auditResult: gate.authorization
        ? {
            grantSource: gate.authorization.source || gate.authorization.kind || null,
            grantKind: gate.authorization.kind || null,
          }
        : null,
    })
    const finalValidationError = context.dynamicRegistrationValidationError(executionArgs)
      || pptxExecutionInputError(context.name, executionArgs, s.locale)
      || s.redundantImageGenerationGuard(context.name)
      || validateExecutionCall(s, { ...context.call, args: executionArgs })
      || s.explicitReadOnlyValidationError(context.name, executionArgs)
      || s.artifactReplacementValidationError(context.name, executionArgs)
      || s.workspaceTargetValidationError(context.name, executionArgs)
      || (s.job?.origin === 'chat' && !context.resumedExecutingSideEffect && executionArgs !== context.args
        ? validateReadBeforeOverwrite({
            resolveForFileTool: s.context.runtime.services.resolveForFileTool,
            toolName: context.name,
            args: executionArgs,
            messages: s.convo,
            extraKnownPaths: s.knownReadOrOwnedPaths,
            userId: s.job?.userId || null,
            projectDirectory: s.verificationProjectDirectory || '',
            locale: s.locale,
          })
        : null)
    if (finalValidationError) {
      discardDshAdapterApprovalProof(gate.dshAdapterApprovalProof)
      context.result = finalValidationError
    } else {
      if (gate.approvalId && gate.edited === true && ['write_file', 'edit_file'].includes(context.name)) {
        // Persist the user's approved destination with the execution fence.
        // A pre-tool hook or a tool-reported path alone cannot change it.
        s.requestedMutationContract.retargetApprovedWrite(context.args.path, executionArgs.path)
      }
      const execution = await executeAuthorizedTool({
        state: s,
        iteration: i,
        call: context.call,
        toolName: context.name,
        executionArgs,
        gate,
        durableExecution,
        checkpointPolicyProvenance: authorization.checkpointPolicyProvenance,
        resumedExecutingSideEffect: context.resumedExecutingSideEffect,
        sideEffectExecution: context.sideEffectExecution,
        expectedDynamicRegistrationId: context.expectedDynamicRegistrationId,
        finalAuthorizationCheck: context.automaticVerification || gate.hookAuthorized ? () => {
          const violation = context.verificationIntentError(executionArgs)
          if (violation) return { proceed: false, code: violation.code, reason: violation.error }
          return gate.hookAuthorized ? s.context.runtime.services.approvals.revalidateHookAuthorization({
              provenance: gate.hookAuthorizationProvenance,
              userId: s.job?.userId || null,
              origin: s.approvalOrigin,
              jobId: s.approvalOrigin === 'chat' ? null : s.job?.id || null,
              stepId: s.approvalOrigin === 'chat' ? s.job?.id || null : s.step?.id || null,
              sessionId: s.approvalSessionId || null,
              requestId: s.step?.id || null,
              toolCallId: context.call.id,
              toolName: context.name,
              args: executionArgs,
              requireLive: true,
              locale: s.locale,
            }) : { proceed: true }
        } : null,
        finalVerificationCheck: context.automaticVerification ? () => context.verificationIntentError(executionArgs) : null,
        dependencies: {
          CHECKPOINT_FLUSH_ERROR_CODE: CHECKPOINT_FLUSH_ERROR_CODE,
          createToolAbortScope: createToolAbortScope,
          executeToolWithRetry: executeToolWithRetry,
          getToolMetadata: s.d.getToolMetadata,
          isLoopPauseResult,
          isSuccessfulToolResult: isSuccessfulToolResult,
          normalizeArtifactIdList: normalizeArtifactIdList,
          rememberApprovedSubagentCall: rememberApprovedSubagentCall,
        },
      })
      Object.assign(context, execution)
    }
  }
  if (gate?.approvalId && !gate.resumedIdempotentExecution
    && typeof s.onApprovalResolved === 'function') {
    try { await s.onApprovalResolved(gate) } catch { /* outcome already authoritative */ }
  }
}

async function executeOneToolCall(s, call, { durableExecution = true } = {}) {
  if (s.signal?.aborted) {
    const reason = s.signal.reason
    throw reason instanceof Error
      ? reason
      : Object.assign(new Error('Turn cancelled'), { name: 'AbortError' })
  }
  if (call.modelOutputTruncated) return truncatedToolOutcome(s, call)
  const context = await prepareToolCallExecution(s, call)
  if (!context.result) applyToolExecutionGuards(s, context)
  if (!context.result) {
    try {
      await authorizeAndExecuteTool(s, s.iteration, context, durableExecution)
    } catch (error) {
      if (s.signal?.aborted || error?.name === 'AbortError') throw error
      if (error?.code === CHECKPOINT_FLUSH_ERROR_CODE || error?.unsafeToReplay === true) throw error
      context.result = withNativePptxPreflightReceipt(error, normalizeToolError(error))
    }
  }
  const finalized = await finalizeToolCallOutcome({
    state: s,
    call,
    result: context.result,
    executionArgs: context.executionArgsUsed,
    toolExecutionAttempted: context.toolExecutionAttempted,
    auditTerminalStage: context.auditTerminalStage,
    auditStage: context.audit.auditStage,
    auditOutcomeStatus: context.audit.auditOutcomeStatus,
    resumedExecutingSideEffect: context.resumedExecutingSideEffect,
    sideEffectExecution: context.sideEffectExecution,
    runPostTool: runPostTool,
    artifactId: context.artifactId,
    artifactIds: context.artifactIds,
    clarification: context.clarification,
    budgetExceeded: context.outcomeBudgetExceeded,
    noProgressReason: context.outcomeNoProgressReason,
  })
  // Schema and parser failures skip the selector but still spend an attempt.
  // Account once before the batch saves the completed outcome and retry state.
  const { result } = finalized
  if (call.name === 'set_deliverables' && result?.ok === false && !s.signal?.aborted
    && s.needsDeliverableSelection() && result.goalPlanBlocked !== true
    && !toolStopBoundary(result) && !policyRefusal(result)) {
    s.deliverableSelectionRetries += 1
  }
  recordKnownFilePaths(s.knownReadOrOwnedPaths, {
    resolveForFileTool: s.context.runtime.services.resolveForFileTool,
    toolName: call.name,
    args: context.executionArgsUsed,
    result: context.result,
    userId: s.job?.userId || null,
    projectDirectory: s.verificationProjectDirectory || '',
  })
  return finalized
}

export async function executeToolCalls(s) {
  assertRuntimeStage(s, 'execute-tool-calls')
  const i = s.iteration
  i.pausedByClarification = null
  i.goalPlanBlocked = i.toolCalls.find((call) => call.checkpointStatus === 'completed'
    && call.checkpointResult?.goalPlanBlocked === true)?.checkpointResult || null
  i.toolStop = i.toolCalls.filter((call) => call.checkpointStatus === 'completed')
    .map((call) => toolStopBoundary(call.checkpointResult, call.id)).find(Boolean) || null
  i.budgetExceededByCompletedModelResponse = s.modelBudgetExceededAfterResponse
  s.modelBudgetExceededAfterResponse = null
  i.budgetExceeded = i.budgetExceededByCompletedModelResponse
  i.noProgressReason = null
  i.noProgressCode = null
  i.noProgressFailure = null
  i.markCall = async (call, updates, { persist = true } = {}) => {
    Object.assign(call, updates)
    if (persist) await s.persistTurn()
  }
  installToolFailureRecovery(s, i)
  i.executeOne = (call, options) => executeOneToolCall(s, call, options)
  return { kind: 'next' }
}
