import { canonicalizeSkillId } from '../../shared/artifactIntent.js'
import { modelProviderStopDiagnostic } from '../../shared/modelProviderStopDiagnostic.js'
import {
  PERMANENT_FAILED_RETRY_REJECTION_CODES,
  TURN_ENGINE_SHUTDOWN_FAILURE_CODES,
  TURN_HOST_PRE_EXECUTION_FAILURE_CODES,
} from '../../shared/turnFailureCodes.js'

const SKILL_ARTIFACT_TYPES = {
  ppt: 'pptx',
  doc: 'docx',
  excel: 'xlsx',
  webpage: 'html',
}

const MODEL_SETUP_FAILURE_CODES = new Set([
  'MODEL_CONFIG_MISSING',
  'MODEL_PROVIDER_NOT_FOUND',
  'MODEL_PROVIDER_DISABLED',
  'MODEL_PROVIDER_MODEL_INVALID',
  'MODEL_PROVIDER_UNVERIFIED',
  'MODEL_PROVIDER_CHAT_ONLY',
  'MODEL_PROVIDER_UNAVAILABLE',
  'MODEL_PROVIDER_CONFIG_CHANGED',
  'MODEL_PROVIDER_BINDING_MISSING',
  'MODEL_PROVIDER_AMBIGUOUS',
  'MODEL_AUTH_FAILED',
  'MODEL_ENDPOINT_NOT_FOUND',
  'MODEL_ENDPOINT_TIMEOUT',
  'MODEL_ENDPOINT_UNREACHABLE',
  'MODEL_ENDPOINT_HTTP_ERROR',
  'MODEL_ENDPOINT_PROBE_FAILED',
  'MODEL_NOT_FOUND',
  'MODEL_INVALID',
  'MODEL_REQUIRED',
  'MODEL_MISMATCH',
  'MODEL_TOOLS_UNSUPPORTED',
  'MODEL_FIRST_TOKEN_TIMEOUT',
  'MODEL_TIMEOUT',
  'MODEL_UPSTREAM_ERROR',
])

