import { SIDE_EFFECT_OUTCOME_UNKNOWN, sideEffectRecoveryBlock } from '../sideEffectExecutionLedger.js'
import { resolvePptxRepairToolCall } from '../pptxRepairArguments.js'
import { PPTX_FULL_AUTHORING_PARAMETERS } from '../builtinArtifactToolSpecs.js'
import { PPTX_ELEMENT_SCHEMA } from '../pptxArtifactContract.js'
import { validateToolCall } from '../../utils/toolCallArguments.js'
import { normalizeToolError } from '../../utils/toolCallHarness.js'
import { sanitizeSideEffectFailure, sanitizeSideEffectFailureText } from '../sideEffectExecutionSerialization.js'

export { activateSearchedTools, toolSearchScore } from './toolDiscovery.js'
/** Current-user tool prohibitions do not erase already confirmed or unknown effects. */
export function toolFreeResponseError(state, context) {
  if (!state.explicitToolFree) return null
  const unknown = context.resumedExecutingSideEffect || (context.call.checkpointStatus === 'executing'
    && context.call.checkpointReadOnly !== true && !context.resumedPreparedSideEffect)
  return unknown ? {
    ok: false, code: 'tool_execution_outcome_unknown', retryable: false, requiresUserVerification: true,
    error: 'A previously executing operation requires independent verification; no tool was replayed.',
    policyCauseCode: 'explicit_tool_free_constraint',
  } : {
    ok: false, denied: true, policyDenied: true, code: 'explicit_tool_free_constraint', retryable: false,
    error: state.locale === 'zh' ? '用户明确要求本轮不调用工具，已拒绝该提案，未执行。'
      : 'The current user explicitly requested a tool-free response. This proposal was rejected without execution.',
  }
}

/**
 * Terminal authority outcomes cannot be converted into another model/tool attempt.
 *
 * A user's refusal ends the turn (absorbRefusedToolStop decides how, and lets a
 * note written with it steer the model on). A permission rule/hook refusal is a
 * tool result the model reads and works around. What nobody decided (expiry, a
 * missing per-call approval, a broken authorization system), cancellation and
 * unknown side effects end the turn.
 */
export function toolStopBoundary(result, toolCallId = null) {
  if (!result) return null
  const code = String(result.code || '')
  if (result.requiresUserVerification === true || ['SIDE_EFFECT_OUTCOME_UNKNOWN', 'tool_execution_outcome_unknown'].includes(code)) {
    return { kind: 'unknown', code: 'SIDE_EFFECT_OUTCOME_UNKNOWN', error: result.error, toolCallId }
  }
  if (result.ok === true) return null
  if (result.cancelled === true || ['turn_cancelled', 'cancelled'].includes(code)) {
    return { kind: 'cancelled', code: 'turn_cancelled', error: result.error, toolCallId }
  }
  if (result.goalPlanBlocked === true) return null
  if (result.deniedByUser === true || code === 'approval_denied') {
    // The rest of this batch is skipped so the user is not asked again about
    // calls planned before their answer.
    return { kind: 'refused', code: 'approval_denied', reason: 'approval_denied' }
  }
  if (result.expired === true) return { kind: 'denied', code: 'approval_expired', reason: 'approval_expired' }
  if (result.approvalRequired === true || code === 'approval_required') {
    return { kind: 'denied', code: 'approval_required', reason: 'approval_required' }
  }
  if (result.authorizationFailure === true && result.retryable === false) {
    return { kind: 'denied', code: code || 'approval_system_failed', reason: 'tool_authorization_unavailable' }
  }
  // Policy, hook and mode refusals: an ordinary failed result. Each later call
  // is checked on its own, and the loop guard bounds repeated identical attempts.
  return null
}

/**
 * Consecutive policy-refused rounds after which the turn stops and waits for the
 * user. One goes back to the model; a second in a row means it is proposing what
 * the policy keeps declining. (A third identical proposal would also trip the
 * repeat-call guard, which reports a less accurate no-progress stop.)
 */
