import { getVisibleModelErrorMessage } from '../../../../lib/chatFlowGuards.js'
import { turnFailureDiagnostic } from '../../../../lib/turnFailureDiagnostics.js'
import { normalizePublicFailureCode } from '../../../../../shared/turnEventProjection.js'
import { redactSensitiveText } from '../../../../../shared/sensitiveText.js'
import { modelRequestFailureCopy } from '../../../../lib/modelRequestDiagnostics.js'
import { modelProviderStopDiagnostic } from '../../../../../shared/modelProviderStopDiagnostic.js'
import { SUPPORTED_LANGUAGES, translateKey } from '../../../../i18n/translations.js'

const SAVED_INCOMPLETE_COPY = new Set(SUPPORTED_LANGUAGES.flatMap(({ code }) => [
  translateKey('chatMessages.replyPartiallyCompleted', code),
  translateKey('errors.turnIncomplete', code),
]))

// Only the entire persisted status is a match; quoting it in prose is not.
export function savedIncompleteSummary(content) {
  const text = typeof content === 'string' ? content.trim() : ''
  return SAVED_INCOMPLETE_COPY.has(text) ? text : ''
}

export function savedDiagnosticSummary(content, diagnostic) {
  if (!content || typeof content !== 'string') return false
  const text = content.trim()
  if (savedIncompleteSummary(text)) return true
  if (diagnostic.kind === 'startup' && SUPPORTED_LANGUAGES.some(({ code }) => text === translateKey('errors.chatFailure', code))) return true
  const keys = diagnostic.kind === 'evidence'
    ? ['errors.legacyChatFailure', 'errors.legacyEvidenceStop', 'chatMessages.incompleteReasonFinalAnswerContradiction']
    : ['errors.legacyContextDrift', 'errors.turnExecutionContextChanged']
  return SUPPORTED_LANGUAGES.some(({ code }) => [...keys, diagnostic.reasonKey]
    .some(key => text === translateKey(key, code)))
}

// Validate the original text before case normalization. Unicode case folding can
// otherwise turn confusables such as `K` into an apparently valid ASCII code.
const INCOMPLETE_REASON_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{1,95}$/u

const REASON_KEYS = Object.freeze({
  artifact_delivery_not_converged: 'chatMessages.incompleteReasonArtifactDelivery',
  // The artifact domain, not chatMessages: that module is at its size limit and
  // this table already reaches into `toolApproval` and `errors` for the same
  // reason — the message belongs to the thing it is about.
  artifact_format_policy_blocked: 'artifact.formatPolicyBlocked',
  deliverable_selection_missing: 'chatMessages.incompleteReasonDeliverableSelection',
  directory_resume_not_converged: 'chatMessages.incompleteReasonDirectory',
  empty_model_response: 'chatMessages.incompleteReasonEmptyModelResponse',
  execution_budget_exhausted: 'chatMessages.incompleteReasonBudget',
  execution_evidence_missing: 'chatMessages.incompleteReasonExecutionEvidence',
  plan_response_invalid: 'errors.turnPlanResponseInvalid',
  external_application_window: 'chatMessages.incompleteReasonExternalApp',
  final_answer_evidence_contradiction: 'chatMessages.incompleteReasonFinalAnswerContradiction',
  final_answer_evidence_review_missing: 'chatMessages.incompleteReasonFinalAnswerReview',
  goal_plan_approval_required: 'chatMessages.incompleteReasonGoalPlanApproval',
  goal_plan_changed: 'chatMessages.incompleteReasonGoalPlanChanged',
  goal_plan_state_unavailable: 'chatMessages.incompleteReasonGoalPlanUnavailable',
  iteration_limit_reached: 'chatMessages.incompleteReasonIterationLimit',
  local_html_delivery_validation_failed: 'chatMessages.incompleteReasonHtmlValidation',
  model_call_interrupted: 'errors.turnModelInterrupted',
  model_output_truncated: 'chatMessages.incompleteReasonOutputTruncated',
  model_not_loaded: 'chatMessages.incompleteReasonModelNotLoaded',
  model_request_outcome_unknown: 'chatMessages.modelRequestUnknownBody',
  pdf_layout_verification_missing: 'chatMessages.incompleteReasonPdfValidation',
  post_mutation_verification_missing: 'chatMessages.incompleteReasonMutationVerification',
  recovery_blocked: 'errors.turnRecoveryBlocked',
  recovery_attempts_exhausted: 'chatMessages.incompleteReasonRecoveryExhausted',
  reasoning_exhausted: 'chatMessages.incompleteReasonReasoningExhausted',
  reasoning_runaway: 'chatMessages.incompleteReasonReasoningRunaway',
  side_effect_outcome_unknown: 'chatMessages.sideEffectUnknownBody',
  task_verification_repair_exhausted: 'chatMessages.incompleteReasonVerificationExhausted',
  task_verification_repair_pending: 'chatMessages.incompleteReasonVerificationPending',
  tool_no_progress: 'chatMessages.incompleteReasonNoProgress',
  // The authorization family. Without these the card printed the raw code
  // ("APPROVAL_DENIED") as its reason.
  approval_denied: 'toolApproval.reasonDenied',
  approval_required: 'toolApproval.reasonRequired',
  approval_expired: 'toolApproval.reasonExpired',
  tool_permission_denied: 'toolApproval.reasonPermission',
  tool_authorization_unavailable: 'toolApproval.reasonAuthorization',
  explicit_read_only_constraint: 'toolApproval.reasonReadOnly',
  explicit_tool_free_constraint: 'toolApproval.reasonToolFree',
  tool_disabled_by_config: 'toolApproval.reasonToolDisabled',
})

