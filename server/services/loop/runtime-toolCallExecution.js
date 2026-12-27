import { deliverySource } from './deliverySource.js'
import { isLocalMutationCall } from './heuristics/mutationClassification.js'
import { blockedExistingCopy, observeExistingHtml } from './existingHtmlDelivery.js'
import { TOOL_OUTSIDE_ALLOWLIST } from '../../../shared/turnToolAllowlist.js'
import { existingFileEditPolicyActive } from '../../core/existingFileEditPolicy.js'
import { usesScopedReadReference } from './steering.js'
import { bindSubagentExecutionPolicy } from '../subagentExecutionPolicy.js'
import { createTruncatedToolCallResult } from '../../core/toolLoopAdapter.js'
import { DSH_ADAPTER_ORIGIN, DSH_ADAPTER_TOOL_NAME } from '../../utils/dshAdapterToolContract.js'
import { isCurrentDshAdapterTool } from '../../utils/toolSchemaDynamicRegistry.js'
import { discardDshAdapterApprovalProof } from '../../utils/dshAdapterApprovalProof.js'

export function createToolAuditLifecycle({ state, call, toolName, args, writeToolAudit, now = Date.now }) {
  const startedAt = now()
  const auditStage = (stage, { auditArgs = args, auditResult = null, status = 'ok' } = {}) => {
    if (!state.job?.userId) return
    writeToolAudit({
      userId: state.job.userId, origin: state.approvalOrigin, toolName, callId: call.id,
      stage, args: auditArgs, result: auditResult, status,
      durationMs: ['finished', 'filtered', 'denied'].includes(stage) ? Math.max(0, now() - startedAt) : null,
    })
  }
  const auditOutcomeStatus = (value) => {
    if (value?.ok === true) return 'ok'
    if (value?.denied === true || value?.policyDenied === true || value?.deniedByUser === true) return 'denied'
    if (value?.cancelled === true || value?.code === 'cancelled') return 'cancelled'
    if (value?.code === 'timeout' || value?.timeout === true) return 'timeout'
    return 'error'
  }
  return { auditStage, auditOutcomeStatus }
}

/** A truncated proposal has an audited outcome but must never reach execution. */
export function truncatedToolOutcome(s, call) {
  const { name, args } = call
  const result = createTruncatedToolCallResult(call, { reason: call.modelOutputTruncationReason })
  const { auditStage, auditOutcomeStatus } = createToolAuditLifecycle({
    state: s, call, toolName: name, args, writeToolAudit: s.d.writeToolAudit,
  })
  auditStage('proposed')
  auditStage('filtered', { auditResult: result, status: auditOutcomeStatus(result) })
  return { call, executionArgs: args, result, artifactId: null, artifactIds: [], clarification: null, budgetExceeded: null, noProgressReason: null }
}

export function createDynamicRegistrationGuard({ state, call, toolName, args, getToolMetadata, matchesDynamicToolRegistration }) {
  const expectedRegistrationId = String(call.dynamicToolRegistrationId || '').trim() || null
  const validate = (validationArgs = args) => {
    const userId = state.job?.userId || null
    const metadata = getToolMetadata(toolName, { args: validationArgs, userId })
    const dshAdapter = toolName === DSH_ADAPTER_TOOL_NAME || metadata.origin === DSH_ADAPTER_ORIGIN
    if (expectedRegistrationId) {
      if (!matchesDynamicToolRegistration(toolName, expectedRegistrationId, { userId })
        || (dshAdapter && !isCurrentDshAdapterTool(toolName, { userId, registrationId: expectedRegistrationId }))) {
        return {
          ok: false, code: 'dynamic_tool_registration_changed', retryable: false, refreshToolCatalog: true,
          error: `The registered implementation for ${toolName} changed after its schema was shown to the model. The stale call was not executed.`,
        }
      }
      if (state.approvalMode === 'plan') {
        return {
          ok: false, denied: true, policyDenied: true, code: 'permission_mode_plan_dynamic_tool', retryable: false,
          error: `Plan mode does not execute dynamic capability ${toolName}, even when it replaces a builtin read-only name.`,
        }
      }
      return null
    }
    if (metadata.origin === 'plugin' || metadata.origin === 'mcp' || dshAdapter) {
      return {
        ok: false, code: 'dynamic_tool_registration_unbound', retryable: false, refreshToolCatalog: true,
        error: `The dynamic capability call for ${toolName} has no bound registration identity and was not executed.`,
      }
    }
    return null
  }
  return { expectedRegistrationId, validate }
}

