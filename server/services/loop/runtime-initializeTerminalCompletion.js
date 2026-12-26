import { isTrustedPdfLayoutReceipt } from '../../utils/pdfLayoutReceipt.js'
import {
  FINAL_ANSWER_CLAIM_REJECTED_PHASE,
  FINAL_ANSWER_EVIDENCE_CONTRADICTION,
  isFinalAnswerAuditCode,
  HOST_EDIT_HANDOFF_REJECTED_PHASE,
  HOST_EDIT_HANDOFF_REPLY_INVALID,
  isHostEditHandoffIssue,
} from '../../../shared/finalAnswerAuditCodes.js'
import { normalizeMutationTarget, targetsMatch } from './heuristics/mutationClassification.js'
import { consumeVerificationObservation } from './verificationObservationStage.js'
import { formatIncompleteTerminalText } from './incompleteTerminalPresentation.js'
import { sourceHandoffViolation } from './runtimeState.js'
import { missingRequirementsForIncompleteReason, normalizeIncompleteReason } from '../turnTerminalProjection.js'
import { completionPolicyDiagnostics } from './completionPolicy.js'
import { MAX_LOCAL_HTML_DELIVERY_RETRIES, PROJECT_SCOPE_TARGET } from './heuristics/constants.js'
import { isSuccessfulPdfLayoutVerification, requestedPdfSectionLabel } from './heuristics/capabilityChecks.js'

/** Structured completion-policy diagnostics for an incomplete terminal. */
function completionPolicyMetadata(s) {
  const completionPolicies = completionPolicyDiagnostics(s)
  return completionPolicies.length > 0 ? { completionPolicies } : {}
}

function normalizedRequirements(reason, provided) {
  const requirements = [...new Set((Array.isArray(provided)
    ? provided
    : missingRequirementsForIncompleteReason(reason))
    .map((value) => String(value || '').trim().toLowerCase())
    .filter((value) => /^[a-z][a-z0-9_]{1,95}$/u.test(value)))]
  if (requirements.length === 0) requirements.push('remaining_task_steps')
  return requirements
}

async function reportFinalClaimRejection(s, code, suppliedCodes) {
  if (code !== FINAL_ANSWER_EVIDENCE_CONTRADICTION || !Array.isArray(suppliedCodes)) return
  const codes = new Set(suppliedCodes.filter(isFinalAnswerAuditCode))
  try {
    for (const auditCode of codes) {
      await s.onModelPhase?.({ phase: FINAL_ANSWER_CLAIM_REJECTED_PHASE, iteration: s.iter, error: auditCode })
    }
  } catch { /* Diagnostics do not replace the existing terminal rejection. */ }
}

function pendingMutationRequirements(s) {
  const requirements = new Set()
  for (const target of s.pendingMutationTargets) {
    if (target === PROJECT_SCOPE_TARGET) requirements.add('diff_or_project_check')
    else if (s.pendingCleanupTargets.has(target)) requirements.add('deletion_verification')
    else requirements.add('mutation_readback')
  }
  if (s.pendingDeletionTargets.size) requirements.add('deletion_verification')
  return requirements.size ? [...requirements] : null
}

