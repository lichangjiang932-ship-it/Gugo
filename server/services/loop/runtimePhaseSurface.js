// @ts-check
/**
 * Phase-specific dependency ports and checked writable-state surfaces for the
 * loop kernel. Every phase executed by `runtime.js` receives a narrow,
 * read-only dependency port containing only its declared capability keys and a
 * checked state proxy that rejects writes outside its declared surface.
 */

/** @typedef {import('../../../types/loop-phase-surface.js').LoopPhaseName} LoopPhaseName */
/** @typedef {import('../../../types/loop-phase-surface.js').LoopRuntimeDependencyName} LoopRuntimeDependencyName */
/** @typedef {import('../../../types/loop-phase-surface.js').LoopPhaseSurfaceError} LoopPhaseSurfaceError */
/** @typedef {import('../../../types/loop-phase-surface.js').PhaseStateWithDependencies} PhaseStateWithDependencies */

export const LOOP_PHASE_SURFACE_ERROR_CODE = 'LOOP_RUNTIME_CONTRACT_VIOLATION'

/** @type {ReadonlyArray<LoopPhaseName>} */
export const LOOP_PHASE_NAMES = Object.freeze([
  'initializeInputs',
  'initializeArtifacts',
  'initializeConversation',
  'initializeCompletion',
  'initializeExecution',
  'initializeSteering',
  'prepareIteration',
  'runModelRequest',
  'processModelResult',
  'executeToolCalls',
  'createOutcomeRecorder',
  'completeToolBatch',
  'completeIteration',
  'finalizeRuntime',
])

/**
 * @param {...LoopRuntimeDependencyName} keys
 * @returns {ReadonlyArray<LoopRuntimeDependencyName>}
 */
function freezePorts(...keys) {
  return Object.freeze(keys)
}

/** @type {Readonly<Record<LoopPhaseName, ReadonlyArray<LoopRuntimeDependencyName>>>} */
export const PHASE_DEPENDENCY_PORTS = Object.freeze({
  initializeInputs: freezePorts('MAX_ITERS', 'getToolMetadata'),
  initializeArtifacts: freezePorts('getToolMetadata', 'goalToolContextForTurn'),
  initializeConversation: freezePorts('DYNAMIC_EXECUTION_TARGET_MARKER'),
  initializeCompletion: freezePorts('LOCAL_HTML_DELIVERY_GUARD_MARKER', 'observeToolCalls'),
  initializeExecution: freezePorts(
    'ARTIFACT_RECOVERY_DIAGNOSIS_MARKER',
    'ARTIFACT_RECOVERY_FORCE_MARKER',
    'MAX_ITERS',
    'createCheckpointBarrier',
    'getToolMetadata',
    'goalToolContextForTurn',
  ),
  initializeSteering: freezePorts(
    'ARTIFACT_RECOVERY_DIAGNOSIS_MARKER',
    'ARTIFACT_RECOVERY_FORCE_MARKER',
    'LIVE_ARTIFACT_CONTRACT_MARKER',
  ),
  prepareIteration: freezePorts(),
  runModelRequest: freezePorts(
    'extractTextToolCalls',
    'filterCurrentDynamicToolSpecs',
    'getToolMetadata',
    'salvageBareJsonToolCall',
    'snapshotDynamicToolSpecRegistrations',
  ),
  processModelResult: freezePorts(
    'DELIVERABLE_SELECTION_FALLBACK_MARKER',
    'DELIVERABLE_SELECTION_GUARD_MARKER',
    'SOURCE_HANDOFF_GUARD_MARKER',
    'observeToolCalls',
  ),
  executeToolCalls: freezePorts('getToolMetadata', 'writeToolAudit'),
  createOutcomeRecorder: freezePorts('DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER'),
  completeToolBatch: freezePorts('getToolMetadata'),
  completeIteration: freezePorts(
    'DELIVERABLE_SELECTION_FALLBACK_MARKER',
    'observeToolCalls',
    'writeToolAudit',
  ),
  finalizeRuntime: freezePorts('observeToolCalls', 'writeToolAudit'),
})