export function createCallSideEffectBoundary({
  state, call, toolName, getToolMetadata, createSideEffectExecution,
  createSideEffectScope, sideEffectRecoveryBlock, conflictCode, unknownCode,
}) {
  return createSideEffectExecution({
    ledger: state.sideEffectLedger,
    isDurableSideEffect: (args) => getToolMetadata(toolName, { args, userId: state.job?.userId || null }).isReadOnly !== true,
    toolName, call, job: state.job, step: state.step,
    approvalOrigin: state.approvalOrigin, approvalSessionId: state.approvalSessionId,
    createScope: createSideEffectScope, recoveryBlock: sideEffectRecoveryBlock, conflictCode, unknownCode,
  })
}

function approvalScope(state, call, toolName) {
  return {
    userId: state.job?.userId || null, origin: state.approvalOrigin,
    jobId: state.approvalOrigin === 'chat' ? null : state.job?.id || null,
    stepId: state.approvalOrigin === 'chat' ? state.job?.id || null : state.step?.id || null,
    sessionId: state.approvalSessionId || null, toolName,
    ...(toolName === DSH_ADAPTER_TOOL_NAME ? { toolCallId: call.id, dynamicToolRegistrationId: call.dynamicToolRegistrationId } : {}),
  }
}

export function createToolAuthorizationContext({ state, call, toolName, isTrustedInternalLoopPrincipal }) {
  const hasApprovalSubject = typeof state.job?.userId === 'string' && state.job.userId.trim().length > 0
  const trustedInternalExecution = !hasApprovalSubject && isTrustedInternalLoopPrincipal(state.approvalPrincipal)
  const checkpointPolicyProvenance = Object.hasOwn(call, 'checkpointPolicyProvenance') ? call.checkpointPolicyProvenance : null
  const checkpointHookAuthorizationProvenance = Object.hasOwn(call, 'checkpointHookAuthorizationProvenance') ? call.checkpointHookAuthorizationProvenance : null
  const expectedApprovalContext = (policyProvenance = checkpointPolicyProvenance) => ({
    ...approvalScope(state, call, toolName), policyProvenance,
  })
  return { hasApprovalSubject, trustedInternalExecution, checkpointPolicyProvenance, checkpointHookAuthorizationProvenance, expectedApprovalContext }
}

function blockedResumedOutcome(sideEffectExecution, args, blockedResult) {
  const cause = blockedResult.goalPlanBlocked ? { goalPlanCauseCode: blockedResult.code } : {}
  try {
    sideEffectExecution.blockResumedExecution()
    const recovery = sideEffectExecution.recover(args, { allowIdempotentResume: false })
    return { ...blockedResult, ...recovery?.result, ...cause, ok: false, code: 'SIDE_EFFECT_OUTCOME_UNKNOWN', retryable: false, requiresUserVerification: true }
  } catch (error) {
    if (error?.code === 'SIDE_EFFECT_OUTCOME_UNKNOWN' && Object.isExtensible(error)) Object.assign(error, cause)
    throw error
  }
}

async function blockedFinalAuthorization({ finalAuthorizationCheck, sideEffectInput, preparedSideEffect, sideEffectExecution }) {
  if (typeof finalAuthorizationCheck !== 'function') return null
  let authorization
  try { authorization = await finalAuthorizationCheck() } catch {
    authorization = { proceed: false, code: 'hook_authorization_verification_failed', reason: 'Hook 授权验证失败，已保守拒绝执行' }
  }
  if (authorization?.proceed) return null
  const result = {
    ok: false, code: authorization?.code || 'hook_authorization_provenance_invalid',
    error: authorization?.reason || 'Hook 授权已失效，工具未执行', systemFailure: true, authorizationFailure: true, retryable: false,
  }
  if (sideEffectInput) {
    if (preparedSideEffect.resumedExecuting) return blockedResumedOutcome(sideEffectExecution, sideEffectInput.args, result)
    sideEffectExecution.markExecuting(sideEffectInput)
    sideEffectExecution.finish(sideEffectInput, result, () => false)
  }
  return result
}

async function markDurableToolExecuting({ durableExecution, iteration, call, gate, checkpointPolicyProvenance, executionArgs, executionMetadata }) {
  if (!durableExecution) return
  await iteration.markCall(call, {
    checkpointStatus: 'executing',
    checkpointApprovalId: gate.approvalId || call.checkpointApprovalId || null,
    checkpointPolicyProvenance: gate.policyProvenance ?? checkpointPolicyProvenance ?? null,
    checkpointHookAuthorizationProvenance: gate.hookAuthorized ? gate.hookAuthorizationProvenance || null : null,
    checkpointExecutionArgs: executionArgs,
    checkpointReadOnly: executionMetadata.isReadOnly === true,
    idempotencyKey: call.idempotencyKey,
  })
}