function createFinishIncomplete(s, formatIncompleteTerminalText) {
  return async ({
    text,
    reason,
    code = null,
    missingRequirements = null,
    finalAnswerAuditCodes = null,
    auditedPartialText = '',
    hostHandoffIssue = null,
    retryable,
    manualRetryable,
    taskVerification = null,
    steeringLeaseId = null,
    sourceHandoffFiltered = false,
  }) => {
    const incompleteReason = normalizeIncompleteReason(reason)
    const pending = incompleteReason === 'post_mutation_verification_missing' && !missingRequirements
      ? pendingMutationRequirements(s) : null
    const requirements = normalizedRequirements(incompleteReason, missingRequirements ?? pending)
    if (code === FINAL_ANSWER_EVIDENCE_CONTRADICTION && Array.isArray(finalAnswerAuditCodes)) {
      // Use the existing public structured channel. Never send the rejected
      // draft, private tool output, or arbitrary diagnostics to the client.
      requirements.push(...finalAnswerAuditCodes.filter(isFinalAnswerAuditCode))
    }
    // Only the non-contradictory, explicit failure-report path can retain
    // model prose. Keep the incomplete state and the normal handoff filters.
    const partialText = incompleteReason === 'task_verification_repair_pending' && auditedPartialText
      ? s.protectTerminalText(auditedPartialText, { incomplete: true }) : ''
    const terminalMetadata = {
      ...(partialText ? { partialText } : {}),
      ...(code ? { code: String(code) } : {}),
      missingRequirements: [...new Set(requirements)],
      ...(typeof retryable === 'boolean' ? { retryable } : {}),
      ...(typeof manualRetryable === 'boolean' ? { manualRetryable } : {}),
      ...(taskVerification ? { taskVerification } : {}),
      ...completionPolicyMetadata(s),
    }
    const localizedText = partialText || (sourceHandoffFiltered
      ? s.protectTerminalText(text, { incomplete: true })
      : formatIncompleteTerminalText(incompleteReason, {
          locale: s.locale,
          fallbackText: text,
          missingRequirements: terminalMetadata.missingRequirements,
          hasVerificationTools: s.availableVerificationToolNames?.length > 0,
          maxIterations: s.maxIters,
          preserveFallbackText: incompleteReason === 'iteration_limit_reached',
        }))
    const safePartialResult = s.partialResultFallback.apply({
      text: localizedText,
      incomplete: true,
      reason: incompleteReason,
    })
    s.finalText = s.protectTerminalText(safePartialResult.text, { incomplete: true })
    const completion = await s.steeringController.prepareCompletion({
      text: s.finalText,
      leaseId: steeringLeaseId,
      incomplete: true,
      reason: incompleteReason,
    })
    if (!completion.closed) return { deferredForSteering: true }
    s.suppressTerminalArtifacts()
    if (!completion.prepared) s.convo.push({ role: 'assistant', content: s.finalText })
    let checkpointConfirmed
    try {
      checkpointConfirmed = await s.persistTurn({
        final: {
          text: s.finalText,
          iterations: s.iter + 1,
          incomplete: true,
          reason: incompleteReason,
          ...terminalMetadata,
        },
      }) === true
      s.finalCheckpointPersisted = true
      if (!completion.prepared) await s.steeringController.acknowledge(steeringLeaseId)
    } catch (error) {
      await s.steeringController.release(steeringLeaseId)
      throw error
    }
    // A user steering deferral or failed checkpoint is not a terminal rejection.
    await reportFinalClaimRejection(s, code, finalAnswerAuditCodes)
    if (checkpointConfirmed && code === HOST_EDIT_HANDOFF_REPLY_INVALID && isHostEditHandoffIssue(hostHandoffIssue)) {
      try { await s.onModelPhase?.({ phase: HOST_EDIT_HANDOFF_REJECTED_PHASE, iteration: s.iter, error: hostHandoffIssue }) }
      catch { /* The rejection is already committed; this is advisory telemetry. */ }
    }
    return s.emitTurnStopping({
      text: s.finalText,
      artifactIds: s.artifactIds,
      ...s.deliverySelectionFields(),
      iterations: s.iter + 1,
      incomplete: true,
      reason: incompleteReason,
      ...terminalMetadata,
      recovery: s.recovery,
    })
  }
}

function createLocalHtmlFailureHandler(s, maximumRetries) {
  return async ({ failure, content = '', steeringLeaseId = null }) => {
    if (!failure) {
      s.localHtmlDeliveryRetries = 0
      return { scheduled: false, result: null }
    }
    if (s.localHtmlDeliveryRetries >= maximumRetries) {
      return {
        scheduled: false,
        result: await s.finishIncomplete({
          reason: 'local_html_delivery_validation_failed',
          steeringLeaseId,
        }),
      }
    }
    s.localHtmlDeliveryRetries += 1
    s.appendLocalHtmlDeliveryRepairPrompt(failure, content)
    if (s.iter + 1 >= s.maxIters) s.maxIters = s.iter + 3
    await s.persistTurn()
    await s.steeringController.acknowledge(steeringLeaseId)
    return { scheduled: true, result: null }
  }
}

