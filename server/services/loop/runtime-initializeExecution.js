import { formatIncompleteTerminalText } from './incompleteTerminalPresentation.js'
import { snapshotDynamicToolSpecRegistrations } from '../../utils/toolSchemaCatalog.js'
import { missingRequestedCheck } from './requestedProjectCheck.js'
import { observeLoopEvent } from './context.js'
import { hasUnverifiedExternalAppLaunch } from './runtime-recordMutationEvidence.js'
import { serializeArtifactFormatRejections } from './artifactIntent.js'
import { installGoalPlanExecutionGate } from '../goalPlanExecutionPolicy.js'
import { COMPLETION_POLICY_VERSION } from './completionPolicy.js'
import { assertRuntimeStage } from './runtimeContract.js'
import { restoreModelInvocationCheckpoint } from './modelInvocationCheckpoint.js'
import { MUTATION_VERIFICATION_CHECKPOINT_VERSION, hasSuccessfulDeliverableSelectionCall, normalizeCompactionRecovery, synchronizeCheckpointToolCallMessages, sourceHandoffViolation } from './runtimeState.js'
import { restoreOutputContinuation, createSteeringController } from './steering.js'
import { restoreCompactionCheckpoint, snapshotCompactionCheckpoint } from './compactionCheckpoint.js'
import { createRepeatCallGuard } from '../../utils/repeatCallGuard.js'
import { normalizeToolResult } from '../../utils/toolCallHarness.js'
import { observeToolCalls, recordToolProgress, restoreToolProgress, serializeToolProgress, toolProgressPayload } from '../../utils/toolProgress.js'
import { FAILURE_RECOVERY_THRESHOLD, ARTIFACT_RECOVERY_PHASE_DIAGNOSE, ARTIFACT_RECOVERY_PHASE_FORCE } from './heuristics/constants.js'
import { buildJobToolIdempotencyKey, isSuccessfulToolResult } from './heuristics/capabilityChecks.js'
import { progressChangesFor, restoreFailureRecovery, serializeExecutionConvergence, serializeFailureRecovery } from './heuristics/executionRecovery.js'
import { resolveIterationWindow } from './guards.js'

function initializeExecutionState(s) {
  const { MAX_ITERS } = s.d
  s.recovery = normalizeCompactionRecovery(s.restoredState?.recovery)
  s.appliedSteeringIds = new Set(
    Array.isArray(s.restoredState?.appliedSteeringIds)
      ? s.restoredState.appliedSteeringIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [],
  )
  s.finalText = ''
  s.finalCheckpointPersisted = false
  s.runtimePromptFingerprint = s.restoredState?.runtimePromptFingerprint || null
  s.outputContinuation = restoreOutputContinuation(s.restoredState?.completionGuards?.outputContinuation)
  s.pendingEphemeralToolMessages = []
  s.restoredModelInvocation = restoreModelInvocationCheckpoint(
    s.restoredState?.modelInvocation,
    {
      stepId: s.step?.id,
      modelProviderId: s.job?.modelProviderId,
      modelName: s.job?.modelName,
      modelConfigRevision: s.job?.modelConfigRevision,
    },
  )
  s.modelInvocation = s.restoredModelInvocation
  s.compactionCheckpoint = restoreCompactionCheckpoint(s.restoredState?.compactionCheckpoint, {
    stepId: s.step?.id, modelProviderId: s.job?.modelProviderId,
    modelName: s.job?.modelName, modelConfigRevision: s.job?.modelConfigRevision,
  })
  s.iter = Math.max(0, Number(s.restoredState?.iterations) || 0)
  s.loopEventContext = (extra = {}) => Object.freeze({
    userId: String(s.job?.userId || '').trim() || null,
    sessionId: String(s.job?.sessionId || '').trim() || null,
    jobId: String(s.job?.id || '').trim() || null,
    stepId: String(s.step?.id || '').trim() || null,
    iteration: s.iter,
    phase: String(extra.phase || '').trim() || null,
    ...(typeof extra.executed === 'boolean' ? { executed: extra.executed } : {}),
  })
  s.iterationWindow = resolveIterationWindow({
    restoredStart: s.restoredState?.iterationWindowStart,
    currentIteration: s.iter,
    requestedSize: s.maxIters,
    defaultSize: MAX_ITERS,
  })
  s.iterationWindowStart = s.iterationWindow.start
  s.maxIters = s.iterationWindow.limit
  if (Array.isArray(s.restoredState?.toolCalls) && s.restoredState.toolCalls.some((call) => call.verificationRecoveryKey)) {
    s.maxIters = Math.max(s.maxIters, Math.min(s.iter + 2, s.mutationVerificationRecovery.iterationLimit))
  }
}