function authorizedToolInput({
  state, call, toolName, executionArgs, signal, preparedSideEffect,
  sideEffectInput, sideEffectExecution, expectedDynamicRegistrationId, executionMetadata, dshAdapterApprovalProof,
}) {
  const approvalContext = toolName === 'Agent' && state.job?.userId && state.goalPlanBinding
    ? bindSubagentExecutionPolicy(state.subagentApprovalContext, {
      userId: state.job.userId, sessionId: state.job.sessionId || null, goalPlanBinding: state.goalPlanBinding,
      readOnly: state.explicitReadOnlyConstraint || state.approvalMode === 'plan' || executionMetadata?.isReadOnly === true,
    }) : state.subagentApprovalContext
  return {
    name: toolName, args: executionArgs,
    ...(toolName==='create_html_app' && executionArgs?.html?.startsWith?.('@source(') ? {deliverySource:deliverySource(state)} : {}),
    job: state.activeArtifactOutputPrompt ? { ...state.job, userPrompt: state.activeArtifactOutputPrompt } : state.job,
    step: state.step, signal, budget: state.budget, skillId: state.explicitSkillId || null,
    toolCallId: call.id, idempotencyKey: call.idempotencyKey, idempotentResume: preparedSideEffect.resumedExecuting === true,
    sideEffectRecoveryPlan: sideEffectInput ? Object.freeze({
      prepare: (plan) => sideEffectExecution.prepareRecoveryPlan(sideEffectInput, plan),
      read: () => sideEffectExecution.readRecoveryPlan(sideEffectInput),
    }) : null,
    approvalContext, allowedArtifactTools: state.stepArtifactTools,
    toolDispatch: state.toolDispatch || null,
    ...(toolName === 'edit_file' && existingFileEditPolicyActive() ? {
      scopedReadReferenceRequired: usesScopedReadReference(call.args?.expected_sha256),
    } : {}),
    requiresLocalArtifactDelivery: state.requiresLocalArtifactDelivery, dynamicToolRegistrationId: expectedDynamicRegistrationId,
    ...(toolName === DSH_ADAPTER_TOOL_NAME ? {
      dshAdapterApprovalProof, dshAdapterApprovalScope: approvalScope(state, call, toolName),
    } : {}),
  }
}