/** @type {Readonly<Record<LoopPhaseName, ReadonlyArray<string>>>} */
export const PHASE_WRITABLE_KEYS = Object.freeze({
  initializeInputs: Object.freeze([
    'acknowledgeSteering', 'activeLoopEvents', 'adjacentArtifacts', 'approvalContext', 'approvalMode',
    'approvalOrigin', 'approvalPrincipal', 'approvalSessionId', 'artifactAuthorizationText',
    'artifactDelivery', 'artifactDeliveryStep', 'artifactIntentOptions', 'artifactReplacementGuard',
    'artifactReplacementValidationError', 'artifactRevisionMode', 'authorizedArtifactTools',
    'beforeFinalCompletion', 'chatToolSelectionDecision', 'claimSteering', 'codeSnippetRequested',
    'compactionArchivePort', 'contextWindow', 'continuableArtifacts', 'currentUserIndex',
    'currentUserMessage', 'currentUserText', 'discoveredPriorArtifacts', 'eligibleFallbackToolSpecs',
    'enableToolHooks', 'exactWorkspaceTargetConstraint', 'exactWorkspaceTargetPaths', 'executeTool',
    'executionGuardMode', 'executionScope', 'explicitArtifactTools', 'explicitSkillId',
    'explicitlyReferencedArtifacts', 'fallbackToolSpecs', 'hasManagedAttachments',
    'independentImageCreationRequested', 'inheritsAdjacentArtifact', 'intentMode', 'intentText',
    'isPriorOutcomeStatusInquiry', 'job', 'loadCheckpoint', 'localArtifactPublicationAllowed',
    'locale', 'loopPolicyMode', 'maxIters', 'messages', 'modelHeartbeatIntervalMs',
    'normalizeArtifactReplacementCall', 'onApprovalPending', 'onApprovalResolved', 'onModelDelta',
    'onModelPhase', 'onProgress', 'onReasoningDelta', 'onToolCall', 'onToolCompleted',
    'onToolStarted', 'patchOnlyWorkspaceIntent', 'previousUserMessage', 'previousUserPrompt',
    'priorArtifactTypes', 'priorArtifacts', 'priorTurnOutcome', 'reconcileModelRequest',
    'releaseSteering', 'requestToolApproval', 'requestedArtifactRevisionMode', 'restored',
    'revisesAdjacentArtifact', 'runModel', 'runtimeBudget', 'saveCheckpoint', 'selectedToolSpecs',
    'sideEffectLedger', 'signal', 'skillId', 'step', 'stepArtifactTools', 'toolResolutionDecision',
    'toolRetryBaseDelayMs', 'toolRetryMaxAttempts', 'toolSpecs', 'toolsConfig',
    'workspaceArtifactTypes',
  ]),
  initializeArtifacts: Object.freeze([
    'activeArtifactContractText', 'activeArtifactOutputPrompt', 'activeToolSpecs',
    'artifactFormatRejections', 'artifactToolSpecCatalog', 'availableVerificationToolNames',
    'capabilityDecisionSnapshot', 'capabilityMode', 'completionPolicyState',
    'directExecutionRequested', 'directoryAuthorizationResolution',
    'directoryAuthorizationResolutions', 'disabledToolGuard', 'disabledToolNames',
    'disabledToolValidationError', 'dynamicExecutionRecoverySignatures',
    'dynamicallyLoadedSkillIds', 'dynamicallyMountedToolNames', 'enforceExecutionIntent',
    'exactWorkspaceTargetPaths', 'executionConvergenceEnabled', 'executionIntentText',
    'expectedArtifactTools', 'explicitReadOnlyConstraint', 'explicitReadOnlyValidationError',
    'explicitToolFree', 'generatedWorkflowStep', 'inheritedCapabilityChallenge',
    'inheritedFreshLocalMutationRevision', 'inheritedLocalMutationContinuation', 'intentMode',
    'job', 'loadedSkillIds', 'mutationExecutionRequested', 'partialResultFallback',
    'pdfLayoutDeliveryEligible', 'priorTurnMutationToolObserved', 'recoveredPriorLocalTargetPaths',
    'recoveredPriorLocalTargets', 'redundantImageGenerationGuard', 'requestedArtifactTools',
    'requiresExecutionEvidence', 'requiresPdfLayoutVerification', 'requiresPersistedArtifact',
    'requiresSourceHandoffProtection', 'restoredArtifactContract', 'restoredDisabledToolNames',
    'restoredDynamicToolNames', 'restoredState', 'revisesAdjacentArtifact', 'selectedToolNames',
    'shouldRestoreExecutionTools', 'skillArtifactTools', 'successfulExpectedPathWriteObserved',
    'textDeliverableOnly', 'workspaceTargetValidationError',
  ]),
  initializeConversation: Object.freeze([
    'artifactIds', 'artifactProvenance', 'convo', 'deliverableSelectionRetries',
    'deliveryArtifactIds', 'deliveryArtifactSelectionArtifactIds',
    'deliveryArtifactSelectionExplicit', 'deliverySelectionFields', 'executionScope',
    'hasCurrentDeliverableSelection', 'hasRuntimeMarker', 'hasSuccessfulRepresentativeRead',
    'invalidateDeliverableSelection', 'localReadEvidenceRetries', 'localReadEvidenceTargets',
    'needsDeliverableSelection', 'outputDirectoryContext', 'previewVerification',
    'protectClarification', 'protectTerminalText', 'recordArtifactIds', 'recoverySessionId',
    'representativeReadCalls', 'representativeReadsInjected', 'requiresLocalArtifactDelivery',
    'requiresLocalReadEvidence', 'requiresRepresentativeRead', 'restoredSelectionArtifactIds',
    'selectDeliverables', 'semanticSummary', 'suppressTerminalArtifacts',
    'verificationProjectDirectories', 'verificationProjectDirectory',
  ]),
  initializeCompletion: Object.freeze([
    'absoluteLocalHtmlPath', 'appendLocalHtmlDeliveryRepairPrompt', 'applySafeDeliverableFallback',
    'artifactContractToolsForProvenance', 'artifactDeliveryRetries',
    'artifactRecoveryDiagnosticRounds', 'artifactRecoveryIterationLimit', 'artifactRecoveryPhase',
    'auxiliaryMutationTargets', 'auxiliaryScriptTarget', 'commandReferencesTarget', 'convo',
    'currentFinalAnswerEvidenceDigest', 'deliveredArtifactTools',
    'deliveryContractReadyForSelection', 'directoryResumeRetries', 'executionConvergence',
    'executionEvidenceObserved', 'executionEvidenceRetries', 'executionReasoningRetries',
    'externalAppLaunchOverflow', 'externalAppLaunches', 'finalAnswerEvidenceReady',
    'finalAnswerEvidenceReview', 'finalAnswerEvidenceSnapshot', 'finalAnswerToolEvidence',
    'forcedArtifactAttemptPending', 'forcedArtifactToolName', 'guardPriorOutcomeStatusText',
    'hasCurrentFinalAnswerEvidenceReview', 'hasPendingMutationVerification',
    'hasPendingTaskVerificationRepair', 'hasRequiredArtifacts', 'hasRequiredExecutionEvidence',
    'hasVerifiedDirectoryResolution', 'inheritedArtifactEvidence', 'isLocalHtmlTarget',
    'localHtmlDeliveryRetries', 'localHtmlDeliveryTargets', 'localHtmlDeliveryValidationPending',
    'localHtmlReadSources', 'missingArtifactBlocker', 'missingArtifactTools',
    'mutatingProbeScripts', 'mutationContentBinding', 'mutationExecutionObserved',
    'mutationSteeringPending', 'mutationVerificationRecovery', 'mutationVerificationRetries',
    'observeTaskVerificationMutation', 'observeTaskVerificationRepair', 'openTodosReminded',
    'pdfLayoutReceipts', 'pdfLayoutTargets', 'pdfLayoutVerificationObserved',
    'pdfLayoutVerificationRetries', 'pendingDeletionTargets', 'pendingMutationTargets',
    'prepareFinalAnswerEvidenceReview', 'priorOutcomeMutationObserved', 'readSourceForHtmlTarget',
    'recomputeDeliveredArtifactTools', 'recoveredHistoricalTargets',
    'recoveredMutationVerificationPending', 'requestedMutationContract',
    'requiresFinalAnswerEvidenceReview', 'restoredArtifactRecoveryPhase',
    'restoredMutationTargets', 'safeFallbackDeliverableIds', 'sourceHandoffRetries',
    'taskVerificationRepair',
    'taskVerificationRepairBlockerText', 'taskVerificationRepairDetails',
    'taskVerificationRepairExhausted', 'taskVerificationRepairPrompt', 'todoBaselineSignature',
    'validateLocalHtmlDeliveries', 'verifiedRecoveredMutationObserved', 'workspaceFsBaseline',
    'workspaceGitBaseline',
  ]),
  initializeExecution: Object.freeze([
    'appendArtifactRecoveryDiagnosisPrompt', 'appendForcedArtifactPrompt', 'appliedSteeringIds',
    'artifactRecoveryActive', 'artifactRecoveryDiagnosticRounds',
    'artifactRecoveryIterationLimit', 'artifactRecoveryPhase', 'buildCheckpointState',
    'checkpointBarrier', 'checkpointCalls', 'clearArtifactRecovery', 'compactionCheckpoint',
    'completionDeferredForSteering', 'convo', 'emitToolProgress', 'emitTurnStopping',
    'extendArtifactRecoveryWindow', 'failureRecovery', 'finalCheckpointPersisted', 'finalText',
    'forcedArtifactAttemptPending', 'forcedArtifactRequestPending', 'forcedArtifactToolName',
    'goalExecutionValidationError', 'goalPlanBinding', 'injectRepresentativeReadsBeforeModel',
    'iter', 'iterationWindow', 'iterationWindowStart', 'knownReadOrOwnedPaths',
    'loopEventContext', 'maxIters', 'modelBudgetExceededAfterResponse', 'modelInvocation',
    'outputContinuation', 'pendingEphemeralToolMessages', 'pendingFailureRecoveryPrompt',
    'pendingRepeatCallReminder', 'pendingRepeatCallReminders', 'persistTurn', 'progressState',
    'recovery', 'repeatCallGuard', 'restoredFinalIsInterrupted', 'restoredFinalIsTerminal',
    'restoredLocalHtmlDeliveryFailure', 'restoredModelInvocation', 'runtimePromptFingerprint',
    'scheduleArtifactRecoveryDiagnosis', 'scheduleForcedArtifactAttempt', 'steeringController',
  ]),
  initializeSteering: Object.freeze([
    'activeArtifactContractText', 'activeArtifactOutputPrompt', 'activeToolSpecs',
    'appendSteeringMessages', 'artifactDeliveryRetries', 'availableVerificationToolNames',
    'budget', 'callTrackedModel', 'compactionCheckpoint', 'convergenceBlockFor', 'convo',
    'finalCheckpointPersisted', 'finalText', 'finishIncomplete', 'finishTerminalResult',
    'handleLocalHtmlDeliveryFailure', 'localHtmlDeliveryRetries', 'loopGuard', 'maxIters',
    'modelContextUsage', 'modelInvocation', 'mutationExecutionRequested',
    'mutationSteeringPending', 'pdfLayoutDeliveryEligible', 'pendingRepeatCallReminder',
    'recoveredMutationVerificationPending', 'refreshArtifactContractFromSteering',
    'rememberInstallAttempt', 'requiresLocalArtifactDelivery', 'requiresPdfLayoutVerification',
    'requiresPersistedArtifact', 'requiresSourceHandoffProtection', 'restoredBudget',
    'restoredModelInvocation', 'runtimePromptFingerprint', 'subagentApprovalContext',
    'verifiedRecoveredMutationObserved',
  ]),
  prepareIteration: Object.freeze([
    'checkpointCalls', 'injectRepresentativeReadsBeforeModel', 'pauseDeferrals',
    'representativeReadsInjected',
  ]),
  runModelRequest: Object.freeze([
    'activeToolSpecs', 'baseToolNames', 'completionDeferredForSteering',
    'localReadEvidenceRetries', 'modelBudgetExceededAfterResponse', 'modelContextUsage',
    'modelInvocation', 'recovery', 'representativeReadsInjected', 'restoredModelInvocation',
    'runtimePromptFingerprint',
  ]),
  processModelResult: Object.freeze([
    'artifactDeliveryRetries', 'checkpointCalls', 'compactionCheckpoint',
    'deliverableSelectionRetries', 'directoryResumeRetries', 'executionEvidenceRetries',
    'finalAnswerClaimAuditRetries', 'finalCheckpointPersisted', 'finalText',
    'forcedArtifactAttemptPending', 'localHtmlDeliveryRetries', 'maxIters', 'modelContextUsage',
    'modelInvocation', 'mutationVerificationRetries', 'openTodosReminded', 'outputContinuation',
    'pdfLayoutVerificationRetries', 'restoredModelInvocation', 'sourceHandoffRetries',
  ]),
  executeToolCalls: Object.freeze([
    'activeToolSpecs', 'availableVerificationToolNames', 'convo', 'deliverableSelectionRetries',
    'failureRecovery', 'modelBudgetExceededAfterResponse', 'pendingFailureRecoveryPrompt',
    'pendingRepeatCallReminder', 'pendingRepeatCallReminders',
  ]),
  createOutcomeRecorder: Object.freeze([
    'activeToolSpecs', 'artifactDeliveryRetries', 'artifactFormatRejections',
    'availableVerificationToolNames', 'convo', 'executionEvidenceObserved',
    'externalAppLaunchOverflow', 'externalAppLaunches', 'finalAnswerToolEvidence',
    'hasSuccessfulRepresentativeRead', 'job', 'localHtmlDeliveryValidationPending',
    'mutationExecutionObserved', 'mutationSteeringPending', 'mutationVerificationRetries',
    'pdfLayoutReceipts', 'pdfLayoutTargets', 'pdfLayoutVerificationObserved',
    'pdfLayoutVerificationRetries', 'priorOutcomeMutationObserved',
    'recoveredMutationVerificationPending', 'requiresPdfLayoutVerification',
    'requiresPersistedArtifact', 'successfulExpectedPathWriteObserved',
    'unattributedDeletionObserved', 'verifiedRecoveredMutationObserved',
  ]),
  completeToolBatch: Object.freeze([
    'checkpointCalls', 'consecutiveRefusedRounds', 'maxIters', 'modelContextUsage',
    'pendingRepeatCallReminder', 'pendingRepeatCallReminders',
  ]),
  completeIteration: Object.freeze([
    'artifactDeliveryRetries', 'artifactRecoveryDiagnosticRounds',
    'artifactRecoveryIterationLimit', 'checkpointCalls', 'consecutiveRefusedRounds',
    'finalCheckpointPersisted', 'finalText', 'forcedArtifactAttemptPending',
    'localHtmlDeliveryRetries', 'maxIters', 'recovery',
  ]),
  finalizeRuntime: Object.freeze([
    'checkpointCalls', 'finalCheckpointPersisted', 'finalLocalHtmlDeliveryFailure', 'finalText',
    'localHtmlDeliveryRetries', 'maxIters', 'recovery',
  ]),
})