function installArtifactRecoveryRuntime(s) {
  const { ARTIFACT_RECOVERY_DIAGNOSIS_MARKER, ARTIFACT_RECOVERY_FORCE_MARKER } = s.d
  s.artifactRecoveryActive = () => Boolean(
    s.forcedArtifactToolName
      && [ARTIFACT_RECOVERY_PHASE_DIAGNOSE, ARTIFACT_RECOVERY_PHASE_FORCE]
        .includes(s.artifactRecoveryPhase),
  )
  s.forcedArtifactRequestPending = () => s.artifactRecoveryActive()
    && s.artifactRecoveryPhase === ARTIFACT_RECOVERY_PHASE_FORCE
    && s.forcedArtifactAttemptPending
  if (s.artifactRecoveryActive()) {
    s.artifactRecoveryIterationLimit = Math.min(
      Math.max(s.artifactRecoveryIterationLimit, s.iter + 1),
      s.iter + 2,
    )
    s.maxIters = Math.max(s.maxIters, s.artifactRecoveryIterationLimit)
  } else {
    s.artifactRecoveryIterationLimit = 0
  }
  s.extendArtifactRecoveryWindow = () => {
    if (!s.artifactRecoveryActive()) return
    s.artifactRecoveryIterationLimit = Math.max(s.artifactRecoveryIterationLimit, s.iter + 2)
    s.maxIters = Math.max(s.maxIters, s.artifactRecoveryIterationLimit)
  }
  s.clearArtifactRecovery = () => {
    s.forcedArtifactToolName = ''
    s.artifactRecoveryPhase = ''
    s.forcedArtifactAttemptPending = false
    s.artifactRecoveryDiagnosticRounds = 0
    s.artifactRecoveryIterationLimit = 0
  }
  s.scheduleArtifactRecoveryDiagnosis = (toolName, { resetRounds = true } = {}) => {
    const normalized = String(toolName || '').trim()
    if (!s.expectedArtifactTools.has(normalized)) return false
    s.forcedArtifactToolName = normalized
    s.artifactRecoveryPhase = ARTIFACT_RECOVERY_PHASE_DIAGNOSE
    s.forcedArtifactAttemptPending = false
    if (resetRounds) s.artifactRecoveryDiagnosticRounds = 0
    s.extendArtifactRecoveryWindow()
    return true
  }
  s.scheduleForcedArtifactAttempt = (toolName = s.forcedArtifactToolName) => {
    const normalized = String(toolName || '').trim()
    if (!s.expectedArtifactTools.has(normalized)) return false
    s.forcedArtifactToolName = normalized
    s.artifactRecoveryPhase = ARTIFACT_RECOVERY_PHASE_FORCE
    s.forcedArtifactAttemptPending = true
    s.artifactRecoveryDiagnosticRounds = 0
    s.extendArtifactRecoveryWindow()
    return true
  }
  s.appendArtifactRecoveryDiagnosisPrompt = (toolName = s.forcedArtifactToolName) => {
    s.convo.push({
      role: 'system',
      content: [
        ARTIFACT_RECOVERY_DIAGNOSIS_MARKER.wire,
        `The required generator (${toolName}) just failed or returned no verified deliverable.`,
        'Read the concrete tool result already present in this conversation and diagnose the cause before retrying.',
        'The full tool set is available in this phase. Use list_directory, read_file, or other discovery/input tools when they are needed to obtain real source data, paths, attachment references, or valid arguments.',
        'Do not claim completion, print source code for the user to save, or select a draft artifact. After gathering the missing evidence or input, retry the required generator.',
      ].join(' '),
    })
  }
  s.appendForcedArtifactPrompt = (toolName = s.forcedArtifactToolName) => {
    s.convo.push({
      role: 'system',
      content: [
        ARTIFACT_RECOVERY_FORCE_MARKER.wire,
        `Diagnosis/input collection is complete. Call ${toolName} now with corrected, complete arguments.`,
        'Only a successful tool result containing a verified deliverable artifact can complete this recovery attempt.',
      ].join(' '),
    })
  }
}