const REQUIREMENT_KEYS = Object.freeze({
  authorized_directory: 'chatMessages.incompleteRequirementDirectory',
  bounded_model_response: 'chatMessages.incompleteRequirementBoundedModelResponse',
  reasoning_step_budget: 'chatMessages.reasoningStepBudget',
  reasoning_repetition: 'chatMessages.reasoningRepetition',
  reasoning_hard_budget: 'chatMessages.reasoningHardBudget',
  reasoning_recovery_spent: 'chatMessages.reasoningRecoverySpent',
  deliverable_artifact: 'chatMessages.incompleteRequirementArtifact',
  deliverable_docx: 'chatMessages.incompleteRequirementDocx',
  deliverable_html: 'chatMessages.incompleteRequirementHtml',
  deliverable_image: 'chatMessages.incompleteRequirementImage',
  deliverable_pdf: 'chatMessages.incompleteRequirementPdf',
  deliverable_pptx: 'chatMessages.incompleteRequirementPptx',
  deliverable_xlsx: 'chatMessages.incompleteRequirementXlsx',
  deliverable_selection: 'chatMessages.incompleteRequirementSelection',
  diff_or_project_check: 'chatMessages.incompleteRequirementProjectCheck',
  deletion_verification: 'chatMessages.incompleteRequirementDeletion',
  execution_evidence: 'chatMessages.incompleteRequirementExecutionEvidence',
  scoped_tool_response: 'errors.planResponseRequired',
  external_app_verification: 'chatMessages.incompleteRequirementExternalApp',
  external_application_window: 'chatMessages.incompleteRequirementExternalApp',
  final_answer_consistency_review: 'chatMessages.incompleteRequirementFinalAnswerReview',
  goal_plan_approval: 'chatMessages.incompleteRequirementGoalPlanApproval',
  current_goal_plan_review: 'chatMessages.incompleteRequirementGoalPlanReview',
  goal_plan_state_verification: 'chatMessages.incompleteRequirementGoalPlanVerification',
  grounded_verification_evidence: 'chatMessages.incompleteRequirementGroundedEvidence',
  html_resource_validation: 'chatMessages.incompleteRequirementHtmlValidation',
  loaded_model: 'chatMessages.incompleteRequirementLoadedModel',
  model_response: 'chatMessages.incompleteRequirementModelResponse',
  model_service_available: 'chatMessages.incompleteRequirementModelService',
  mutation_readback: 'chatMessages.incompleteRequirementReadback',
  operation_outcome_verification: 'chatMessages.incompleteRequirementOutcomeVerification',
  passing_project_check: 'chatMessages.incompleteRequirementPassingProjectCheck',
  pdf_layout_validation: 'chatMessages.incompleteRequirementPdfValidation',
  progress_after_last_checkpoint: 'chatMessages.incompleteRequirementProgress',
  execution_environment_repair: 'chatMessages.incompleteRequirementEnvironmentRepair',
  explicit_recovery_retry: 'chatMessages.incompleteRequirementExplicitRetry',
  remaining_task_steps: 'chatMessages.incompleteRequirementRemainingSteps',
  verification_failure_repair: 'chatMessages.incompleteRequirementVerificationRepair',
  conclusive_project_verification: 'chatMessages.incompleteRequirementConclusiveVerification',
  rerun_verification_scope: 'chatMessages.incompleteRequirementVerificationRerun',
  user_direction: 'toolApproval.requirementUserDirection',
  tool_approval: 'toolApproval.requirementApproval',
  renewed_tool_approval: 'toolApproval.requirementRenewedApproval',
  tool_permission: 'toolApproval.requirementPermission',
  authorization_state_repair: 'toolApproval.requirementAuthorization',
  explicit_user_authorization: 'toolApproval.requirementWriteAuthorization',
  enabled_tool_configuration: 'toolApproval.requirementToolConfig',
})

