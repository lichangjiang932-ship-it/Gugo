import { localizeForState as localize } from './incompleteTerminalPresentation.js'
import { requiresPerCallApproval } from '../../utils/approvalPolicy.js'
import { validateToolCall } from '../../utils/toolCallHarness.js'
import { executeServerTool } from './heuristics/toolExecutor.js'
import { TOOL_HOOK_RESULT } from './executeToolCalls.js'

export async function resolveResumedAuthorization(s, context, authorization) {
  const { call, name } = context
  const effectiveArgs = call.checkpointExecutionArgs ?? context.args
  let gate
  if (call.checkpointApprovalId) {
    gate = await s.context.runtime.services.approvals.resumePersistedApproval({
      approvalId: call.checkpointApprovalId,
      signal: s.signal,
      requireTerminal: true,
      expectedApprovalContext: authorization.expectedApprovalContext(),
      locale: s.locale,
    })
    if (gate.proceed) {
      const approvedArgs = gate.args ?? effectiveArgs
      if (JSON.stringify(approvedArgs) !== JSON.stringify(effectiveArgs)) {
        gate = {
          proceed: false,
          reason: localize(s, '审批参数与执行快照不一致，已保守拒绝恢复执行。', 'Approval arguments do not match the execution snapshot; resumption was conservatively rejected.'),
          code: 'approval_context_mismatch',
          approvalContextMismatch: true,
          retryable: false,
          approvalId: call.checkpointApprovalId,
          policyProvenance: gate.policyProvenance || null,
        }
      }
    }
  } else if (authorization.trustedInternalExecution) {
    gate = { proceed: true, args: effectiveArgs, trustedInternal: true }
  } else if (authorization.checkpointHookAuthorizationProvenance) {
    const hook = s.context.runtime.services.approvals.revalidateHookAuthorization({
      provenance: authorization.checkpointHookAuthorizationProvenance,
      userId: s.job?.userId || null,
      origin: s.approvalOrigin,
      jobId: s.approvalOrigin === 'chat' ? null : s.job?.id || null,
      stepId: s.approvalOrigin === 'chat' ? s.job?.id || null : s.step?.id || null,
      sessionId: s.approvalSessionId || null,
      requestId: s.step?.id || null,
      toolCallId: call.id,
      toolName: name,
      args: effectiveArgs,
      requireLive: false,
      locale: s.locale,
    })
    if (!hook.proceed) gate = hook
    else {
      const policy = s.context.runtime.services.approvals.revalidateToolPermission({
        userId: s.job?.userId || null,
        origin: s.approvalOrigin,
        toolName: name,
        args: effectiveArgs,
        taskGrants: s.job?.sourceType === 'cron' ? s.job.grants : [],
        expectedPolicyProvenance: authorization.checkpointPolicyProvenance,
        allowAsk: !requiresPerCallApproval(name),
        locale: s.locale,
      })
      gate = policy.proceed
        ? { ...policy, hookAuthorized: true, hookAuthorizationProvenance: hook.hookAuthorizationProvenance }
        : policy
    }
  } else {
    gate = s.context.runtime.services.approvals.revalidateToolPermission({
      userId: s.job?.userId || null,
      origin: s.approvalOrigin,
      toolName: name,
      args: effectiveArgs,
      taskGrants: s.job?.sourceType === 'cron' ? s.job.grants : [],
      expectedPolicyProvenance: authorization.checkpointPolicyProvenance,
      allowAsk: false,
      locale: s.locale,
    })
  }
  return {
    effectiveArgs,
    gate: { ...gate, approvalId: call.checkpointApprovalId || null, resumedIdempotentExecution: true },
  }
}