function restoreExecutionProgress(s) {
  s.modelBudgetExceededAfterResponse = null
  s.checkpointCalls = Array.isArray(s.restoredState?.toolCalls)
    ? s.restoredState.toolCalls.map((call) => ({
        ...call,
        idempotencyKey: call.idempotencyKey || buildJobToolIdempotencyKey({
          jobId: s.job?.id,
          stepId: s.step?.id,
          toolCallId: call.id,
        }),
      })).map(s.normalizeArtifactReplacementCall)
    : null
  if (s.checkpointCalls?.length) {
    s.convo = synchronizeCheckpointToolCallMessages(s.convo, s.checkpointCalls)
  }
  s.progressState = restoreToolProgress(s.restoredState?.progress)
  observeToolCalls(s.progressState, s.checkpointCalls)
  for (const call of s.checkpointCalls || []) {
    if (call?.checkpointStatus !== 'completed') continue
    const result = normalizeToolResult(call.checkpointResult)
    recordToolProgress(s.progressState, {
      call,
      succeeded: isSuccessfulToolResult(result),
      ...progressChangesFor(call, result, s.executionScope),
    })
  }
  s.failureRecovery = restoreFailureRecovery(s.restoredState?.failureRecovery)
  s.pendingFailureRecoveryPrompt = s.failureRecovery.count >= FAILURE_RECOVERY_THRESHOLD
    && !s.failureRecovery.reflected
  s.repeatCallGuard = createRepeatCallGuard({ thresholds: [2, 4, 6] })
  s.knownReadOrOwnedPaths = new Set(
    Array.isArray(s.restoredState?.completionGuards?.knownReadOrOwnedPaths)
      ? s.restoredState.completionGuards.knownReadOrOwnedPaths.filter((entry) => typeof entry === 'string' && entry)
      : [],
  )
  s.pendingRepeatCallReminders = []
  s.pendingRepeatCallReminder = null
  s.emitToolProgress = async (phase, iteration = s.iter + 1) => {
    if (typeof s.onProgress !== 'function') return
    await s.onProgress({
      ...toolProgressPayload(s.progressState, { iteration, phase }),
      ...s.taskWork.progressFields(),
    })
  }
  s.emitTurnStopping = async (result, phase = 'turn-stopping') => {
    const workCyclePlanning = s.taskWork?.planningStatus()
    if (workCyclePlanning) result = { ...result, workCyclePlanning }
    const report = result.acceptanceReport ?? s.taskWork?.acceptance?.report()
    if (report?.length) result = { ...result, acceptanceReport: report }
    await observeLoopEvent({
      loopEvents: s.activeLoopEvents,
      event: 'turn-stopping',
      value: result,
      context: s.loopEventContext({ phase }),
    })
    return result
  }
}