const DEFAULT_REQUIREMENTS = Object.freeze({
  artifact_delivery_not_converged: ['deliverable_artifact'],
  artifact_format_policy_blocked: ['deliverable_artifact'],
  deliverable_selection_missing: ['deliverable_selection'],
  directory_resume_not_converged: ['authorized_directory'],
  empty_model_response: ['model_response'],
  execution_budget_exhausted: ['remaining_task_steps'],
  execution_evidence_missing: ['execution_evidence'],
  plan_response_invalid: ['scoped_tool_response'],
  external_application_window: ['external_app_verification'],
  final_answer_evidence_contradiction: ['grounded_verification_evidence'],
  final_answer_evidence_review_missing: ['final_answer_consistency_review'],
  goal_plan_approval_required: ['goal_plan_approval'],
  goal_plan_changed: ['current_goal_plan_review'],
  goal_plan_state_unavailable: ['goal_plan_state_verification'],
  iteration_limit_reached: ['remaining_task_steps'],
  local_html_delivery_validation_failed: ['html_resource_validation'],
  model_call_interrupted: ['model_response', 'remaining_task_steps'],
  model_not_loaded: ['loaded_model'],
  model_request_outcome_unknown: ['operation_outcome_verification'],
  pdf_layout_verification_missing: ['pdf_layout_validation'],
  post_mutation_verification_missing: ['mutation_readback', 'diff_or_project_check'],
  recovery_blocked: ['execution_environment_repair', 'explicit_recovery_retry'],
  recovery_attempts_exhausted: ['execution_environment_repair', 'explicit_recovery_retry'],
  reasoning_runaway: ['bounded_model_response'],
  side_effect_outcome_unknown: ['operation_outcome_verification'],
  task_verification_repair_exhausted: [
    'verification_failure_repair',
    'passing_project_check',
    'explicit_recovery_retry',
  ],
  task_verification_repair_pending: [
    'verification_failure_repair',
    'passing_project_check',
  ],
  tool_no_progress: ['progress_after_last_checkpoint'],
})

const VERIFICATION_STATUS_KEYS = Object.freeze({
  failed: 'chatMessages.incompleteVerificationFailed',
  indeterminate: 'chatMessages.incompleteVerificationIndeterminate',
  rerun_required: 'chatMessages.incompleteVerificationRerunRequired',
  stale: 'chatMessages.incompleteVerificationStale',
})