export async function executeAuthorizedTool({
  state, iteration, call, toolName, executionArgs, gate, durableExecution,
  checkpointPolicyProvenance, resumedExecutingSideEffect, sideEffectExecution,
  expectedDynamicRegistrationId, finalAuthorizationCheck = null, finalVerificationCheck = null, dependencies,
}) {
  const {
    CHECKPOINT_FLUSH_ERROR_CODE, createToolAbortScope, executeToolWithRetry, getToolMetadata,
    isLoopPauseResult, isSuccessfulToolResult, normalizeArtifactIdList, rememberApprovedSubagentCall,
  } = dependencies
  const preparedSideEffect = sideEffectExecution.prepare(executionArgs, { resumeExecuting: resumedExecutingSideEffect })
  if (preparedSideEffect.replayed) {
    // A confirmed ledger replay needs no new authorization gate.
    discardDshAdapterApprovalProof(gate?.dshAdapterApprovalProof)
    return { result: preparedSideEffect.result, toolExecutionAttempted: false, artifactId: null, artifactIds: [], clarification: null }
  }
  const sideEffectInput = preparedSideEffect.input
  rememberApprovedSubagentCall(state.subagentApprovalContext, toolName, executionArgs, gate)
  const executionMetadata = getToolMetadata(toolName, { args: executionArgs, userId: state.job?.userId || null })
  // Use the approved arguments and include the snapshot in the executing checkpoint.
  if (state.captureWorkspaceBaseline && isLocalMutationCall({ name: toolName, args: executionArgs }, state.executionScope)) {
    state.captureWorkspaceBaseline()
  }
  const abortScope = createToolAbortScope(state.signal, executionMetadata.interruptBehavior)
  await markDurableToolExecuting({ durableExecution, iteration, call, gate, checkpointPolicyProvenance, executionArgs, executionMetadata })

  let result
  let sideEffectStarted = false
  let toolReturned = false
  let authorizationBlocked = false
  try {
    let checkpointFailure = null
    result = await executeToolWithRetry({
      metadata: executionMetadata, signal: abortScope.signal,
      maxAttempts: sideEffectInput ? 1 : state.toolRetryMaxAttempts, baseDelayMs: state.toolRetryBaseDelayMs,
      rethrowErrors: Boolean(sideEffectInput),
      execute: async ({ attempt } = {}) => {
        try {
          await state.checkpointBarrier.beforeSideEffect({
            meta: { boundary: 'tool-execution', iteration: state.iter, attempt: Number(attempt) || 1, toolName, toolCallId: call.id },
          })
          checkpointFailure = null
        } catch (error) { checkpointFailure = error; throw error }
        const blockedResult = await blockedFinalAuthorization({ finalAuthorizationCheck, sideEffectInput, preparedSideEffect, sideEffectExecution })
        if (blockedResult) { authorizationBlocked = true; return blockedResult }
        if (abortScope.signal?.aborted) {
          throw abortScope.signal.reason instanceof Error ? abortScope.signal.reason : Object.assign(new Error('Tool execution cancelled'), { name: 'AbortError' })
        }
        const planBlocked = state.goalExecutionValidationError?.(toolName, executionArgs)
        if (planBlocked) {
          authorizationBlocked = true
          return preparedSideEffect.resumedExecuting ? blockedResumedOutcome(sideEffectExecution, executionArgs, planBlocked) : planBlocked
        }
        const verificationBlocked = finalVerificationCheck?.() || blockedExistingCopy(state, toolName, executionArgs)
        if (verificationBlocked) { authorizationBlocked = true; return verificationBlocked }
        if (sideEffectInput && !preparedSideEffect.resumedExecuting) sideEffectExecution.markExecuting(sideEffectInput)
        if (sideEffectInput) sideEffectStarted = true
        const toolResult = await state.executeTool(authorizedToolInput({
          state, call, toolName, executionArgs, signal: abortScope.signal,
          preparedSideEffect, sideEffectInput, sideEffectExecution, expectedDynamicRegistrationId, executionMetadata,
          dshAdapterApprovalProof: gate.dshAdapterApprovalProof,
        }))
        toolReturned = true
        return toolResult
      },
    })
    if (checkpointFailure) throw checkpointFailure
    if (sideEffectInput && !authorizationBlocked) sideEffectExecution.finish(sideEffectInput, result, isSuccessfulToolResult)
  } catch (error) {
    sideEffectExecution.rethrowExecutionError({ error, input: sideEffectInput, started: sideEffectStarted, returned: toolReturned, result, checkpointFlushErrorCode: CHECKPOINT_FLUSH_ERROR_CODE })
  } finally {
    discardDshAdapterApprovalProof(gate.dshAdapterApprovalProof)
    abortScope.dispose()
  }

  if (gate.authorization && result && typeof result === 'object') result = { ...result, approvalAuthorization: gate.authorization }
  if (toolName === 'read_file' && toolReturned && !authorizationBlocked && !expectedDynamicRegistrationId
    && executionMetadata.origin === 'builtin' && state.context?.tools && state.context.tools.execute === undefined) {
    observeExistingHtml(state, executionArgs, result)
  }
  const artifactId = result?.artifactId || null
  const artifactIds = normalizeArtifactIdList(result?.artifactIds)
  if (artifactIds.length === 0 && artifactId) artifactIds.push(String(artifactId))
  return { result, toolExecutionAttempted: !authorizationBlocked, artifactId, artifactIds, clarification: isLoopPauseResult(result) ? result.clarification : null }
}

export async function finalizeToolCallOutcome({
  state, call, result, executionArgs, toolExecutionAttempted, auditTerminalStage, auditStage, auditOutcomeStatus,
  resumedExecutingSideEffect, sideEffectExecution, runPostTool, artifactId, artifactIds, clarification, budgetExceeded, noProgressReason,
}) {
  if (resumedExecutingSideEffect && !toolExecutionAttempted) {
    result = blockedResumedOutcome(sideEffectExecution, call.checkpointExecutionArgs ?? executionArgs, result)
  }
  if (state.disabledToolValidationError?.(call.name)?.code !== TOOL_OUTSIDE_ALLOWLIST) {
    try {
      await runPostTool({
        loopEvents: state.activeLoopEvents, call: { ...call, args: executionArgs }, result,
        context: state.loopEventContext({ phase: 'post-tool', executed: toolExecutionAttempted }),
      })
    } catch { /* observer failure must not cause replay */ }
  }

  if (toolExecutionAttempted) {
    auditStage('finished', { auditArgs: executionArgs, auditResult: result, status: auditOutcomeStatus(result) })
  } else if (!auditTerminalStage) {
    auditStage('filtered', { auditArgs: executionArgs, auditResult: result, status: auditOutcomeStatus(result) })
  }
  return { call, executionArgs, result, artifactId, artifactIds, clarification, budgetExceeded, noProgressReason, toolExecutionAttempted }
}