const PHASE_WRITABLE_SETS = Object.freeze(Object.fromEntries(
  LOOP_PHASE_NAMES.map((phase) => [phase, new Set(PHASE_WRITABLE_KEYS[phase])]),
))

/**
 * @param {'phase-dependency-port' | 'phase-writable-surface'} stage
 * @param {string} phase
 * @param {{ missingFields?: string[], invalidFields?: string[], unexpectedFields?: string[] }} [details]
 * @returns {LoopPhaseSurfaceError}
 */
function phaseSurfaceError(stage, phase, { missingFields = [], invalidFields = [], unexpectedFields = [] } = {}) {
  const parts = [
    missingFields.length ? `missing ${missingFields.join(', ')}` : '',
    invalidFields.length ? `invalid ${invalidFields.join(', ')}` : '',
    unexpectedFields.length ? `unexpected ${unexpectedFields.join(', ')}` : '',
  ].filter(Boolean).join('; ')
  const error = /** @type {LoopPhaseSurfaceError} */ (new Error(
    `Loop runtime contract violation in ${stage} (${phase}): ${parts}`,
  ))
  error.name = 'LoopRuntimeContractError'
  error.code = LOOP_PHASE_SURFACE_ERROR_CODE
  error.stage = stage
  error.phase = phase
  error.missingFields = missingFields
  error.invalidFields = invalidFields
  error.unexpectedFields = unexpectedFields
  return error
}