const SUCCESS_VERIFICATION_STATUSES = new Set([
  'complete',
  'completed',
  'ok',
  'pass',
  'passed',
  'succeeded',
  'success',
])

const VERIFICATION_DIAGNOSTIC_KEYS = Object.freeze({
  PROCESS_TREE_CLEANUP_FAILED: 'chatMessages.incompleteVerificationProcessTreeCleanupFailed',
})

const VERIFICATION_NEXT_STEP_KEYS = Object.freeze({
  plan_response_invalid: 'errors.planResponseNext',
  task_verification_repair_exhausted: 'chatMessages.incompleteNextVerificationExhausted',
  task_verification_repair_pending: 'chatMessages.incompleteNextVerificationPending',
})

function translated(t, key, values) {
  return String(typeof t === 'function' ? t(key, values) : key)
}

export function compactVerificationSummary(failure, t) {
  const missing = Array.isArray(failure?.missingRequirements) ? [...new Set(failure.missingRequirements)] : []
  const recognized = ['mutation_readback', 'diff_or_project_check', 'deletion_verification']
  if (failure?.incompleteReason === 'post_mutation_verification_missing'
    && missing.length && missing.every(code => recognized.includes(code))) {
    const checks = missing.map(code => t(REQUIREMENT_KEYS[code])).join(' · ')
    const key = 'chatMessages.incompletePendingChecks'
    const summary = t(key, { checks })
    if (summary && summary !== key) return summary
  }
  return t('chatMessages.replyPartiallyCompleted')
}

export function normalizeIncompleteReasonCode(value) {
  const reason = String(value || '').trim()
  return INCOMPLETE_REASON_CODE_PATTERN.test(reason) ? reason.toLowerCase() : ''
}

const AUTHORIZATION_REASONS = new Set([
  'approval_denied', 'approval_required', 'approval_expired', 'tool_permission_denied',
  'tool_authorization_unavailable', 'explicit_read_only_constraint',
  'explicit_tool_free_constraint', 'tool_disabled_by_config',
])

/**
 * Whether the incomplete card below the answer already says why the turn
 * stopped in the user's terms. When it does, the answer must not lead with the
 * generic "something went wrong — check your model's tool support" line: for a
 * refusal or a permission stop that sentence is both redundant and wrong.
 */
export function incompleteCardExplainsStop(failure) {
  return normalizeReason(failure || {}) === 'plan_response_invalid'
    || normalizeReason(failure || {}) === 'reasoning_runaway'
    || AUTHORIZATION_REASONS.has(normalizeIncompleteReasonCode(failure?.incompleteReason))
}

export function reasoningStopDetail(msg) {
  if (msg.meta?.serverFailure?.code !== 'REASONING_RUNAWAY') return ''
  const detail = String(msg.meta.serverPartialText || '').trim()
  return /^model=.{1,160} effort=\S+ max_tokens=\d+ type=reasoning_(?:step_budget|hard_budget|repetition)\b/u.test(detail) ? detail : ''
}

export function isBudgetStop(failure) {
  const reason = normalizeIncompleteReasonCode(failure?.incompleteReason)
  return reason === 'reasoning_exhausted'
    || (failure?.code === 'AGENT_BUDGET_EXHAUSTED' && reason === 'model_output_truncated')
}

function budgetStopReason(msg, reasonKey, t) {
  // Older servers used the same reason for both limits and appended a command.
  const partial = String(msg.meta.serverPartialText || '').trim()
  if (/ type=(?:reasoning_exhausted|output_truncated)\b/u.test(partial)) return partial
  const command = partial.indexOf('/compact')
  const text = command < 0 ? partial : partial.slice(0, command).replace(/[^。.!?！？\n]*$/u, '').trim()
  if (!text || /^(?:AGENT_BUDGET_EXHAUSTED|MODEL_OUTPUT_TRUNCATED|REASONING_EXHAUSTED)$/iu.test(text)) {
    return translated(t, reasonKey)
  }
  return text
}