export const MAX_CONSECUTIVE_REFUSED_ROUNDS = 2

/** A policy, hook or mode refusal, in the shape a terminal stop needs. */
export function policyRefusal(result) {
  if (!result || result.ok === true) return null
  const code = String(result.code || '')
  if (!(result.denied === true || result.policyDenied === true || code === 'hook_denied')) return null
  if (result.deniedByUser === true) return null
  const reason = ['explicit_read_only_constraint', 'explicit_tool_free_constraint', 'tool_disabled_by_config'].includes(code)
    ? code : 'tool_permission_denied'
  return { kind: 'refused', code: code || 'tool_permission_denied', reason }
}

/**
 * What a refused round means, as in Claude Code:
 *
 * - The user declining a call stops the turn and waits for them ("what should
 *   be done instead?"). Nothing in the batch after it runs or is asked about.
 *   If the user wrote a note with the refusal, it is already queued as steering,
 *   and the terminal path defers to it: the model reads the refusal and the note
 *   together and carries on from there.
 * - A permission rule, hook or mode refusing every call in a round goes back to
 *   the model, which can work around it. Repeated rounds of that with nothing
 *   succeeding in between end the turn instead of asking forever.
 */
export function absorbRefusedToolStop(state) {
  const i = state.iteration
  const calls = Array.isArray(i.toolCalls) ? i.toolCalls : []
  if (!i.toolStop && calls.length > 0) {
    const refusals = calls.map((call) => policyRefusal(call.checkpointResult))
    if (refusals.every(Boolean)) i.toolStop = refusals[0]
  }
  const stop = i.toolStop
  if (stop?.kind !== 'refused') return false
  if (stop.code === 'approval_denied') {
    stop.kind = 'denied'
    return false
  }
  state.consecutiveRefusedRounds = (Number(state.consecutiveRefusedRounds) || 0) + 1
  if (state.consecutiveRefusedRounds >= MAX_CONSECUTIVE_REFUSED_ROUNDS) {
    stop.kind = 'denied'
    return false
  }
  i.toolStop = null
  return true
}

export async function finishToolStop(state) {
  const stop = state.iteration.toolStop
  await state.persistTurn()
  if (stop.kind === 'unknown') {
    throw sideEffectRecoveryBlock(SIDE_EFFECT_OUTCOME_UNKNOWN,
      stop.error || 'Verify the previous operation before continuing.', { toolCallId: stop.toolCallId })
  }
  if (stop.kind === 'cancelled') {
    throw Object.assign(new Error(stop.error || 'Turn cancelled'), { name: 'AbortError', code: 'turn_cancelled' })
  }
  state.checkpointCalls = null
  const terminal = await state.finishIncomplete({ code: stop.code, reason: stop.reason,
    retryable: false, manualRetryable: true, steeringLeaseId: state.iteration.steeringLeaseId })
  return terminal?.deferredForSteering ? { kind: 'continue' } : { kind: 'return', value: terminal }
}

export function preparePptxRepairToolInput(s, call) {
  try {
    const resolved = resolvePptxRepairToolCall(call, {
      userId: s.job?.userId,
      sessionId: s.job?.origin === 'chat' ? s.job.sessionId || s.approvalSessionId : null,
      turnId: s.job?.id,
    })
    if (resolved !== call) Object.assign(call, resolved)
    return null
  } catch (error) {
    if (error?.unsafeToReplay) throw error
    return normalizeToolError(error)
  }
}

export function withNativePptxPreflightReceipt(error, normalized) {
  const known = knownFailedSideEffectOutcome(error)
  return known?.pptx_preflight ? { ...normalized, hint: known.hint, pptx_preflight: known.pptx_preflight } : normalized
}