async function restoreTerminalExecution(s) {

  const restoredFinal = s.restoredState?.final
  if (restoredFinal?.harnessAdapter === true
    && typeof restoredFinal.text === 'string'
    && !restoredFinal.text.trim()) {
    s.restoredState.final = {
      ...restoredFinal,
      text: formatIncompleteTerminalText('empty_model_response', { locale: s.locale }),
      incomplete: true,
      reason: 'empty_model_response',
    }
  }
  s.restoredFinalIsInterrupted = s.restoredState?.final?.interrupted === true
  s.restoredFinalIsTerminal = Boolean(
    s.restoredState?.final?.incomplete
      || s.restoredState?.final?.paused
      || s.restoredState?.final?.budgetExceeded
      || s.restoredState?.final?.noProgress,
  )
  if (s.restoredFinalIsInterrupted || s.restoredFinalIsTerminal) s.suppressTerminalArtifacts()
  s.restoredLocalHtmlDeliveryFailure = null
  const reusable = s.restoredState?.final?.text != null
    && String(s.restoredState.final.text).trim()
    && !s.restoredFinalIsInterrupted
    && (!s.requiresSourceHandoffProtection || !sourceHandoffViolation(s.restoredState.final.text))
  if (reusable && !s.restoredFinalIsTerminal) {
    // A matching inventory does not prove the saved subset covers the current request.
    if (s.requiresPersistedArtifact && s.hasCurrentDeliverableSelection()
      && !s.selectDeliverables({ artifact_ids: s.deliveryArtifactIds }).ok) {
      s.invalidateDeliverableSelection()
      return null
    }
    s.restoredLocalHtmlDeliveryFailure = await s.validateLocalHtmlDeliveries()
  }
  if (!reusable || !(s.restoredFinalIsTerminal || (
    s.hasRequiredArtifacts()
    && s.hasRequiredExecutionEvidence()
    && !hasUnverifiedExternalAppLaunch(s)
    && !s.hasPendingMutationVerification()
    && !missingRequestedCheck(s)
    && !s.taskWork?.acceptance?.reviewPending()
    && (!s.requiresPdfLayoutVerification || s.pdfLayoutVerificationObserved)
    && !s.needsDeliverableSelection()
    && (!s.requiresFinalAnswerEvidenceReview() || s.hasCurrentFinalAnswerEvidenceReview())
  )) || s.restoredLocalHtmlDeliveryFailure) return null
  const restoredClarification = s.protectClarification(s.restoredState.final.clarification)
  const rawReason = String(s.restoredState.final.reason || '').trim()
  const hasStructuredReason = /^[a-z][a-z0-9_]{1,95}$/iu.test(rawReason)
  const restoredTerminalText = s.restoredState.final.paused === true && restoredClarification
    ? restoredClarification.question || restoredClarification.message
    : formatIncompleteTerminalText(s.restoredState.final.reason, {
        locale: s.locale,
        fallbackText: s.restoredState.final.text,
        missingRequirements: s.restoredState.final.missingRequirements,
        hasVerificationTools: s.availableVerificationToolNames?.length > 0,
        maxIterations: s.maxIters,
        preserveFallbackText: s.restoredState.final.budgetExceeded === true
          || s.restoredState.final.code === 'AGENT_BUDGET_EXHAUSTED'
          || (rawReason === 'task_verification_repair_pending' && Boolean(s.restoredState.final.partialText))
          || s.restoredState.final.noProgress === true
          || !hasStructuredReason,
      })
  return {
    kind: 'return',
    value: s.emitTurnStopping({
      ...s.restoredState.final,
      text: s.restoredFinalIsTerminal
        ? s.protectTerminalText(restoredTerminalText, { incomplete: true })
        : String(s.restoredState.final.text),
      ...(restoredClarification ? { clarification: restoredClarification } : {}),
      artifactIds: s.artifactIds,
      ...s.deliverySelectionFields(),
      iterations: Math.max(1, Number(s.restoredState.final.iterations) || s.iter || 1),
      resumed: true,
      recovery: s.recovery,
    }, 'restored-turn-stopping'),
  }
}