function normalizeReason(failure) {
  const reason = normalizeIncompleteReasonCode(failure?.incompleteReason)
  // Older checkpoints incorrectly classified rejected proposals as missing writes.
  if (failure?.code === 'PLAN_RESPONSE_INVALID' && (!reason || reason === 'execution_evidence_missing')) return 'plan_response_invalid'
  if (reason) return reason
  return normalizePublicFailureCode(failure?.code, 'TURN_INCOMPLETE').toLowerCase()
}

function isGenericCancellation(msg, failure, incompleteReason) {
  if (incompleteReason && incompleteReason !== 'turn_incomplete') return false
  const code = normalizePublicFailureCode(failure.code, 'TURN_INCOMPLETE')
  const confirmed = code === 'TURN_CANCELLED' || (msg?.meta?.cancelled === true && code === 'TURN_INCOMPLETE')
  // A cancellation flag must not erase recovery/permission failures or an
  // unresolved operation. Only the generic terminal fallback is replaceable.
  return confirmed && msg?.meta?.serverConnectionState !== 'blocked'
    && msg?.meta?.serverRecoveryBlocked !== true && !msg?.meta?.serverRecoveryKind
    && !failure.recovery && !failure.cause
}

function defaultRequirementsForReason(reasonCode) {
  const explicit = DEFAULT_REQUIREMENTS[reasonCode]
  if (explicit) return explicit
  const code = String(reasonCode || '').trim().toUpperCase()
  if (/^(?:MODEL_|TURN_MODEL_)/u.test(code)) {
    return ['model_service_available', 'model_response', 'remaining_task_steps']
  }
  if (/^(?:TOOL_|REPEATED_TOOL_CALL)/u.test(code)) {
    return ['progress_after_last_checkpoint', 'remaining_task_steps']
  }
  if (/(?:PERSISTENCE|CHECKPOINT|RUNTIME|CONTEXT_DRIFT|STREAM_TRUNCATED|RECONNECT)/u.test(code)) {
    return ['execution_environment_repair', 'explicit_recovery_retry']
  }
  return []
}

function verificationCheckPresentations(failure, t) {
  const source = failure?.taskVerification
  if (!source || !Array.isArray(source.checks)) return []
  return source.checks.slice(0, 9).map((check) => {
    const status = String(check?.status || '').trim().toLowerCase()
    const kind = String(check?.kind || '').trim().toLowerCase()
    if (!status || !kind || SUCCESS_VERIFICATION_STATUSES.has(status)) return null
    // The same fields feed both the visible details and “Copy diagnostics”.
    // Redact before truncating so a cut-off credential cannot slip through.
    const cwd = redactSensitiveText(check?.cwd).trim().slice(0, 1_000) || '.'
    const command = redactSensitiveText(check?.commandScope || kind).trim().slice(0, 1_000) || kind
    const code = String(check?.code || 'VERIFICATION_INDETERMINATE').trim().toUpperCase()
    const rawDiagnostic = redactSensitiveText(check?.diagnostic).trim().slice(0, 1_200)
    const diagnosticKey = VERIFICATION_DIAGNOSTIC_KEYS[code]
      || VERIFICATION_DIAGNOSTIC_KEYS[rawDiagnostic.toUpperCase()]
    const diagnostic = diagnosticKey
      ? translated(t, diagnosticKey)
      : rawDiagnostic
    return {
      code,
      diagnostic,
      scope: translated(t, 'chatMessages.incompleteVerificationScope', {
        command,
        cwd,
        kind,
        status: VERIFICATION_STATUS_KEYS[status]
          ? translated(t, VERIFICATION_STATUS_KEYS[status])
          : status.toUpperCase(),
      }),
      status,
    }
  }).filter(Boolean)
}