// These failures are produced by deterministic loop guards after execution
// has already started. The stable code selects client-localized copy; the
// server message remains diagnostic data and must never become assistant text.
const STRUCTURED_EXECUTION_FAILURE_KEYS = new Map([
  ['REASONING_RUNAWAY', 'errors.turnReasoningRunaway'],
  ['REPEATED_TOOL_CALL', 'errors.turnRepeatedToolCall'],
  ['REPEATED_TOOL_CALL_WINDOW', 'errors.turnRepeatedToolCall'],
  ['MODEL_CALL_INTERRUPTED', 'errors.turnModelInterrupted'],
  ['TURN_INTERRUPTED', 'errors.turnModelInterrupted'],
  ['TURN_MODEL_RUNTIME_NOT_CONFIGURED', 'errors.turnRuntimeCapabilityMissing'],
  ['TURN_PROMPT_RUNTIME_NOT_CONFIGURED', 'errors.turnRuntimeCapabilityMissing'],
  ['TURN_ATOMIC_CHECKPOINT_UNSUPPORTED', 'errors.turnCheckpointFailure'],
  ['TURN_ATOMIC_CHECKPOINT_COMMIT_MISMATCH', 'errors.turnCheckpointFailure'],
  ['TURN_CHECKPOINT_IDENTITY_CONFLICT', 'errors.turnCheckpointFailure'],
  ['TURN_CHECKPOINT_PERSISTENCE_FAILED', 'errors.turnCheckpointFailure'],
  ['TURN_EVENT_PERSISTENCE_FAILED', 'errors.turnPersistenceFailure'],
  ['TURN_TERMINAL_PERSISTENCE_FAILED', 'errors.turnPersistenceFailure'],
  ['TURN_FAILED_RETRY_NOT_ALLOWED', 'errors.turnFailedRetryNotAllowed'],
  ['TURN_FAILED_RETRY_LIMIT_REACHED', 'errors.turnRetryLimitReached'],
  ['TURN_FAILED_RETRY_UNSUPPORTED', 'errors.turnFailedRetryUnsupported'],
  ['TURN_FAILED_RETRY_CHECKPOINT_REQUIRED', 'errors.turnFailedRetryCheckpointRequired'],
  ['TURN_FAILED_RETRY_CHECKPOINT_CONFLICT', 'errors.turnFailedRetryCheckpointConflict'],
  ['TURN_FAILED_RETRY_EVENT_INVALID', 'errors.turnFailedRetryEventInvalid'],
  ['TURN_FAILED_RETRY_ATTEMPT_INVALID', 'errors.turnFailedRetryAttemptInvalid'],
  ['TURN_FAILED_RETRY_PROJECTION_INVALID', 'errors.turnFailedRetryProjectionInvalid'],
  ['TURN_INCOMPLETE', 'errors.turnIncomplete'],
  ['TOOL_ERROR_STREAK', 'errors.turnToolErrorStreak'],
  ['TOOL_NO_PROGRESS_HARD_LIMIT', 'errors.turnNoProgress'],
  ['TURN_EXECUTION_ENVIRONMENT_MISSING', 'errors.turnExecutionContextChanged'],
  ['TURN_MODEL_BINDING_DRIFT', 'errors.turnExecutionContextChanged'],
  ['TURN_PERMISSION_CONTEXT_DRIFT', 'errors.turnExecutionContextChanged'],
  ['TURN_POLICY_CONTEXT_DRIFT', 'errors.turnExecutionContextChanged'],
  ['TURN_TOOL_CATALOG_DRIFT', 'errors.turnExecutionContextChanged'],
  ['TURN_TOOL_IMPLEMENTATION_DRIFT', 'errors.turnExecutionContextChanged'],
  ['TURN_RUNTIME_PLUGIN_RELEASE_DRIFT', 'errors.turnExecutionContextChanged'],
  ['TURN_RUNTIME_PLUGIN_RELEASE_UNPINNED', 'errors.turnExecutionContextChanged'],
  ['TOOL_IMPLEMENTATION_REVISION_UNAVAILABLE', 'errors.turnExecutionContextChanged'],
  ['PLUGIN_RELEASE_CORRUPT', 'errors.turnExecutionContextChanged'],
  ['MODEL_REQUEST_CONTEXT_DRIFT', 'errors.turnExecutionContextChanged'],
  ['SIDE_EFFECT_LEDGER_CONFLICT', 'errors.turnRecoveryBlocked'],
  ['SIDE_EFFECT_LEDGER_OUTCOME_INVALID', 'errors.turnRecoveryBlocked'],
  ['SIDE_EFFECT_OUTCOME_UNKNOWN', 'errors.turnRecoveryBlocked'],
  ['MODEL_INSUFFICIENT_BALANCE', 'errors.modelInsufficientBalance'],
  ['MODEL_AUTH_FAILED', 'errors.modelAuthenticationFailed'],
  ['MODEL_RATE_LIMITED', 'errors.modelRateLimited'],
  ['MODEL_ENDPOINT_NOT_FOUND', 'errors.modelEndpointNotFound'],
  ['MODEL_ENDPOINT_TIMEOUT', 'errors.modelEndpointTimeout'],
  ['MODEL_ENDPOINT_UNREACHABLE', 'errors.modelEndpointUnavailable'],
  ['MODEL_CONTEXT_LIMIT', 'errors.modelContextLimit'],
  ['MODEL_NOT_LOADED', 'errors.modelNotLoaded'],
  ['MODEL_REQUEST_REJECTED', 'errors.modelRequestRejected'],
  ['MODEL_UPSTREAM_ERROR', 'errors.modelUpstreamError'],
  ['MODEL_REQUEST_OUTCOME_UNKNOWN', 'errors.turnRecoveryBlocked'],
  ['TURN_RECOVERY_BLOCKED', 'errors.turnRecoveryBlocked'],
  ['TURN_RECOVERY_DEAD_LETTER', 'errors.turnRecoveryBlocked'],
])