function restoreDeliverableFinalAnswerWindow(s) {
  const guards = s.restoredState?.completionGuards
  const iteration = guards?.deliverableFinalAnswerIteration
  if (s.restoredState?.final || !Number.isSafeInteger(iteration) || iteration < 1
    || iteration < s.iter || iteration > s.iter + 1
    || !Array.isArray(guards.deliveryArtifactSelectionArtifactIds)
    || !s.hasCurrentDeliverableSelection() || !s.deliveryContractReadyForSelection()) return
  // The saved window is not authority to deliver a file; recheck selection
  // against this turn's receipts and current contract. The request fence stays untouched.
  if (s.selectDeliverables({ artifact_ids: s.deliveryArtifactIds })?.ok !== true) return
  s.deliverableFinalAnswerIteration = iteration
  s.maxIters = Math.max(s.maxIters, iteration + 1)
}

function checkpointDeliverableFinalAnswerIteration(s, final) {
  if (final || !s.hasCurrentDeliverableSelection()) return null
  if (s.deliverableFinalAnswerIteration === s.iter || s.deliverableFinalAnswerIteration === s.iter + 1) {
    return s.deliverableFinalAnswerIteration
  }
  // The model's successful selection outcome can be saved before the batch
  // finalizer advances the window. Persist its structured receipt with the slot.
  return s.iter + 1 >= s.maxIters && hasSuccessfulDeliverableSelectionCall(s.checkpointCalls)
    ? s.iter + 1 : null
}