export function buildIncompleteTaskPresentation(msg, t, {
  expectsFileReceipt = false,
  retainedCount = 0,
  verifiedCount = 0,
} = {}) {
  const failure = msg?.meta?.serverFailure || {}
  const diagnostic = turnFailureDiagnostic(failure, '', msg?.meta)
  const incompleteReasonCode = normalizeIncompleteReasonCode(failure.incompleteReason)
  const cancelled = isGenericCancellation(msg, failure, incompleteReasonCode)
  const reasonCode = normalizeReason(failure)
  const reasonKey = REASON_KEYS[reasonCode]
  const recordedUnknownReason = Boolean(
    incompleteReasonCode
    && !reasonKey
    && reasonCode !== 'turn_incomplete'
  )
  const localizedFailureReason = (!incompleteReasonCode || reasonCode === 'recovery_blocked' || !reasonKey)
    && failure.code !== 'TURN_CANCELLED'
    && failure.code !== 'TURN_RECOVERY_BLOCKED'
    ? getVisibleModelErrorMessage(failure, t)
    : ''
  const specificFailureReason = reasonCode !== 'turn_incomplete' && localizedFailureReason
    && localizedFailureReason !== translated(t, 'errors.chatFailure')
    && localizedFailureReason !== translated(t, 'errors.turnRecoveryBlocked')
    && localizedFailureReason !== translated(t, 'errors.turnIncomplete')
      ? localizedFailureReason
      : ''
  // The generic bucket several causes land in. The failure copy is what knows
  // whether the transport named one — a timeout, an HTTP status, a disconnect —
  // and when it did, that description is what the reader needs. Only when it
  // named nothing is this a connection that simply went away.
  const outcomeUnknownCopy = reasonCode === 'model_request_outcome_unknown'
    ? modelRequestFailureCopy(failure, t)
    : null
  const providerStop = modelProviderStopDiagnostic(failure)
  const preciseStop = reasonCode === 'reasoning_runaway' && ['reasoning_repetition','reasoning_hard_budget','reasoning_step_budget']
    .find(key=>Array.isArray(failure.missingRequirements) && failure.missingRequirements.includes(key))
  const reason = cancelled ? translated(t, 'chatMessages.incompleteReasonCancelled')
    : isBudgetStop(failure) ? budgetStopReason(msg, reasonKey, t)
    : diagnostic?.kind === 'startup' ? translated(t, diagnostic.reasonKey)
    : diagnostic ? getVisibleModelErrorMessage(failure, t)
    : preciseStop ? translated(t,REQUIREMENT_KEYS[preciseStop])
    : providerStop || (outcomeUnknownCopy ? outcomeUnknownCopy.reason
    : (reasonCode === 'recovery_blocked' && specificFailureReason) ? specificFailureReason
    : reasonKey
    ? translated(t, reasonKey, { attempts: Number(failure.attempts) || 0 })
    : specificFailureReason || translated(t, recordedUnknownReason
      ? 'chatMessages.incompleteReasonRecordedCode'
      : 'chatMessages.incompleteReasonFallback', { code: reasonCode.toUpperCase() }))
  const rawRequirements = reasonCode === 'plan_response_invalid' ? [] : Array.isArray(failure.missingRequirements)
    ? failure.missingRequirements
    : []
  const requirementCodes = [...new Set((rawRequirements.length > 0
    ? rawRequirements
    : defaultRequirementsForReason(reasonCode))
    .map((value) => String(value || '').trim().toLowerCase())
    .filter((value) => /^[a-z][a-z0-9_]{1,95}$/u.test(value)))]
  const missing = diagnostic?.missingKeys
    ? diagnostic.missingKeys.map(key => translated(t, key))
    : requirementCodes.length > 0
    ? requirementCodes.map((code) => (
        reasonCode === 'model_request_outcome_unknown' && code === 'operation_outcome_verification'
          ? translated(t, 'modelRequestRecovery.verifyModelOutcome') : REQUIREMENT_KEYS[code]
          ? translated(t, REQUIREMENT_KEYS[code])
          : translated(t, 'chatMessages.incompleteRequirementRecordedCode', {
              code: code.toUpperCase(),
            })
      ))
    : [translated(t,
        expectsFileReceipt && verifiedCount + retainedCount === 0
          ? 'chatMessages.incompleteRequirementArtifact'
          : recordedUnknownReason
            ? 'chatMessages.incompleteRequirementRecordedCode'
            : 'chatMessages.incompleteMissingFallback',
        { code: reasonCode.toUpperCase() },
      )]
  // Older retained records may predate the server-side retryability guard.
  // Never advertise a direct retry after the repair budget was exhausted.
  const retryable = reasonCode === 'task_verification_repair_exhausted'
    ? false
    : failure.retryable === true
  const manualRetryable = failure.manualRetryable === true
  const verificationNextStepKey = diagnostic?.nextKey || VERIFICATION_NEXT_STEP_KEYS[reasonCode]
  // A lost connection is not a diagnosis. The reader closed the app or the line
  // dropped — they know. What they need is that the checkpoint survived and how
  // to carry on, in one line. The reason/missing/next-step breakdown below exists
  // for failures that actually have to be read to be acted on.
  //
  // A turn the reader stopped is not a connection that dropped, and the failure
  // code is what says which one happened: a stop arrives as TURN_CANCELLED, an
  // abandoned request arrives as MODEL_REQUEST_OUTCOME_UNKNOWN on a blocked turn.
  // The test is on the code rather than on `cancelled` because a concrete
  // incomplete reason has to read the same whether or not the turn was cancelled.
  const verificationChecks = verificationCheckPresentations(failure, t)
  const connectionLost = !cancelled
    && failure.code !== 'TURN_CANCELLED'
    && reasonCode === 'model_request_outcome_unknown'
    && outcomeUnknownCopy?.specific !== true
    && !providerStop
  const conciseModelStop = !diagnostic && !cancelled
    && failure.code !== 'TURN_CANCELLED'
    && verifiedCount === 0
    && retainedCount === 0
    && verificationChecks.length === 0
    && [
      'model_request_outcome_unknown',
      'model_call_interrupted',
      'model_output_truncated',
      'reasoning_exhausted',
      'empty_model_response',
      'reasoning_runaway',
      'recovery_blocked',
      'recovery_attempts_exhausted',
    ].includes(reasonCode)
  return {
    cancelled,
    hasDiagnostic: Boolean(diagnostic),
    titleKey: cancelled
      ? 'chatMessages.toolStopped'
      : connectionLost ? 'chatMessages.connectionLostTitle' : 'chatMessages.incompleteTitle',
    code: cancelled ? 'TURN_CANCELLED' : reasonCode === 'plan_response_invalid' ? 'PLAN_RESPONSE_INVALID' : incompleteReasonCode.toUpperCase()
      || normalizePublicFailureCode(failure.code, 'TURN_INCOMPLETE'),
    reasoningDetail: reasoningStopDetail(msg),
    missing: cancelled || connectionLost ? [] : missing,
    nextStep: cancelled || connectionLost ? '' : translated(t, (reasonCode === 'model_request_outcome_unknown' ? 'modelRequestRecovery.nextVerifyModel' : verificationNextStepKey) || (retryable
      ? 'chatMessages.incompleteNextRetry'
      : manualRetryable
        ? 'chatMessages.incompleteNextManualRecovery'
        : 'chatMessages.incompleteNextAdjust')),
    reason: connectionLost ? t('chatMessages.connectionLostBody') : reason,
    concise: (cancelled && verifiedCount === 0 && retainedCount === 0 && verificationChecks.length === 0)
      || (connectionLost && verifiedCount === 0 && retainedCount === 0)
      || conciseModelStop,
    retainedCount,
    retryable,
    manualRetryable,
    verificationChecks,
    verifiedCount,
  }
}