export function pptxExecutionInputError(name, args, locale = 'zh') {
  if (name !== 'create_pptx') return null
  const issue = validateToolCall({ name, args }, [{ function: { name, parameters: PPTX_FULL_AUTHORING_PARAMETERS } }])
  if (!issue) return null
  if (['repair_from_tool_call_id', 'base_digest', 'edits'].some((key) => Object.hasOwn(args || {}, key))) {
    return {
      ...issue,
      hint: 'Executable PPT input must contain complete native slides. Repair envelopes are expanded before pre-tool hooks; hooks and approvals must preserve complete authoring arguments, not reintroduce a short repair.',
    }
  }
  return refinePptxAuthoringIssue(issue, args, locale)
}

function refinePptxAuthoringIssue(issue, args, locale) {
  if (!Array.isArray(issue.issues)) return issue
  const hints = new Set(['Correct only the reported fields using the native authoring schema. Preserve all required words, fonts, styles and slide count.'])
  const issues = issue.issues.flatMap((message) => {
    const match = message.match(/^(\$\.slides\[(\d+)\]\.elements\[(\d+)\])(?:\.|\s|$)/u)
    if (!match) return [message]
    const element = args?.slides?.[Number(match[2])]?.elements?.[Number(match[3])]
    const schema = PPTX_ELEMENT_SCHEMA.oneOf.find((branch) => branch.properties.type.const === element?.type)
    if (!schema) return [message]
    const detail = validateToolCall({ name: 'create_pptx', args: element }, [{ function: { name: 'create_pptx', parameters: schema } }])
    if (!detail) return [message]
    if (element.type === 'shape' && !Object.hasOwn(element, 'shape')) {
      hints.add(`type="shape" requires an explicit shape value: ${schema.properties.shape.enum.join(', ')}. Choose the intended shape; no default is inferred.`)
    }
    if (element.type === 'shape' && Object.hasOwn(element, 'text')) {
      hints.add('type="shape" does not accept text. Omit an unintended empty text field; preserve any intended non-empty words in a separate editable type="text" element.')
    }
    return Array.isArray(detail.issues) ? detail.issues.map((entry) => entry.replace(/^\$/u, match[1])) : [message]
  }).slice(0, 8)
  return {
    ...issue, issues,
    error: locale === 'zh' ? `工具参数校验失败：${issues.join('；')}` : `Tool argument validation failed: ${issues.join('; ')}`,
    hint: [...hints].join(' '),
  }
}

const knownFailedSideEffectOutcomes = new WeakMap()

/** Attach an in-process proof that a built-in executor rejected before mutation or rolled back cleanly. */
export function markSideEffectOutcomeKnownFailed(error, { code, retryable = false, message, hint, causeCode, metadata } = {}) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return error
  const safeCode = sanitizeSideEffectFailure({ code }).code
  const safeHint = sanitizeSideEffectFailureText(hint)
  const safeCauseCode = causeCode ? sanitizeSideEffectFailure({ code: causeCode }).code : null
  knownFailedSideEffectOutcomes.set(error, {
    ...(metadata ? structuredClone(metadata) : {}),
    ok: false, code: safeCode,
    error: sanitizeSideEffectFailureText(message, 'The tool failed without leaving an unverified side effect.'),
    retryable: retryable === true,
    ...(safeHint ? { hint: safeHint } : {}),
    ...(safeCauseCode ? { cause: { code: safeCauseCode } } : {}),
  })
  return error
}

export function knownFailedSideEffectOutcome(error) {
  return knownFailedSideEffectOutcomes.get(error) || null
}