// These errors are raised before an adapter is allowed to contact a provider.
// Network, timeout, authentication, HTTP, and upstream errors are intentionally
// excluded: absence of visible output does not prove that the provider never
// received the request.
const MODEL_PRE_EXECUTION_FAILURE_CODES = new Set([
  'MODEL_CONFIG_MISSING',
  'MODEL_PROVIDER_NOT_FOUND',
  'MODEL_PROVIDER_DISABLED',
  'MODEL_PROVIDER_MODEL_INVALID',
  'MODEL_PROVIDER_UNVERIFIED',
  'MODEL_PROVIDER_CHAT_ONLY',
  'MODEL_PROVIDER_UNAVAILABLE',
  'MODEL_PROVIDER_CONFIG_CHANGED',
  'MODEL_PROVIDER_BINDING_MISSING',
  'MODEL_PROVIDER_AMBIGUOUS',
])

const MODEL_SETUP_MESSAGE_PATTERNS = [
  /MODEL_(?:BASE_URL|NAME|API_KEY)/i,
  /\bmodel\s+(?:service|provider|endpoint)\b[^\n]*(?:not configured|unverified|unavailable|unreachable|not found|timed? out|failed)/i,
  /\b(?:invalid|missing|rejected)\s+(?:api[ _-]?key|credential|model(?:\s+name)?|endpoint)\b/i,
  /\bapi[ _-]?key\b[^\n]*(?:invalid|missing|rejected|unauthorized|forbidden|permission)/i,
  /\b(?:endpoint|provider)\b[^\n]*(?:unreachable|unavailable|not found|timed? out|connection failed)/i,
  /\u540e\u7aef\u6a21\u578b\u672a\u914d\u7f6e/u,
  /\u7f3a\u5c11\s+MODEL_/u,
  /API Key \u65e0\u6548|API Key .*\u6743\u9650/u,
  /\u7aef\u70b9\u4e0d\u53ef\u8fbe|\u6a21\u578b\u6216\u7aef\u70b9\u4e0d\u5b58\u5728|\u6a21\u578b\u540d\u79f0\u65e0\u6548/u,
  /\u8bbe\u7f6e\s*\u2192\s*\u6a21\u578b/u,
]

const INTERNAL_FAILURE_PATTERNS = [
  /Model call failed\s*:/i,
  /This reply could not be completed/i,
  /The requested (?:file|artifact|mutation).*?(?:was not|could not|failed)/i,
  /ARTIFACT_NOT_CREATED/i,
  /(?:tool|artifact|model)[_-](?:execution|write|call)?[_-]?failed/i,
  /(?:^|\n)\s*(?:Error|Exception|TypeError|RangeError|AbortError)\s*:/i,
  /\u4efb\u52a1\u672a\u5b8c\u5168\u5b8c\u6210[^\n]*(?:\u4fdd\u7559|\u4fdd\u5b58)/u,
  /(?:\u5df2\u4fdd\u7559|\u4fdd\u5b58\u5f53\u524d)[^\n]*(?:\u6b8b\u7f3a|\u6587\u4ef6|\u8fdb\u5c55|\u5de5\u5177\u7ed3\u679c)/u,
]

function translated(t, key) {
  return typeof t === 'function' ? String(t(key) || key) : key
}

export function getVisibleTurnClarification(clarification, t) {
  const text = typeof clarification === 'string'
    ? clarification.trim()
    : String(clarification?.question || clarification?.message || '').trim()
  if (text) return text
  const reasonCode = String(
    clarification?.reason_code || clarification?.reasonCode || 'clarification_required',
  ).trim().toLowerCase()
  // A user pause is not a question and not a cancellation: say only what
  // happened, so the UI does not present a resume-able turn as a failure.
  if (reasonCode === 'user_paused') return translated(t, 'chat.serverTurn.pausedByUser')
  if (reasonCode === 'clarification_required') {
    return translated(t, 'errors.clarificationRequired')
  }
  return translated(t, 'errors.clarificationRequired')
}