/**
 * @param {string} phaseName
 * @param {'phase-dependency-port' | 'phase-writable-surface'} stage
 */
function assertKnownPhase(phaseName, stage) {
  if (!Object.hasOwn(PHASE_DEPENDENCY_PORTS, phaseName)) {
    throw phaseSurfaceError(stage, String(phaseName), { invalidFields: ['phaseName'] })
  }
}

/**
 * Build a frozen, fail-closed dependency port exposing only the keys declared
 * for `phaseName`. Any read of an undeclared key or any mutation throws.
 *
 * @template {LoopPhaseName} P
 * @param {P} phaseName
 * @param {Readonly<Record<string, unknown>>} dependencies
 * @returns {import('../../../types/loop-phase-surface.js').PhaseDependencyPort<P>}
 */
export function scopePhaseDependencies(phaseName, dependencies) {
  assertKnownPhase(phaseName, 'phase-dependency-port')
  if (!dependencies || typeof dependencies !== 'object') {
    throw phaseSurfaceError('phase-dependency-port', phaseName, { invalidFields: ['dependencies'] })
  }
  const allowed = PHASE_DEPENDENCY_PORTS[phaseName]
  /** @type {Record<string, unknown>} */
  const scoped = Object.create(null)
  /** @type {string[]} */
  const missing = []
  for (const key of allowed) {
    if (!Object.hasOwn(dependencies, key) || dependencies[key] === undefined || dependencies[key] === null) {
      missing.push(key)
    } else {
      scoped[key] = dependencies[key]
    }
  }
  if (missing.length > 0) {
    throw phaseSurfaceError('phase-dependency-port', phaseName, { missingFields: missing })
  }
  Object.freeze(scoped)
  return /** @type {import('../../../types/loop-phase-surface.js').PhaseDependencyPort<P>} */ (
    new Proxy(scoped, {
      get(target, prop) {
        if (typeof prop === 'symbol') return Reflect.get(target, prop)
        if (prop === 'then' || prop === 'toJSON') return undefined
        if (Object.hasOwn(target, prop)) return target[prop]
        throw phaseSurfaceError('phase-dependency-port', phaseName, { unexpectedFields: [String(prop)] })
      },
      set(_target, prop) {
        throw phaseSurfaceError('phase-dependency-port', phaseName, { invalidFields: [String(prop)] })
      },
      defineProperty(_target, prop) {
        throw phaseSurfaceError('phase-dependency-port', phaseName, { invalidFields: [String(prop)] })
      },
      deleteProperty(_target, prop) {
        throw phaseSurfaceError('phase-dependency-port', phaseName, { invalidFields: [String(prop)] })
      },
    })
  )
}