function recoverDurableSideEffect(context, checkpointArgs, { allowIdempotentResume = false } = {}) {
  const { call, ledger, inputFor, toolName, recoveryBlock, conflictCode, unknownCode, state } = context
  if (call.checkpointStatus !== 'executing' || !ledger) return { resumedPrepared: false, result: null }
  const input = inputFor(checkpointArgs, { requireCurrentSideEffect: false })
  const existing = ledger.read(input)
  if (!existing) {
    if (call.checkpointReadOnly === true) return { resumedPrepared: false, result: null }
    throw recoveryBlock(unknownCode, `The service restarted while ${toolName} was executing, but the checkpoint has no durable side-effect record and was not explicitly read-only. Verify local state before retrying.`)
  }
  if (existing.status === 'executing') {
    if (allowIdempotentResume === true) {
      state.resumedExecutingInput = input
      return { resumedPrepared: false, resumedExecuting: true, result: null }
    }
    throw recoveryBlock(unknownCode, `The service restarted while ${toolName} was executing. Its outcome is unknown and it was not replayed.`, ledger.markUnknown(input))
  }
  if (existing.status === 'unknown') {
    throw recoveryBlock(unknownCode, `The outcome of ${toolName} still requires manual verification and was not replayed.`, existing)
  }
  if (existing.status === 'prepared') return { resumedPrepared: true, result: null }
  if (existing.status === 'committed' || existing.status === 'failed') {
    return { resumedPrepared: false, result: ledger.parseOutcome(existing) }
  }
  throw recoveryBlock(conflictCode, `The durable side-effect record for ${toolName} has an invalid state and execution was blocked.`, existing)
}

function prepareDurableSideEffect(context, args, { resumeExecuting = false } = {}) {
  const { ledger, inputFor, toolName, recoveryBlock, conflictCode, unknownCode, state } = context
  const input = inputFor(args)
  if (!input) return { input: null, replayed: false, result: null }
  const record = resumeExecuting === true && state.resumedExecutingInput ? ledger.read(input) : ledger.prepare(input)
  if (!record) throw recoveryBlock(conflictCode, `The durable side-effect record for ${toolName} is missing and execution was blocked.`)
  if (record.status === 'executing') {
    if (resumeExecuting === true && state.resumedExecutingInput) return { input, replayed: false, resumedExecuting: true, result: null }
    throw recoveryBlock(unknownCode, `A prior ${toolName} execution did not record a final outcome and was not replayed.`, ledger.markUnknown(input))
  }
  if (record.status === 'unknown') {
    throw recoveryBlock(unknownCode, `The outcome of ${toolName} requires manual verification and was not replayed.`, record)
  }
  if (record.status === 'committed' || record.status === 'failed') {
    return { input, replayed: true, result: ledger.parseOutcome(record) }
  }
  if (record.status !== 'prepared') {
    throw recoveryBlock(conflictCode, `The durable side-effect record for ${toolName} could not be prepared safely.`, record)
  }
  return { input, replayed: false, result: null }
}

function rethrowSideEffectExecutionError(context, { error, input, started, returned, result, checkpointFlushErrorCode }) {
  const { ledger, toolName, recoveryBlock, unknownCode } = context
  if (input && started && !returned) {
    const knownFailedOutcome = knownFailedSideEffectOutcomes.get(error)
    if (knownFailedOutcome) {
      let persistedKnownFailure = false
      try { persistedKnownFailure = ledger.finish(input, { status: 'failed', outcome: knownFailedOutcome })?.status === 'failed' } catch { /* fail closed as unknown below */ }
      if (persistedKnownFailure) throw error
    }
    const failure = sanitizeSideEffectFailure(error)
    let unknown = null
    try {
      unknown = ledger.markUnknown(input, { outcome: { ok: false, code: unknownCode, error: failure.message, retryable: false, requiresUserVerification: true, failure } })
    } catch { /* preserve safe diagnostic */ }
    throw recoveryBlock(unknownCode, `${toolName} raised an error after crossing the side-effect boundary. It may have partially completed and was not replayed.`, unknown, { failure })
  }
  if (input && returned && error?.code !== checkpointFlushErrorCode) {
    if (error?.unsafeToReplay === true) throw error
    const failure = sanitizeSideEffectFailure(error)
    let unknown = null
    try { unknown = ledger.markUnknown(input, { outcome: { ...result, failure } }) } catch { /* preserve safe diagnostic */ }
    throw recoveryBlock(unknownCode, `The returned outcome of ${toolName} could not be persisted safely. Verify local state before retrying.`, unknown, { failure })
  }
  throw error
}