function directFailureCode(value) {
  if (!value || typeof value === 'string') return ''
  return [
    value?.meta?.serverFailure?.code,
    value?.serverFailure?.code,
    value?.error?.code,
    value?.payload?.error?.code,
    value?.code,
  ].map((code) => String(code || '').trim()).find(Boolean)
    ?.toUpperCase() || ''
}

function failureCode(value) {
  const direct = directFailureCode(value)
  if (direct) return direct

  const displayKey = String(
    value?.meta?.serverFailureDisplayKey
      || value?.serverFailureDisplayKey
      || '',
  ).trim()
  const separator = displayKey.lastIndexOf(':')
  return separator >= 0 ? displayKey.slice(separator + 1).trim().toUpperCase() : ''
}

function failureAction(value) {
  if (!value || typeof value === 'string') return ''
  return [
    value?.meta?.serverFailure?.action,
    value?.serverFailure?.action,
    value?.error?.action,
    value?.payload?.error?.action,
    value?.action,
  ].map((action) => String(action || '').trim()).find(Boolean) || ''
}

function executionStartedState(value) {
  const candidates = [
    value?.meta?.executionStarted,
    value?.executionStarted,
    value?.serverFailure?.executionStarted,
    value?.error?.executionStarted,
    value?.payload?.error?.executionStarted,
  ]
  return candidates.find((candidate) => typeof candidate === 'boolean') ?? null
}

function hasStartedExecution(value) {
  return executionStartedState(value) === true
}

function failureMessage(value) {
  if (typeof value === 'string') return value
  return String(
    value?.message
      || value?.serverFailure?.message
      || value?.meta?.serverFailure?.message
      || value?.payload?.error?.message
      || value?.content
      || '',
  )
}

export function isModelSetupFailure(value) {
  const code = failureCode(value)
  if (code) return MODEL_SETUP_FAILURE_CODES.has(code) || /^MODEL_HTTP_\d{3}$/u.test(code)
  return MODEL_SETUP_MESSAGE_PATTERNS.some((pattern) => pattern.test(failureMessage(value)))
}

export function isRuntimeUnavailableFailure(value) {
  const code = failureCode(value)
  return TURN_HOST_PRE_EXECUTION_FAILURE_CODES.has(code)
    || (code === 'TURN_ENGINE_SHUTDOWN' && executionStartedState(value) === false)
}

export function isRuntimeInterruptionFailure(value) {
  return TURN_ENGINE_SHUTDOWN_FAILURE_CODES.has(failureCode(value))
    && executionStartedState(value) !== false
}

export function isPermanentFailedRetryRejectionFailure(value) {
  return PERMANENT_FAILED_RETRY_REJECTION_CODES.has(failureCode(value))
}

function isPreExecutionFailureForCodes(value, codes) {
  if (value?.role !== 'assistant' || value?.meta?.failed !== true) return false
  if (value?.meta?.executionStarted === true) return false
  if (!codes.has(directFailureCode(value))) return false
  const meta = value?.meta || {}
  const evidenceLists = [
    meta.toolCalls,
    meta.serverArtifacts,
    meta.serverArtifactIds,
    meta.serverDeliveryArtifactIds,
    meta.verifiedLocalFiles,
    meta.retainedLocalFiles,
  ]
  const modelRequestIds = [
    meta.serverRecoveryModelRequestId,
    meta.serverModelRequestId,
    meta.modelRequestId,
    meta.serverFailure?.modelRequestId,
    meta.serverFailure?.details?.modelRequestId,
    value?.serverFailure?.modelRequestId,
    value?.serverFailure?.details?.modelRequestId,
    value?.error?.modelRequestId,
    value?.payload?.error?.modelRequestId,
    value?.modelRequestId,
  ]
  const modelInvocations = [
    meta.modelInvocation,
    meta.serverModelInvocation,
    meta.serverFailure?.modelInvocation,
    value?.modelInvocation,
    value?.error?.modelInvocation,
    value?.payload?.error?.modelInvocation,
  ]
  const partialText = String(
    meta.serverPartialText
      || meta.modelPartialText
      || meta.partialText
      || '',
  ).trim()
  return meta.serverRecoveryBlocked !== true
    && !String(meta.serverRecoveryKind || '').trim()
    && meta.unsafeToReplay !== true
    && meta.requiresUserVerification !== true
    && value?.unsafeToReplay !== true
    && value?.requiresUserVerification !== true
    && !evidenceLists.some((items) => Array.isArray(items) && items.length > 0)
    && !modelRequestIds.some((id) => String(id || '').trim())
    && !modelInvocations.some((invocation) => invocation && typeof invocation === 'object')
    && !partialText
}