function buildExecutionCheckpointState(s, { final = null, checkpointWriteSequence = null } = {}) {
  assertRuntimeStage(s, 'checkpoint-state')
  const deliverableFinalAnswerIteration = checkpointDeliverableFinalAnswerIteration(s, final)
  const budget = s.budget.snapshot?.() || null
  const priorUsage = s.restoredState?.budget?.priorUsage
  // A revoked registration may already have been removed from the active catalog.
  // Do not serialize its leftover name as a static mount.
  const mountedSpecs = s.activeToolSpecs.filter(spec => s.dynamicallyMountedToolNames.has(spec?.function?.name))
  const work = s.taskWork.snapshot()
  const acceptance = s.taskWork.acceptance?.snapshot(work.taskVerificationRepair)
  return {
    ...(Number.isSafeInteger(checkpointWriteSequence) && checkpointWriteSequence > 0
      ? { checkpointWriteSequence }
      : {}),
    messages: s.convo,
    toolCalls: s.checkpointCalls || [],
    artifactIds: s.artifactIds,
    ...s.deliverySelectionFields(),
    appliedSteeringIds: [...s.appliedSteeringIds],
    iterations: s.iter,
    iterationWindowStart: s.iterationWindowStart,
    budget: budget && priorUsage ? { ...budget, priorUsage } : budget,
    recovery: s.recovery,
    progress: serializeToolProgress(s.progressState),
    failureRecovery: serializeFailureRecovery(s.failureRecovery),
    loopGuard: s.loopGuard.snapshot(),
    capabilityDecision: s.capabilityDecisionSnapshot(),
    ...(s.goalPlanBinding ? { goalPlanBinding: { ...s.goalPlanBinding } } : {}),
    ...(s.runtimePromptFingerprint ? { runtimePromptFingerprint: { ...s.runtimePromptFingerprint } } : {}),
    ...(s.modelInvocation ? { modelInvocation: s.modelInvocation } : {}),
    ...(s.compactionCheckpoint?.fingerprint ? { compactionCheckpoint: snapshotCompactionCheckpoint(s.compactionCheckpoint) } : {}),
    ...(s.directoryAuthorizationResolutions.length > 0
      ? { directoryAuthorizationResolution: s.directoryAuthorizationResolutions }
      : {}),
    completionGuards: {
      ...(s.restoredState?.completionGuards?.resumeDraft && s.iter === s.restoredState.iterations ? { resumeDraft: true } : {}),
      ...(acceptance ? { acceptance } : {}),
      completionPolicyVersion: COMPLETION_POLICY_VERSION,
      ...(s.restoredState?.completionGuards?.existingHtmlDecision
        ? { existingHtmlDecision: s.restoredState.completionGuards.existingHtmlDecision } : {}),
      partialResultEntries: s.partialResultFallback.snapshot(),
      outputContinuation: { ...s.outputContinuation },
      representativeReadsInjected: s.representativeReadsInjected,
      activeArtifactTools: [...s.authorizedArtifactTools],
      requiredArtifactTools: [...s.expectedArtifactTools],
      artifactContractText: s.activeArtifactContractText,
      artifactOutputPrompt: s.activeArtifactOutputPrompt,
      artifactDeliveryRetries: s.artifactDeliveryRetries,
      artifactFormatRejections: serializeArtifactFormatRejections(s.artifactFormatRejections),
      successfulExpectedPathWriteObserved: s.successfulExpectedPathWriteObserved,
      forcedArtifactToolName: s.forcedArtifactToolName || null,
      forcedArtifactAttemptPending: s.forcedArtifactAttemptPending,
      artifactRecoveryPhase: s.artifactRecoveryPhase || null,
      artifactRecoveryDiagnosticRounds: s.artifactRecoveryDiagnosticRounds,
      artifactRecoveryIterationLimit: s.artifactRecoveryIterationLimit,
      artifactProvenance: [...s.artifactProvenance.entries()].map(([artifactId, provenance]) => ({
        artifactId,
        toolName: provenance.toolName,
        verified: provenance.verified === true,
        ...(provenance.deliveryBatchId ? { deliveryBatchId: provenance.deliveryBatchId } : {}),
        ...(provenance.artifactType ? { artifactType: provenance.artifactType } : {}),
        ...(provenance.validation ? { validation: provenance.validation } : {}),
      })),
      deliveredArtifactTools: [...s.deliveredArtifactTools],
      deliverableSelectionRetries: s.deliverableSelectionRetries,
      ...(deliverableFinalAnswerIteration !== null ? { deliverableFinalAnswerIteration } : {}),
      disabledToolNames: [...s.disabledToolNames].sort(),
      deliveryArtifactSelectionArtifactIds: [...s.deliveryArtifactSelectionArtifactIds],
      executionEvidenceObserved: s.executionEvidenceObserved,
      mutationExecutionObserved: s.mutationExecutionObserved,
      ...(s.knownReadOrOwnedPaths?.size > 0
        ? { knownReadOrOwnedPaths: [...s.knownReadOrOwnedPaths].slice(-500) }
        : {}),
      requestedMutationContract: s.requestedMutationContract.snapshot(),
      priorOutcomeMutationObserved: s.priorOutcomeMutationObserved,
      dynamicallyMountedToolNames: mountedSpecs.map(spec => spec.function.name),
      mountedToolRegistrationIds: snapshotDynamicToolSpecRegistrations(mountedSpecs),
      dynamicallyLoadedSkillIds: [...s.dynamicallyLoadedSkillIds],
      verifiedRecoveredMutationObserved: s.verifiedRecoveredMutationObserved,
      mutationSteeringPending: s.mutationSteeringPending,
      executionEvidenceRetries: s.executionEvidenceRetries,
      executionReasoningRetries: s.executionReasoningRetries,
      sourceHandoffRetries: s.sourceHandoffRetries,
      directoryResumeRetries: s.directoryResumeRetries,
      pendingMutationVerification: s.hasPendingMutationVerification(),
      mutationVerificationVersion: MUTATION_VERIFICATION_CHECKPOINT_VERSION,
      pendingMutationTargets: [...s.pendingMutationTargets],
      pendingCleanupTargets: [...s.pendingCleanupTargets].filter(target => s.pendingMutationTargets.has(target)),
      pendingDeletionTargets: [...s.pendingDeletionTargets],
      auxiliaryMutationTargets: [...s.auxiliaryMutationTargets],
      mutatingProbeScripts: [...s.mutatingProbeScripts],
      mutationContentDigests: s.mutationContentBinding.serialize(),
      mutationContentMismatches: s.mutationContentBinding.mismatches(),
      mutationVerificationRetries: s.mutationVerificationRetries,
      mutationVerificationRecovery: structuredClone(s.mutationVerificationRecovery),
      ...(s.captureWorkspaceBaseline ? { workspaceBaselinePending: true } : {}),
      ...(s.workspaceGitBaseline ? { workspaceGitBaseline: s.workspaceGitBaseline } : {}),
      ...(s.workspaceFsBaseline ? { workspaceFsBaseline: s.workspaceFsBaseline } : {}),
      ...work,
      ...(s.openTodosReminded ? { openTodosReminded: true } : {}),
      localHtmlDeliveryTargets: [...s.localHtmlDeliveryTargets],
      localHtmlDeliveryRetries: s.localHtmlDeliveryRetries,
      pdfLayoutVerificationObserved: s.pdfLayoutVerificationObserved,
      pdfLayoutTargets: [...s.pdfLayoutTargets],
      pdfLayoutReceipts: [...s.pdfLayoutReceipts.values()],
      pdfLayoutVerificationRetries: s.pdfLayoutVerificationRetries,
      executionConvergence: serializeExecutionConvergence(s.executionConvergence),
      finalAnswerToolEvidence: s.finalAnswerToolEvidence,
      finalAnswerClaimAuditRetries: Math.max(0, Math.floor(Number(s.finalAnswerClaimAuditRetries) || 0)),
      reasoningRunawayRetries: Math.max(0, Math.floor(Number(s.reasoningRunawayRetries) || 0)),
      ...(s.executionShortStepContinuation ? { executionShortStepContinuation: s.executionShortStepContinuation } : {}),
      ...(s.externalAppLaunches?.length ? { externalAppLaunches: s.externalAppLaunches } : {}),
      ...(s.externalAppLaunchOverflow ? { externalAppLaunchOverflow: true } : {}),
      ...(s.finalAnswerEvidenceReview
        ? { finalAnswerEvidenceReview: { ...s.finalAnswerEvidenceReview } }
        : {}),
    },
    final: final && acceptance?.criteria.length
      ? { ...final, acceptanceReport: s.taskWork.acceptance.report(acceptance.criteria) } : final,
  }
}

