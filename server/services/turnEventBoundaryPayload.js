import { toolApprovalFollowUp } from '../../shared/turnEventProjection.js'
import { modelProviderStopDiagnostic } from '../../shared/modelProviderStopDiagnostic.js'

const INCOMPLETE_BOUNDARY_DEFAULTS = Object.freeze({
  'turn.cancelled': {
    incompleteReason: 'turn_incomplete',
    missingRequirements: ['remaining_task_steps'],
    nextAction: 'retry_turn',
  },
  'turn.failed': {
    incompleteReason: 'turn_incomplete',
    missingRequirements: ['remaining_task_steps'],
    nextAction: 'retry_turn',
  },
  'turn.interrupted': {
    incompleteReason: 'model_call_interrupted',
    missingRequirements: ['model_response', 'remaining_task_steps'],
    nextAction: 'resume_turn',
  },
  'turn.blocked': {
    incompleteReason: 'recovery_blocked',
    missingRequirements: ['execution_environment_repair', 'explicit_recovery_retry'],
    nextAction: 'retry_recovery',
  },
  'turn.paused': {
    incompleteReason: 'turn_incomplete',
    missingRequirements: ['user_clarification'],
    nextAction: 'provide_input',
  },
})

function withoutLegacyPresentationFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const stable = { ...value }
  delete stable.message
  delete stable.hint
  delete stable.reason
  const providerDiagnostic = modelProviderStopDiagnostic(value)
  if (providerDiagnostic) stable.reason = providerDiagnostic
  return stable
}

function normalizedBoundaryStringList(value, fallback) {
  const values = Array.isArray(value) && value.length > 0 ? value : fallback
  return [...new Set(values.map((entry) => String(entry || '').trim()).filter(Boolean))].slice(0, 16)
}

export function incompleteBoundaryPayload(type, value) {
  const defaults = INCOMPLETE_BOUNDARY_DEFAULTS[type]
  if (!defaults) return value
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const error = source.error && typeof source.error === 'object' && !Array.isArray(source.error)
    ? source.error
    : null
  const approvalFollowUp = type === 'turn.failed' || type === 'turn.blocked'
    ? toolApprovalFollowUp(error?.code || source.code) : null
  const stableSource = withoutLegacyPresentationFields(source)
  if (approvalFollowUp) {
    stableSource.error = { code: 'APPROVAL_REQUIRED', ...withoutLegacyPresentationFields(error), ...approvalFollowUp, retryable: false }
  } else if (error) stableSource.error = withoutLegacyPresentationFields(error)
  const rawIncompleteReason = String(
    source.incompleteReason || error?.incompleteReason || defaults.incompleteReason,
  ).trim().toLowerCase()
  const incompleteReason = /^[a-z][a-z0-9_]{1,95}$/u.test(rawIncompleteReason)
    ? rawIncompleteReason
    : defaults.incompleteReason
  const missingRequirements = normalizedBoundaryStringList(
    source.missingRequirements || error?.missingRequirements,
    defaults.missingRequirements,
  )
  const rawNextAction = String(
    source.nextAction || error?.nextAction || defaults.nextAction,
  ).trim().toLowerCase().slice(0, 80)
  const nextAction = /^[a-z][a-z0-9_]{0,79}$/u.test(rawNextAction)
    ? rawNextAction
    : defaults.nextAction
  return {
    ...stableSource,
    incompleteReason,
    missingRequirements,
    nextAction,
    ...approvalFollowUp,
    ...(approvalFollowUp && type === 'turn.blocked' ? { retryable: false } : {}),
    verifiedLocalFiles: Array.isArray(source.verifiedLocalFiles)
      ? source.verifiedLocalFiles
      : Array.isArray(error?.verifiedLocalFiles) ? error.verifiedLocalFiles : [],
    retainedLocalFiles: Array.isArray(source.retainedLocalFiles)
      ? source.retainedLocalFiles
      : Array.isArray(error?.retainedLocalFiles) ? error.retainedLocalFiles : [],
  }
}