export function isModelPreExecutionFailure(value) {
  if (failureAction(value) === 'restart_runtime') return false
  return isPreExecutionFailure(value)
}

export function isTurnHostPreExecutionFailure(value) {
  if (directFailureCode(value) === 'TURN_ENGINE_SHUTDOWN') {
    return executionStartedState(value) === false
      && isPreExecutionFailureForCodes(value, TURN_ENGINE_SHUTDOWN_FAILURE_CODES)
  }
  return isPreExecutionFailureForCodes(value, TURN_HOST_PRE_EXECUTION_FAILURE_CODES)
}

export function isPreExecutionFailure(value) {
  return isPreExecutionFailureForCodes(value, MODEL_PRE_EXECUTION_FAILURE_CODES)
    || isTurnHostPreExecutionFailure(value)
}

function visibleModelFailureKey(value) {
  const code = failureCode(value)
  const httpStatus = /^MODEL_HTTP_(\d{3})$/u.exec(code)?.[1]
  if (httpStatus === '401' || httpStatus === '403') return 'errors.modelAuthenticationFailed'
  if (httpStatus === '404') return 'errors.modelEndpointNotFound'
  if (httpStatus === '408' || httpStatus === '504') return 'errors.modelEndpointTimeout'
  if (httpStatus) return 'errors.modelEndpointUnavailable'
  if (code === 'MODEL_PROVIDER_NOT_FOUND' || code === 'MODEL_PROVIDER_MODEL_INVALID') return 'errors.modelEndpointNotFound'
  if (code === 'MODEL_PROVIDER_DISABLED') return 'errors.modelProviderChanged'
  if (code === 'MODEL_PROVIDER_UNVERIFIED') return 'errors.modelProviderUnverified'
  if (code === 'MODEL_PROVIDER_CHAT_ONLY' || code === 'MODEL_TOOLS_UNSUPPORTED') return 'errors.modelProviderChatOnly'
  if (code === 'MODEL_PROVIDER_CONFIG_CHANGED' || code === 'MODEL_PROVIDER_BINDING_MISSING') return 'errors.modelProviderChanged'
  if (code === 'MODEL_PROVIDER_AMBIGUOUS') return 'errors.modelConfigurationFailure'
  if (code === 'MODEL_AUTH_FAILED') return 'errors.modelAuthenticationFailed'
  if (code === 'MODEL_ENDPOINT_NOT_FOUND' || code === 'MODEL_NOT_FOUND') return 'errors.modelEndpointNotFound'
  if (code === 'MODEL_ENDPOINT_TIMEOUT'
    || code === 'MODEL_FIRST_TOKEN_TIMEOUT'
    || code === 'MODEL_TIMEOUT') return 'errors.modelEndpointTimeout'
  if ([
    'MODEL_PROVIDER_UNAVAILABLE',
    'MODEL_ENDPOINT_UNREACHABLE',
    'MODEL_ENDPOINT_HTTP_ERROR',
    'MODEL_ENDPOINT_PROBE_FAILED',
    'MODEL_UPSTREAM_ERROR',
  ].includes(code)) return 'errors.modelEndpointUnavailable'
  return 'errors.modelConfigurationFailure'
}