export async function resolveFreshAuthorization(s, i, context, authorization) {
  const { call, name, args } = context
  let effectiveArgs = args
  let gate = null
  let hookAuthorizationProvenance = null
  let hookRequiresApproval = false
  let hookApprovalReason = null
  if (call.checkpointStatus === 'awaiting_approval' && call.checkpointApprovalId) {
    gate = await s.context.runtime.services.approvals.resumePersistedApproval({
      approvalId: call.checkpointApprovalId,
      signal: s.signal,
      expectedApprovalContext: authorization.expectedApprovalContext(),
      locale: s.locale,
    })
    effectiveArgs = gate.args ?? effectiveArgs
    return { effectiveArgs, gate }
  }
  if (s.enableToolHooks && s.job?.userId) {
    const preHook = call[TOOL_HOOK_RESULT]
    if (preHook && !preHook.allow) {
      context.result = {
        ok: false, denied: true, code: 'hook_denied',
        error: preHook.reason || `pre_tool_use hook denied ${name}`, retryable: false,
      }
    } else if (name !== 'create_pptx' && preHook?.replacementArgs && typeof preHook.replacementArgs === 'object') {
      // PPT uses the final pre-tool waterfall args; reapplying an earlier
      // hook result could restore a stale repair or stale authorization input.
      effectiveArgs = preHook.replacementArgs
    }
    if (preHook?.permissionDecision === 'allow') {
      hookAuthorizationProvenance = preHook.hookAuthorizationProvenance || null
    }
    if (preHook?.permissionDecision === 'ask') {
      hookRequiresApproval = true
      hookApprovalReason = preHook.reason || null
    }
  }
  if (!context.result && effectiveArgs !== args) {
    context.result = validateToolCall(
      { ...call, args: effectiveArgs },
      s.activeToolSpecs,
      { allowUnknown: s.executeTool !== executeServerTool },
    ) || s.explicitReadOnlyValidationError(name, effectiveArgs)
  }
  if (!context.result) {
    gate = authorization.trustedInternalExecution
      ? { proceed: true, args: effectiveArgs, trustedInternal: true }
      : !authorization.hasApprovalSubject
        ? s.context.runtime.services.approvals.revalidateToolPermission({
            userId: s.job?.userId || null,
            origin: s.approvalOrigin,
            toolName: name,
            args: effectiveArgs,
            taskGrants: s.job?.sourceType === 'cron' ? s.job.grants : [],
            locale: s.locale,
          })
        : await s.requestToolApproval({
            userId: s.job.userId,
            origin: s.approvalOrigin,
            jobId: s.approvalOrigin === 'chat' ? null : s.job?.id || null,
            stepId: s.approvalOrigin === 'chat' ? s.job?.id || null : s.step?.id || null,
            sessionId: s.approvalSessionId,
            toolName: name,
            args: effectiveArgs,
            signal: s.signal,
            mode: ['off', 'unattended', 'all'].includes(s.approvalMode) ? s.approvalMode : undefined,
            forceApproval: hookRequiresApproval,
            forceApprovalReason: hookApprovalReason,
            hookAuthorizationProvenance,
            requestId: s.step?.id || null,
            toolCallId: call.id,
            dynamicToolRegistrationId: call.dynamicToolRegistrationId || null,
            taskGrants: s.job?.sourceType === 'cron' ? s.job.grants : [],
            locale: s.locale,
            onPending: async (approval) => {
              context.audit.auditStage('approval_requested', { auditArgs: approval.args ?? effectiveArgs })
              await i.markCall(call, {
                checkpointStatus: 'awaiting_approval',
                checkpointApprovalId: approval.id,
                checkpointPolicyProvenance: approval.policyProvenance ?? null,
                checkpointHookAuthorizationProvenance: null,
                checkpointExecutionArgs: approval.args ?? effectiveArgs,
              })
              if (typeof s.onApprovalPending === 'function') await s.onApprovalPending(approval)
            },
          })
  }
  return { effectiveArgs, gate }
}

export function revalidateAuthorization(s, context, authorization, effectiveArgs, gate) {
  if (!gate?.proceed || gate.resumedIdempotentExecution || authorization.trustedInternalExecution) {
    return gate
  }
  let verifiedHookAuthorization = false
  if (gate.hookAuthorized) {
    const hook = s.context.runtime.services.approvals.revalidateHookAuthorization({
      provenance: gate.hookAuthorizationProvenance,
      userId: s.job?.userId || null,
      origin: s.approvalOrigin,
      jobId: s.approvalOrigin === 'chat' ? null : s.job?.id || null,
      stepId: s.approvalOrigin === 'chat' ? s.job?.id || null : s.step?.id || null,
      sessionId: s.approvalSessionId || null,
      requestId: s.step?.id || null,
      toolCallId: context.call.id,
      toolName: context.name,
      args: gate.args ?? effectiveArgs,
      requireLive: true,
      locale: s.locale,
    })
    if (!hook.proceed) return { ...hook, policyProvenance: gate.policyProvenance }
    verifiedHookAuthorization = true
  }
  const policy = s.context.runtime.services.approvals.revalidateToolPermission({
    userId: s.job?.userId || null,
    origin: s.approvalOrigin,
    toolName: context.name,
    args: gate.args ?? effectiveArgs,
    taskGrants: s.job?.sourceType === 'cron' ? s.job.grants : [],
    expectedPolicyProvenance: Object.hasOwn(gate, 'policyProvenance') ? gate.policyProvenance : null,
    allowAsk: Boolean(gate.approvalId
      || (verifiedHookAuthorization && !requiresPerCallApproval(context.name))),
    locale: s.locale,
  })
  return policy.proceed
    ? { ...gate, authorization: gate.authorization || policy.authorization || null,
        policyProvenance: policy.policyProvenance }
    : { ...policy, approvalId: gate.approvalId || null }
}
