import {
  MAX_ARTIFACT_DELIVERY_RETRIES,
  MAX_DIRECTORY_RESUME_RETRIES,
  MAX_DELIVERABLE_SELECTION_RETRIES,
  MAX_EXECUTION_EVIDENCE_RETRIES,
  MAX_LOCAL_HTML_DELIVERY_RETRIES,
  MAX_MUTATION_VERIFICATION_RETRIES,
  MAX_PDF_LAYOUT_VERIFICATION_RETRIES,
  MAX_SOURCE_HANDOFF_RETRIES,
} from './heuristics/constants.js'

export const COMPLETION_POLICY_SCHEMA_VERSION = 1
export const COMPLETION_POLICY_VERSION = 1

const definePolicy = (id, stateKey, limit, scope, resetOn, onExhausted, extra = {}) => Object.freeze({
  id, stateKey, limit, active: true, scope, resetOn, onExhausted, ...extra,
})

export const COMPLETION_POLICIES = Object.freeze([
  definePolicy('artifact_delivery', 'artifactDeliveryRetries', MAX_ARTIFACT_DELIVERY_RETRIES,
    'a required persisted artifact has not been delivered yet',
    'a verified required artifact is delivered, steering arrives, or the delivery contract becomes satisfiable',
    'incomplete terminal with artifact_delivery_not_converged'),
  definePolicy('execution_evidence', 'executionEvidenceRetries', MAX_EXECUTION_EVIDENCE_RETRIES,
    'a claimed local mutation has no concrete execution evidence',
    'never within the turn; one repair attempt is allowed and the count is monotonic',
    'incomplete terminal with execution_evidence_missing', { monotonic: true }),
  definePolicy('directory_resume', 'directoryResumeRetries', MAX_DIRECTORY_RESUME_RETRIES,
    'the turn is waiting on a verified local directory authorization',
    'never within the turn; bounded by MAX_DIRECTORY_RESUME_RETRIES across the whole turn',
    'incomplete terminal until the directory is authorized', { monotonic: true }),
  definePolicy('mutation_verification', 'mutationVerificationRetries', MAX_MUTATION_VERIFICATION_RETRIES,
    'a local mutation has not been re-read and verified',
    'a verification call clears every pending mutation/deletion target',
    'incomplete terminal with post_mutation_verification_missing'),
  definePolicy('pdf_layout_verification', 'pdfLayoutVerificationRetries', MAX_PDF_LAYOUT_VERIFICATION_RETRIES,
    'a generated PDF has not passed layout verification',
    'a successful PDF layout verification is observed',
    'incomplete terminal with pdf_layout_verification_missing'),
  definePolicy('deliverable_selection', 'deliverableSelectionRetries', MAX_DELIVERABLE_SELECTION_RETRIES,
    'the final deliverable set has not been selected',
    'a valid deliverable selection or safe fallback is applied',
    'incomplete terminal with deliverable_selection_missing'),
  definePolicy('source_handoff', 'sourceHandoffRetries', MAX_SOURCE_HANDOFF_RETRIES,
    'terminal text would hand source code back instead of delivering the artifact',
    'never within the turn; bounded by MAX_SOURCE_HANDOFF_RETRIES across the whole turn',
    'terminal text is filtered to a concise blocker', { monotonic: true }),
  definePolicy('local_html_delivery', 'localHtmlDeliveryRetries', MAX_LOCAL_HTML_DELIVERY_RETRIES,
    'a local HTML delivery fails side-preview validation',
    'the HTML delivery validates, or the turn reaches a terminal state',
    'incomplete terminal with local_html_delivery_validation_failed'),
  definePolicy('execution_reasoning', 'executionReasoningRetries', null,
    'legacy compatibility field kept readable across checkpoints',
    'not applicable; no active increment or threshold',
    'not applicable', { active: false }),
])

export const COMPLETION_POLICY_IDS = Object.freeze(COMPLETION_POLICIES.map((p) => p.id))
const POLICY_BY_ID = Object.freeze(Object.fromEntries(COMPLETION_POLICIES.map((p) => [p.id, p])))
const POLICY_BY_STATE_KEY = Object.freeze(Object.fromEntries(COMPLETION_POLICIES.filter((p) => p.stateKey).map((p) => [p.stateKey, p])))

export const completionPolicyById = (id) => POLICY_BY_ID[String(id || '')] || null
export const completionPolicyForStateKey = (stateKey) => POLICY_BY_STATE_KEY[String(stateKey || '')] || null
export const completionPolicyStateKeys = () => COMPLETION_POLICIES.map((p) => p.stateKey).filter(Boolean)

function normalizeAttempts(raw) {
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

export function describeCompletionPolicies(state = {}) {
  return COMPLETION_POLICIES.map((policy) => {
    const attempts = state && policy.stateKey ? normalizeAttempts(state[policy.stateKey]) : 0
    const exhausted = policy.active && policy.limit != null && attempts >= policy.limit
    return Object.freeze({
      id: policy.id, stateKey: policy.stateKey, active: policy.active, limit: policy.limit,
      attempts, remaining: policy.limit == null ? null : Math.max(0, policy.limit - attempts), exhausted,
    })
  })
}

export function exhaustedCompletionPolicies(state = {}) {
  return describeCompletionPolicies(state).filter((entry) => entry.exhausted).map((entry) => entry.id)
}

export function completionPolicyDiagnostics(state = {}) {
  return describeCompletionPolicies(state)
    .filter((entry) => entry.attempts > 0)
    .slice(0, 16)
    .map(({ id, attempts, limit, exhausted }) => Object.freeze({ id, attempts, limit, exhausted }))
}

function unsupportedCompletionPolicyVersion(version) {
  return Object.assign(new Error(`Unsupported completion policy version: ${String(version)}`), {
    code: 'COMPLETION_POLICY_VERSION_UNSUPPORTED',
    retryable: false,
    version: Number.isSafeInteger(version) ? version : null,
  })
}

export function restoreCompletionPolicyState(guards = {}) {
  const rawVersion = guards?.completionPolicyVersion
  const hasVersion = rawVersion !== undefined && rawVersion !== null && rawVersion !== ''
  const version = hasVersion ? Number(rawVersion) : 0
  if (hasVersion && (!Number.isSafeInteger(version) || version < 0)) throw unsupportedCompletionPolicyVersion(rawVersion)
  if (version > COMPLETION_POLICY_VERSION) throw unsupportedCompletionPolicyVersion(version)
  const counters = {}
  for (const policy of COMPLETION_POLICIES) {
    if (policy.stateKey) counters[policy.stateKey] = normalizeAttempts(guards?.[policy.stateKey])
  }
  return Object.freeze({ version: COMPLETION_POLICY_VERSION, sourceVersion: version, legacy: !hasVersion, counters: Object.freeze(counters) })
}

export function completionPolicyAttempts(guards, stateKey) {
  return stateKey ? restoreCompletionPolicyState(guards).counters[stateKey] || 0 : 0
}