function publicFailureDetail(message, t) {
  const detail = String(message || '').trim()
  if (!detail) return translated(t, 'errors.chatFailure')
  if (isModelSetupFailure(detail)) return translated(t, visibleModelFailureKey(detail))
  if (INTERNAL_FAILURE_PATTERNS.some((pattern) => pattern.test(detail))) {
    return translated(t, 'errors.chatFailure')
  }
  // Raw provider and runtime errors are normally English-only. They are useful
  // in logs, but presenting them as the assistant's final reply exposes
  // implementation details without giving the user an actionable next step.
  return translated(t, 'errors.chatFailure')
}

function structuredExecutionFailureDetail(value, t) {
  const key = STRUCTURED_EXECUTION_FAILURE_KEYS.get(failureCode(value))
  return key ? translated(t, key) : ''
}

export function artifactTypeForSkill(skillId) {
  return SKILL_ARTIFACT_TYPES[canonicalizeSkillId(skillId)] || undefined
}

export function buildChatFailureMessage(error = '', t) {
  const detail = typeof error === 'string'
    ? publicFailureDetail(error, t)
    : getVisibleModelErrorMessage(error, t)
  const base = `\n\n${detail}`
  if (!isModelSetupFailure(error)) return base
  const action = translated(t, 'errors.modelConfigurationAction')
  if (!action || detail.includes(action)) return base
  return `${base}\n\n${action}`
}

export function buildChatFailureDisplayKey(turnId, error) {
  const normalizedTurnId = String(turnId || 'unknown-turn').trim() || 'unknown-turn'
  const code = String(error?.serverFailure?.code || error?.code || 'MODEL_CALL_FAILED').trim() || 'MODEL_CALL_FAILED'
  return `${normalizedTurnId}:${code}`
}

export function getVisibleModelErrorMessage(error, t) {
  if (error?.code === 'EMPTY_MODEL_RESPONSE_LENGTH') return t('errors.emptyModelResponseLength')
  if (error?.code === 'EMPTY_MODEL_RESPONSE') return t('errors.emptyModelResponse')
  const code = failureCode(error)
  const providerFailure = error?.meta?.serverFailure || error?.serverFailure
    || error?.error || error?.payload?.error || error
  const providerDiagnostic = modelProviderStopDiagnostic(providerFailure)
  if (providerDiagnostic) return providerDiagnostic
  const status = Number(error?.status)
  if (status === 401 || code === 'UNAUTHORIZED') return translated(t, 'errors.sessionExpired')
  if (['TURN_REQUEST_FAILED', 'TURN_REQUEST_UNCONFIRMED'].includes(code)) {
    return translated(t, 'errors.networkFailed')
  }
  if (Number.isInteger(status) && status >= 500) return translated(t, 'errors.serverError')
  // A turn can be marked `interrupted` for either a model interruption or a
  // local-runtime shutdown. Prefer the durable cause code before interpreting
  // the generic lifecycle flag, otherwise MODEL_CALL_INTERRUPTED is presented
  // as an unrelated local-runtime restart.
  const structuredExecutionFailure = structuredExecutionFailureDetail(error, t)
  if (structuredExecutionFailure) return structuredExecutionFailure
  // Provider failures can terminate a turn through the interrupted lifecycle
  // path. Preserve the stable provider cause before interpreting the generic
  // lifecycle flag as a local-runtime restart.
  if (isModelSetupFailure(error)) return translated(t, visibleModelFailureKey(error))
  if (error?.meta?.interrupted === true || error?.interrupted === true) {
    return translated(t, 'errors.runtimeInterrupted')
  }
  if (isRuntimeInterruptionFailure(error)) return translated(t, 'errors.runtimeInterrupted')
  if (isRuntimeUnavailableFailure(error)) {
    return translated(t, hasStartedExecution(error) ? 'errors.runtimeInterrupted' : 'errors.runtimeUnavailable')
  }
  return publicFailureDetail(failureMessage(error), t)
}