export function createSideEffectExecution({
  ledger, durableToolNames, isDurableSideEffect, toolName, call, job, step,
  approvalOrigin, approvalSessionId, createScope, recoveryBlock, conflictCode, unknownCode,
}) {
  const executionState = { resumedExecutingInput: null }
  const enabledFor = (args) => Boolean(ledger) && (
    typeof isDurableSideEffect === 'function' ? isDurableSideEffect(args) === true : durableToolNames?.has(toolName) === true
  )
  const inputFor = (args, { requireCurrentSideEffect = true } = {}) => {
    if (!ledger || (requireCurrentSideEffect && !enabledFor(args))) return null
    try {
      return { scope: createScope({ job, step, approvalOrigin, approvalSessionId }), toolCallId: call.id, idempotencyKey: call.idempotencyKey, toolName, args }
    } catch (error) {
      throw recoveryBlock(conflictCode, `The durable identity for ${toolName} is incomplete: ${error?.message || String(error)}`)
    }
  }
  const executionContext = { call, ledger, inputFor, toolName, recoveryBlock, conflictCode, unknownCode, state: executionState }
  const recover = (checkpointArgs, options) => recoverDurableSideEffect(executionContext, checkpointArgs, options)
  const prepare = (args, options) => prepareDurableSideEffect(executionContext, args, options)
  const markExecuting = (input) => {
    const claim = ledger.claimExecution(input)
    if (claim?.claimed !== true || claim.record?.status !== 'executing') {
      throw recoveryBlock(unknownCode, `The durable execution boundary for ${toolName} is already claimed or could not be recorded safely. It was not executed.`, claim?.record || null)
    }
  }
  const blockResumedExecution = () => {
    if (!executionState.resumedExecutingInput) return null
    const input = executionState.resumedExecutingInput
    executionState.resumedExecutingInput = null
    const unknown = ledger.markUnknown(input)
    if (unknown?.status !== 'unknown') {
      throw recoveryBlock(unknownCode, `The resumed ${toolName} execution was blocked, but its durable outcome could not be marked unknown safely.`, unknown)
    }
    return unknown
  }
  const prepareRecoveryPlan = (input, plan) => {
    if (!input || typeof ledger?.prepareRecovery !== 'function') {
      throw recoveryBlock(conflictCode, `The durable recovery-plan store for ${toolName} is unavailable. The side effect was not executed.`)
    }
    return ledger.prepareRecovery(input, plan)
  }
  const readRecoveryPlan = (input) => {
    if (!input || typeof ledger?.readRecovery !== 'function') {
      throw recoveryBlock(unknownCode, `The durable recovery plan for ${toolName} is unavailable. Verify local state before retrying.`)
    }
    return ledger.readRecovery(input)
  }
  const finish = (input, result, isSuccessful) => {
    let record
    if (result && typeof result === 'object' && result.requiresUserVerification === true) {
      record = ledger.markUnknown(input, { outcome: result })
      if (record?.status !== 'unknown') {
        throw recoveryBlock(unknownCode, `The returned outcome of ${toolName} requires manual verification, but it could not be recorded as unknown safely.`, record)
      }
    } else {
      record = ledger.finish(input, { status: isSuccessful(result) ? 'committed' : 'failed', outcome: result })
    }
    executionState.resumedExecutingInput = null
    return record
  }
  const rethrowExecutionError = (details) => rethrowSideEffectExecutionError({ ledger, toolName, recoveryBlock, unknownCode }, details)
  return Object.freeze({ enabledFor, recover, prepare, markExecuting, blockResumedExecution, prepareRecoveryPlan, readRecoveryPlan, finish, rethrowExecutionError })
}