function installCheckpointRuntime(s) {
  const { createCheckpointBarrier } = s.d
  s.injectRepresentativeReadsBeforeModel = s.requiresRepresentativeRead
    && !s.hasSuccessfulRepresentativeRead
    && !s.representativeReadsInjected
    && !s.checkpointCalls?.length
  s.buildCheckpointState = (options) => buildExecutionCheckpointState(s, options)
  s.checkpointBarrier = createCheckpointBarrier({
    saveCheckpoint: s.saveCheckpoint,
    stateFactory: s.buildCheckpointState,
    initialWriteSequence: Number.isSafeInteger(s.restoredState?.checkpointWriteSequence)
      && s.restoredState.checkpointWriteSequence > 0
      ? s.restoredState.checkpointWriteSequence
      : 0,
  })
  s.persistTurn = async ({ final = null, boundary = 'state-change' } = {}) => (
    s.checkpointBarrier.flush({ meta: { boundary, final } })
  )
  s.steeringController = createSteeringController({
    claim: s.claimSteering,
    acknowledge: s.acknowledgeSteering,
    release: s.releaseSteering,
    persist: s.persistTurn,
    appendAssistant: (text, message) => s.convo.push(message || { role: 'assistant', content: text }),
    beforeFinalCompletion: s.beforeFinalCompletion,
    onCompletionDeferred: () => {
      s.finalText = ''
      s.finalCheckpointPersisted = false
      s.completionDeferredForSteering = true
      if (s.iter + 1 >= s.maxIters) s.maxIters = s.iter + 2
    },
  })
}

export async function initializeExecution(s) {
  initializeExecutionState(s)
  installGoalPlanExecutionGate(s)
  installArtifactRecoveryRuntime(s)
  restoreExecutionProgress(s)
  const restored = await restoreTerminalExecution(s)
  if (restored) return restored
  restoreDeliverableFinalAnswerWindow(s)
  installCheckpointRuntime(s)
  return { kind: 'next' }
}