function createFinishTerminalResult(s, { formatIncompleteTerminalText, sourceHandoffViolation }) {
  return async (result, {
    steeringLeaseId = null,
    finalMetadata = {},
    appendTextToConversation = true,
    deferForSteering = true,
  } = {}) => {
    const sourceHandoffFiltered = result?.incomplete === true
      && s.requiresSourceHandoffProtection
      && Boolean(sourceHandoffViolation(result?.text))
    const sourceSafeText = sourceHandoffFiltered
      ? s.protectTerminalText(result?.text, { incomplete: true })
      : ''
    const preserveFallbackText = sourceHandoffFiltered
      || result?.code === 'AGENT_BUDGET_EXHAUSTED'
      || result?.budgetExceeded === true
      || result?.noProgress === true
    let incompleteMetadata = {}
    if (result?.incomplete === true) {
      const incompleteReason = normalizeIncompleteReason(
        result.budgetExceeded === true
          ? 'execution_budget_exhausted'
          : result.noProgress === true
            // A no-progress stop that knows its own reason keeps it; the generic
            // code is only the fallback for one that does not.
            ? (result.incompleteReason || 'tool_no_progress')
            : String(result.code || '').trim().toUpperCase() === 'REASONING_RUNAWAY'
              ? 'reasoning_runaway'
              : result.reason,
      )
      incompleteMetadata = {
        missingRequirements: normalizedRequirements(incompleteReason, result.missingRequirements),
        ...(typeof result.retryable === 'boolean' ? { retryable: result.retryable } : {}),
        ...(typeof result.manualRetryable === 'boolean'
          ? { manualRetryable: result.manualRetryable }
          : {}),
        ...(result.taskVerification ? { taskVerification: result.taskVerification } : {}),
        ...completionPolicyMetadata(s),
      }
      result = {
        ...result,
        text: sourceHandoffFiltered
          ? sourceSafeText
          : formatIncompleteTerminalText(incompleteReason, {
              locale: s.locale,
              fallbackText: result?.text,
              hasVerificationTools: s.availableVerificationToolNames?.length > 0,
              maxIterations: s.maxIters,
              preserveFallbackText,
            }),
        reason: incompleteReason,
        ...incompleteMetadata,
      }
    }
    result = s.partialResultFallback.apply(result)
    const terminalIsIncomplete = result?.incomplete === true
      || result?.paused === true
      || result?.interrupted === true
      || result?.budgetExceeded === true
      || result?.noProgress === true
    const text = s.protectTerminalText(result?.text, { incomplete: terminalIsIncomplete })
    const completion = await s.steeringController.prepareCompletion({
      text,
      leaseId: steeringLeaseId,
      incomplete: result?.incomplete === true,
      reason: result?.reason || null,
      deferForSteering,
    })
    if (!completion.closed) return null
    const isUserPaused = result?.paused === true
      && String(result?.clarification?.reason_code || result?.clarification?.reasonCode || '').trim().toLowerCase() === 'user_paused'
    if (result?.incomplete === true || result?.interrupted === true || (result?.paused === true && !isUserPaused)) {
      s.suppressTerminalArtifacts()
    }
    if (!completion.prepared && text && appendTextToConversation) {
      s.convo.push({ role: 'assistant', content: text })
    }
    await s.persistTurn({
      final: {
        text,
        iterations: Math.max(1, Number(result?.iterations) || s.iter + 1),
        incomplete: result?.incomplete === true,
        reason: result?.reason || null,
        ...finalMetadata,
        ...incompleteMetadata,
      },
    })
    s.finalCheckpointPersisted = Boolean(text.trim())
    return s.emitTurnStopping({ ...result, text, ...s.deliverySelectionFields() })
  }
}

