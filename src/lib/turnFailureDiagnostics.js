import { FINAL_ANSWER_AUDIT_CODE as audit, FINAL_ANSWER_EVIDENCE_CONTRADICTION } from '../../shared/finalAnswerAuditCodes.js'

// Public categories only. Never display a rejected answer, raw exception or an
// unrecognized audit label as the reason for an evidence failure.
const AUDIT_COPY = new Map([
  [audit.contradictedTests, ['errors.testResultContradiction', 'errors.requirePassingTest']],
  [audit.unverifiedTests, ['errors.testResultUnverified', 'errors.requirePassingTest']],
  [audit.unverifiedFileMutation, ['errors.fileWriteUnverified', 'errors.requireFileWrite']],
  [audit.objectiveCheckContradiction, ['errors.objectiveCheckFailed', 'errors.requireObjectiveCheck']],
  [audit.scopedAssertionCountMismatch, ['errors.assertionCountMismatch', 'errors.requireAssertionCount']],
  [audit.visualVerificationMissing, ['errors.visualCheckMissing', 'errors.requireVisualCheck']],
])

const DRIFT_COPY = new Map([
  ['TURN_EXECUTION_ENVIRONMENT_MISSING', 'errors.executionSnapshotMissing'],
  ['TURN_MODEL_BINDING_DRIFT', 'errors.executionModelChanged'],
  ['TURN_PERMISSION_CONTEXT_DRIFT', 'errors.executionPermissionChanged'],
  ['TURN_POLICY_CONTEXT_DRIFT', 'errors.executionPolicyChanged'],
  ['TURN_TOOL_CATALOG_DRIFT', 'errors.executionCatalogChanged'],
  ['TURN_TOOL_IMPLEMENTATION_DRIFT', 'errors.executionToolChanged'],
  ['TURN_RUNTIME_PLUGIN_RELEASE_DRIFT', 'errors.executionPluginChanged'],
  ['TURN_RUNTIME_PLUGIN_RELEASE_UNPINNED', 'errors.executionPluginUnpinned'],
  ['TOOL_IMPLEMENTATION_REVISION_UNAVAILABLE', 'errors.executionToolUnavailable'],
  ['PLUGIN_RELEASE_CORRUPT', 'errors.executionPluginCorrupt'],
  ['MODEL_REQUEST_CONTEXT_DRIFT', 'errors.executionRequestChanged'],
])

function evidenceDiagnostic(failure) {
  const requirements = Array.isArray(failure.missingRequirements) ? failure.missingRequirements : []
  const issues = requirements.slice(0, 16).map(key => AUDIT_COPY.get(key)).filter(Boolean)
  const missingKeys = [...new Set(issues.map(([, requirement]) => requirement))]
  return {
    kind: 'evidence',
    reasonKey: issues[0]?.[0] || 'chatMessages.incompleteReasonFinalAnswerContradiction',
    missingKeys: missingKeys.length ? missingKeys : ['chatMessages.incompleteRequirementGroundedEvidence'],
    nextKey: 'errors.reviewPendingChecks',
  }
}

// Only unwrap generic recovery envelopes. A stale nested cause must never
// replace a cancellation, an approval refusal or an unknown side-effect outcome.
export function turnFailureDiagnostic(failure, fallbackCode = '', meta = null) {
  if (!failure || typeof failure !== 'object') return null
  const code = String(failure.code || fallbackCode).trim().toUpperCase()
  const rawReason = String(failure.incompleteReason || '').trim()
  const reason = /^[A-Za-z][A-Za-z0-9_]{1,95}$/u.test(rawReason) ? rawReason.toUpperCase() : ''
  const generic = !code || code === 'TURN_INCOMPLETE' || code === 'TURN_FAILED'
  if (code === FINAL_ANSWER_EVIDENCE_CONTRADICTION || (generic && reason === FINAL_ANSWER_EVIDENCE_CONTRADICTION)) {
    return evidenceDiagnostic(failure)
  }
  const earlyFailure = code === 'TURN_FAILED' && reason === 'TURN_INCOMPLETE'
    && meta?.serverIterations === 0 && meta.serverLastSequence === 1 && meta.failed === true
    && !meta.serverPartialText && !meta.toolCalls?.length && !meta.serverArtifactIds?.length
    && !failure.requiresUserVerification && !failure.modelRequestDiagnostics && !failure.status
  const setupReason = code === 'TURN_ENVIRONMENT_SETUP_FAILED' ? 'errors.turnEnvironmentSetupFailed'
    : code === 'TURN_LOOP_START_FAILED' ? 'errors.turnLoopStartFailed'
      : earlyFailure ? 'errors.turnNoExecutionRecorded' : null
  if (setupReason) return { kind: 'startup', reasonKey: setupReason, missingKeys: [], nextKey: 'errors.turnStartupNext' }
  let key = DRIFT_COPY.get(code)
  if (code === 'TURN_RECOVERY_BLOCKED' || code === 'TURN_RECOVERY_DEAD_LETTER'
    || (generic && ['RECOVERY_BLOCKED', 'RECOVERY_ATTEMPTS_EXHAUSTED'].includes(reason))) {
    if (failure.recovery?.requiresUserVerification === true) return null
    const cause = failure.cause?.code || failure.recovery?.error?.code
      || failure.recovery?.cause?.code || failure.recovery?.errorCode
    key = DRIFT_COPY.get(String(cause || '').trim().toUpperCase())
  }
  return key ? { kind: 'drift', reasonKey: key, missingKeys: [], nextKey: 'errors.reviewRecoveryContext' } : null
}