/**
 * Wrap mutable runtime state in a phase-scoped surface:
 * - reading `.d` returns `scopePhaseDependencies(phaseName, state.d)` (never the full bag);
 * - writing, defining, or deleting `.d` or any key outside `PHASE_WRITABLE_KEYS[phaseName]` throws.
 *
 * @template {LoopPhaseName} P
 * @template {PhaseStateWithDependencies} S
 * @param {P} phaseName
 * @param {S} state
 * @returns {S}
 */
export function createPhaseStateSurface(phaseName, state) {
  assertKnownPhase(phaseName, 'phase-writable-surface')
  if (!state || typeof state !== 'object') {
    throw phaseSurfaceError('phase-writable-surface', phaseName, { invalidFields: ['state'] })
  }
  const scopedPort = scopePhaseDependencies(phaseName, state.d)
  const writable = PHASE_WRITABLE_SETS[phaseName]
  return new Proxy(state, {
    get(target, prop, receiver) {
      if (prop === 'd') return scopedPort
      return Reflect.get(target, prop, receiver)
    },
    set(target, prop, value, receiver) {
      if (prop === 'd') {
        throw phaseSurfaceError('phase-writable-surface', phaseName, { invalidFields: ['d'] })
      }
      if (typeof prop === 'string' && !writable.has(prop)) {
        throw phaseSurfaceError('phase-writable-surface', phaseName, { unexpectedFields: [prop] })
      }
      return Reflect.set(target, prop, value, receiver)
    },
    defineProperty(target, prop, descriptor) {
      if (prop === 'd') {
        throw phaseSurfaceError('phase-writable-surface', phaseName, { invalidFields: ['d'] })
      }
      if (typeof prop === 'string' && !writable.has(prop)) {
        throw phaseSurfaceError('phase-writable-surface', phaseName, { unexpectedFields: [prop] })
      }
      return Reflect.defineProperty(target, prop, descriptor)
    },
    deleteProperty(target, prop) {
      if (prop === 'd') {
        throw phaseSurfaceError('phase-writable-surface', phaseName, { invalidFields: ['d'] })
      }
      if (typeof prop === 'string' && !writable.has(prop)) {
        throw phaseSurfaceError('phase-writable-surface', phaseName, { unexpectedFields: [prop] })
      }
      return Reflect.deleteProperty(target, prop)
    },
  })
}