export function installTerminalCompletion(s) {

  s.finishIncomplete = createFinishIncomplete(s, formatIncompleteTerminalText)
  const localHtmlRetryLimit = s.loopPolicyMode === 'light'
    ? Math.min(2, MAX_LOCAL_HTML_DELIVERY_RETRIES)
    : MAX_LOCAL_HTML_DELIVERY_RETRIES
  s.handleLocalHtmlDeliveryFailure = createLocalHtmlFailureHandler(
    s,
    localHtmlRetryLimit,
  )
  s.finishTerminalResult = createFinishTerminalResult(s, {
    formatIncompleteTerminalText,
    sourceHandoffViolation,
  })
}

function pdfLayoutBinding(s) {
  return {
    userId: s.executionScope?.userId || s.job?.userId || null,
    sessionId: s.executionScope?.sessionId || s.job?.sessionId || null,
    executionId: s.executionScope?.jobId || s.job?.id || null,
    projectDirectory: s.executionScope?.projectDirectory || s.verificationProjectDirectory || null,
    sectionLabel: requestedPdfSectionLabel(s.executionIntentText),
  }
}

function recomputePdfLayoutVerification(s) {
  s.pdfLayoutVerificationObserved = s.pdfLayoutTargets.size > 0
    && [...s.pdfLayoutTargets].every((target) => [...s.pdfLayoutReceipts.values()].some((receipt) => (
      targetsMatch(receipt.output.path, target, s.executionScope)
    )))
}

export function initializePdfLayoutCompletion(s) {
  s.pdfLayoutTargets = new Set((s.restoredState?.completionGuards?.pdfLayoutTargets || [])
    .map(normalizeMutationTarget).filter((value) => /\.pdf$/iu.test(value)))
  const expected = pdfLayoutBinding(s)
  s.pdfLayoutReceipts = new Map((s.restoredState?.completionGuards?.pdfLayoutReceipts || [])
    .filter((receipt) => isTrustedPdfLayoutReceipt(receipt, expected)
      && (!expected.sectionLabel || receipt.sectionLabel === expected.sectionLabel))
    .map((receipt) => [receipt.output.path, receipt]))
  recomputePdfLayoutVerification(s)
}

export function recordPdfLayoutMutation(s, targets) {
  const files = [...targets].map(normalizeMutationTarget).filter((value) => /\.pdf$/iu.test(value))
  if (!files.length) return
  for (const file of files) s.pdfLayoutTargets.add(file)
  s.pdfLayoutReceipts.clear()
  s.pdfLayoutVerificationObserved = false
}

export function recordPdfLayoutReceipt(s, call, result) {
  if (!isSuccessfulPdfLayoutVerification(call, result, { ...pdfLayoutBinding(s), targets: [...s.pdfLayoutTargets] })) return false
  const receipt = result.pdfLayoutVerification
  if (s.pdfLayoutTargets.size === 0) s.pdfLayoutTargets.add(receipt.output.path)
  s.pdfLayoutReceipts.set(receipt.output.path, receipt)
  recomputePdfLayoutVerification(s)
  return s.pdfLayoutVerificationObserved
}

export function recordVerificationObservations(s, outcome, executedCall, succeeded) {
  consumeVerificationObservation(Object.freeze({
    call: executedCall, result: outcome.result, succeeded,
    htmlTargets: Object.freeze([...s.localHtmlDeliveryTargets]), executionScope: s.executionScope,
  }), Object.freeze({
    observe: (call, result) => s.taskWork.verify(call, result, {
      mutationObserved: s.mutationExecutionRequested && s.mutationExecutionObserved,
      batchId: s.iteration?.taskVerificationBatchId,
    }),
    repairPrompt: s.taskWork.repairPrompt,
    normalizeTarget: normalizeMutationTarget, targetsMatch,
  }), Object.freeze({
    markProgress: () => s.loopGuard.markProgress?.(),
    resetRetries: () => { s.mutationVerificationRetries = 0 },
    appendMessage: (message) => s.iteration.deferredPostBatchMessages.push(message),
    retainHtml: (path, content) => s.localHtmlReadSources.set(path, content),
  }))
  if (s.requiresPdfLayoutVerification && recordPdfLayoutReceipt(s, executedCall, outcome.result)) {
    s.pdfLayoutVerificationRetries = 0
  }
}
