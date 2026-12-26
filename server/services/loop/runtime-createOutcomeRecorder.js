import { assertRuntimeStage } from './runtimeContract.js'
import { withProviderExecutionArguments } from '../../utils/providerReplayState.js'
import { recordMutationVerificationRecoveryOutcome } from './mutationVerificationRecovery.js'
import { recordPdfLayoutMutation, recordVerificationObservations } from './runtime-initializeTerminalCompletion.js'
import { observedPatchPaths, recordMutationEvidence } from './runtime-recordMutationEvidence.js'
import { recordExternalAppEvidence } from './runtime-recordMutationEvidence.js'
import { publishLocalArtifacts, reconcileRemovedPreviewArtifacts } from './localArtifactPublication.js'
import { trackPolicyBlockedArtifactRejection } from './artifactIntent.js'
import { resolveArtifactToolForSkillId } from '../../../shared/artifactIntent.js'
import { toolStopBoundary } from './runtimeToolStop.js'
import { activateSearchedTools } from './toolDiscovery.js'
import { targetIsWithinDirectory } from './heuristics/mutationClassification.js'
import { cleanupHints, extractPatchDeletionTargets } from './heuristics/deletionTargets.js'
import { canVerifyCleanup, forgetVerifiedCleanup, isRequiredRequestedTarget, matchesCleanupHint } from './existingHtmlDelivery.js'
import { buildToolResultMessageBundle, isSubstantiveToolCall, normalizeToolResult } from '../../utils/toolCallHarness.js'
import { recordToolProgress } from '../../utils/toolProgress.js'
import { isFileArtifactTool } from '../artifactIntent.js'
import { MAX_DYNAMIC_SKILLS_PER_TURN } from '../runtimeSkillActivationContract.js'
import { AVAILABLE_TOOL_CAPABILITIES_MARKER, PROJECT_SCOPE_TARGET, SCHEDULED_WAIT_INTENT, VERIFICATION_TOOLS, DYNAMIC_MUTATION_TOOL_NAMES, PATCH_WRITE_TOOL_NAMES } from './heuristics/constants.js'
import { COMMAND_EXECUTION_TOOL_NAMES, hasCommandExecutionTool, toolNameFromSpec, isCommandExecutionTool } from './heuristics/htmlArtifactInput.js'
import { clearArtifactValidatedMutationTargets, clearVerifiedDeletionTargets, clearVerifiedMutationTargets } from './heuristics/mutationVerification.js'
import { installAttemptSignature, isExplorationOnlyCall, isProductiveExecutionOutcome, progressChangesFor } from './heuristics/executionRecovery.js'
import { isLocalMutationCall, isVerificationCall, normalizeMutationTarget, targetsMatch } from './heuristics/mutationClassification.js'
import { isSuccessfulToolResult, shouldRequirePdfLayoutVerification } from './heuristics/capabilityChecks.js'
import { looksLikeDeletionCommand, staticDeletionTargets, extractMutationTargets } from './heuristics/deletionTargets.js'
import { appendFinalAnswerToolEvidence } from './finalAnswerEvidenceReview.js'
import { currentTurnMessageStart, normalizeArtifactIdList, trackInspectedHtmlSource } from './runtimeState.js'

function activateRequestedSkill(s, outcome, executedCall) {
  if (executedCall?.name !== 'load_skill' || outcome.result?.ok !== true) return
  const skillId = String(executedCall.args?.skill_id || '').trim()
  if (s.loadedSkillIds.has(skillId)) {
    outcome.result = { ok: true, skillId, activated: false, alreadyLoaded: true }
    return
  }
  if (s.dynamicallyLoadedSkillIds.size >= MAX_DYNAMIC_SKILLS_PER_TURN) {
    outcome.result = {
      ok: false,
      code: 'dynamic_skill_limit_reached',
      error: `At most ${MAX_DYNAMIC_SKILLS_PER_TURN} skills may be loaded dynamically in one turn.`,
      retryable: false,
    }
    return
  }
  let activation
  try {
    activation = s.toolDispatch.prepareRuntimeSkillActivation({
      userId: s.job?.userId || null,
      skillId,
    })
  } catch {
    activation = {
      ok: false,
      code: 'skill_activation_failed',
      error: 'The host could not safely resolve the requested skill.',
    }
  }
  if (activation?.ok !== true) {
    outcome.result = {
      ok: false,
      code: String(activation?.code || 'skill_activation_failed'),
      error: String(activation?.error || 'The requested skill could not be loaded.'),
      retryable: false,
    }
    return
  }
  s.loadedSkillIds.add(activation.skillId)
  s.dynamicallyLoadedSkillIds.add(activation.skillId)
  s.job = { ...s.job, skillIds: [...s.loadedSkillIds] }

  const activeNames = new Set(s.activeToolSpecs.map(toolNameFromSpec).filter(Boolean))
  const skillActivatedTools = []
  const mountFromFallback = (targetName) => {
    if (!targetName || activeNames.has(targetName)) return
    const spec = (Array.isArray(s.eligibleFallbackToolSpecs) ? s.eligibleFallbackToolSpecs : [])
      .find((item) => toolNameFromSpec(item) === targetName)
    if (!spec) return
    s.activeToolSpecs.push(spec)
    activeNames.add(targetName)
    s.dynamicallyMountedToolNames.add(targetName)
    skillActivatedTools.push(targetName)
  }
  if (String(activation.promptBlock || '').includes('read_skill_resource')) {
    mountFromFallback('read_skill_resource')
  }
  const skillArtifactTool = resolveArtifactToolForSkillId(activation.skillId)
  if (skillArtifactTool && s.artifactDeliveryStep) {
    s.authorizedArtifactTools.add(skillArtifactTool)
    s.stepArtifactTools.add(skillArtifactTool)
    mountFromFallback(skillArtifactTool)
    if (skillArtifactTool === 'create_html_app') mountFromFallback('inspect_visual_artifact')
  }
  outcome.result = {
    ok: true,
    skillId: activation.skillId,
    name: activation.name,
    activated: true,
    ...(skillActivatedTools.length > 0 ? { activatedToolNames: skillActivatedTools } : {}),
  }
  s.iteration.deferredPostBatchMessages.push({
    role: 'system',
    content: activation.promptBlock,
  })
}

function recordExecutionProgress(s, outcome, executedCall, succeeded) {
  const i = s.iteration
  s.partialResultFallback.record(executedCall, outcome.result)
  const progressChanges = progressChangesFor(executedCall, outcome.result, s.executionScope)
  const semanticControlCall = executedCall?.name === 'set_deliverables'
  const installSignature = installAttemptSignature(executedCall)
  if (installSignature) s.rememberInstallAttempt(installSignature)
  const productiveExecution = !semanticControlCall && s.executionConvergenceEnabled
    && isProductiveExecutionOutcome(executedCall, outcome.result, outcome.artifactId, s.executionScope)
  if (productiveExecution) {
    i.convergenceBatch.productiveSuccess = true
    s.loopGuard.markProgress?.(executedCall)
  } else if (s.executionConvergenceEnabled
    && succeeded
    && isExplorationOnlyCall(executedCall, s.job?.userId || null)) {
    i.convergenceBatch.exploratorySuccess = true
  }
  recordToolProgress(s.progressState, {
    call: outcome.call,
    succeeded,
    ...progressChanges,
  })
  i.observeFailureRecovery(executedCall, outcome.result)
  if (!succeeded) outcome.artifactId = null
  return { semanticControlCall, productiveExecution }
}

function recordDynamicFailureRecovery(s, outcome, executedCall, succeeded) {
  const { DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER } = s.d
  if (succeeded || s.iteration.toolStop
    || !DYNAMIC_MUTATION_TOOL_NAMES.has(String(executedCall?.name || ''))
    || outcome.result?.denied === true
    || outcome.result?.requiresUserVerification === true
    || ['tool_budget_exceeded', 'approval_denied'].includes(String(outcome.result?.code || ''))) return
  const signature = [
    executedCall.name,
    String(outcome.result?.code || outcome.result?.error || 'failed').slice(0, 240),
  ].join(':')
  if (s.dynamicExecutionRecoverySignatures.has(signature)) return
  s.dynamicExecutionRecoverySignatures.add(signature)
  const alternatives = [...DYNAMIC_MUTATION_TOOL_NAMES]
    .filter((name) => name !== executedCall.name
      && s.activeToolSpecs.some((spec) => toolNameFromSpec(spec) === name))
  s.iteration.deferredPostBatchMessages.push({
    role: 'system',
    content: [
      DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER.wire,
      `The trusted execution tool ${executedCall.name} failed; this is recoverable runtime feedback, not a final answer.`,
      'Inspect the structured tool result, correct the arguments or switch to an equivalent available mutation tool, and continue the original task now.',
      alternatives.length > 0 ? `Equivalent mutation tools available: ${alternatives.join(', ')}.` : '',
      'Do not paste source code, ask the user to save or run anything, expose the internal error as the final reply, or claim completion before the exact target is read back and verified.',
    ].filter(Boolean).join(' '),
  })
}

function applyStaticDeletionTargets(s, deletions) {
  const matchesOrInside = (pending, target) => (
    targetsMatch(pending, target, s.executionScope)
    || targetIsWithinDirectory(pending, target, s.executionScope)
  )
  for (const target of deletions) {
    s.requestedMutationContract.invalidateDeleted(target)
    let matchedAuxiliary = false
    for (const auxiliary of [...s.auxiliaryMutationTargets]) {
      if (matchesOrInside(auxiliary, target)) {
        s.auxiliaryMutationTargets.delete(auxiliary)
        matchedAuxiliary = true
      }
    }
    let clearedPendingMutation = false
    for (const pending of [...s.pendingMutationTargets]) {
      if (pending !== PROJECT_SCOPE_TARGET && matchesOrInside(pending, target)) {
        s.pendingMutationTargets.delete(pending)
        clearedPendingMutation = true
      }
    }
    for (const htmlTarget of [...s.localHtmlDeliveryTargets]) {
      if (matchesOrInside(htmlTarget, target)) {
        s.localHtmlDeliveryTargets.delete(htmlTarget)
        s.localHtmlReadSources.delete(htmlTarget)
      }
    }
    if (!matchedAuxiliary || clearedPendingMutation) s.pendingDeletionTargets.add(target)
  }
}

function clearAbsentDeletedMutationTargets(s, executedCall, result) {
  if (!s.pendingCleanupTargets.size || executedCall.name !== 'list_directory') return false
  const candidates = new Set([...s.pendingCleanupTargets].filter((target) => (
    s.pendingMutationTargets.has(target) && canVerifyCleanup(s, target)
  )))
  if (!candidates.size) return false
  const before = new Set(candidates)
  const cleared = clearVerifiedDeletionTargets(candidates, executedCall, result, s.executionScope)
  if (!cleared) return false
  for (const target of before) {
    if (candidates.has(target)) continue
    forgetVerifiedCleanup(s, target)
  }
  return true
}

function recordExpectedPatchWrite(s, outcome, executedCall, succeeded) {
  if (succeeded && s.patchOnlyWorkspaceIntent
    && PATCH_WRITE_TOOL_NAMES.has(String(executedCall?.name || ''))) {
    const targets = extractMutationTargets(executedCall, outcome.result)
    if (s.exactWorkspaceTargetPaths.some((expected) => (
      [...targets].some((target) => targetsMatch(target, expected, s.executionScope))
    ))) {
      s.successfulExpectedPathWriteObserved = true
      s.requiresPersistedArtifact = false
      s.expectedArtifactTools.clear()
      s.artifactDeliveryRetries = 0
      s.clearArtifactRecovery()
    }
  }
}

function recordMutationExecution(s, outcome, executedCall, succeeded, execution) {

  const mutationSucceeded = recordMutationEvidence(s, outcome, executedCall, succeeded, execution)
  recordExpectedPatchWrite(s, outcome, executedCall, succeeded)
  if (mutationSucceeded && isLocalMutationCall(executedCall, s.executionScope)) {
    const hadProjectScope = s.pendingMutationTargets.has(PROJECT_SCOPE_TARGET)
    if (s.requiresPdfLayoutVerification) s.pdfLayoutVerificationObserved = false
    const patch = PATCH_WRITE_TOOL_NAMES.has(executedCall?.name) ? observedPatchPaths(outcome.result) : null
    const currentTargets = patch ? new Set(patch.writes.map(output => normalizeMutationTarget(output.path)))
      : extractMutationTargets(executedCall, outcome.result)
    if (patch && !patch.complete) {
      currentTargets.add(PROJECT_SCOPE_TARGET)
      s.mutationContentBinding.markUnavailable(PROJECT_SCOPE_TARGET)
    }
    recordPdfLayoutMutation(s, currentTargets)
    // Look at the app the edit was meant to change. The observation lands on this
    // call's own result (screenshot included) and is awaited at the batch
    // boundary, so the model reads it together with the edit it belongs to.
    s.previewVerification?.observe?.({
      result: outcome.result,
      onMessage: (content) => s.iteration.deferredPostBatchMessages.push({ role: 'system', content }),
    })
    const commandText = executedCall?.args?.command || executedCall?.args?.cmd
    const commandIsDeletion = looksLikeDeletionCommand(commandText)
    const patchDeletions = patch ? new Set(patch.removed.map(normalizeMutationTarget))
      : extractPatchDeletionTargets(executedCall, outcome.result)
    const deletions = commandIsDeletion
      ? staticDeletionTargets(executedCall, outcome.result)
      : null
    // A move changes both paths in one epoch. Only surviving writes need readback.
    const affectedTargets = new Set([...currentTargets, ...patchDeletions, ...(deletions || [])])
    const receipt = outcome.result
    const changed = receipt.changed !== false && receipt.executed !== false && !receipt.dryRun && !receipt.dry_run
    if (changed && s.taskWork.mutation(affectedTargets).changed) {
      s.iteration.deferredPostBatchMessages.push({
        role: 'system', content: s.taskWork.repairPrompt(),
      })
    }
    if (patchDeletions.size > 0) applyStaticDeletionTargets(s, patchDeletions)
    if (deletions?.size) {
      applyStaticDeletionTargets(s, deletions)
    } else if (currentTargets.size > 0 || patchDeletions.size === 0) {
      if (commandIsDeletion && succeeded) {
        const hints = cleanupHints(executedCall, outcome.result)
        const candidates = [...new Set([...s.pendingMutationTargets, ...s.localHtmlDeliveryTargets])]
          .filter(target => hints.some(hint => matchesCleanupHint(target, hint, s.executionScope)))
        const start = currentTurnMessageStart(s.convo, { steeringCount: s.appliedSteeringIds?.size })
        trackInspectedHtmlSource(s, s.convo.slice(start), candidates)
        for (const pending of candidates) {
          // A verified managed page may arrive after its previews are removed.
          // Save the hint across compaction, check eligibility at verification.
          if (!isRequiredRequestedTarget(s, pending)) {
            s.pendingMutationTargets.add(pending)
            s.pendingCleanupTargets.add(pending)
          }
        }
      }
      // A later write requires a fresh readback even if an earlier cleanup
      // targeted the same directory.
      for (const pending of s.pendingCleanupTargets) {
        if ([...currentTargets].some(target => targetsMatch(pending, target, s.executionScope))) {
          s.pendingCleanupTargets.delete(pending)
        }
      }
      s.mutationContentBinding.observe([...currentTargets].filter((target) => target !== PROJECT_SCOPE_TARGET), outcome.result, s.executionScope)
      for (const target of currentTargets) {
        s.pendingMutationTargets.add(target)
        if (s.isLocalHtmlTarget(target)) s.localHtmlDeliveryTargets.add(target)
        if (target === PROJECT_SCOPE_TARGET) continue
        for (const deleted of [...s.pendingDeletionTargets]) {
          if (targetsMatch(deleted, target, s.executionScope)) s.pendingDeletionTargets.delete(deleted)
        }
      }
      for (const target of [...s.exactWorkspaceTargetPaths, ...s.pendingMutationTargets]) {
        if (s.isLocalHtmlTarget(target)) s.localHtmlDeliveryTargets.add(normalizeMutationTarget(target))
      }
    }
    const declaredOutputs = Array.isArray(executedCall?.args?.expected_outputs)
      ? executedCall.args.expected_outputs.map(normalizeMutationTarget).filter(Boolean)
      : []
    if (declaredOutputs.length > 0) {
      const helpers = [...s.pendingMutationTargets].filter((pending) => (
        s.auxiliaryScriptTarget(pending) && s.commandReferencesTarget(executedCall, pending)
      ))
      for (const pending of [...currentTargets, ...helpers]) {
        if (!s.auxiliaryScriptTarget(pending)) continue
        if (declaredOutputs.some((output) => targetsMatch(pending, output, s.executionScope))) continue
        s.pendingMutationTargets.delete(pending)
        s.auxiliaryMutationTargets.add(pending)
      }
    }
    const cleared = clearArtifactValidatedMutationTargets(
      s.pendingMutationTargets,
      outcome.artifactValidationReceipts,
      {
        userId: s.job?.userId, sessionId: s.job?.sessionId,
        turnId: s.job?.id, jobId: s.job?.id, stepId: s.step?.id,
      },
    )
    if (cleared) {
      s.loopGuard.markProgress?.()
      if (s.recoveredMutationVerificationPending && !s.hasPendingMutationVerification()) {
        s.verifiedRecoveredMutationObserved = true
        s.recoveredMutationVerificationPending = false
      }
    }
    s.localHtmlDeliveryValidationPending = s.localHtmlDeliveryTargets.size > 0
    if (!hadProjectScope) s.mutationVerificationRetries = 0
  } else if (succeeded && s.hasPendingMutationVerification() && isVerificationCall(executedCall, s.executionScope)) {
    const clearedMutation = clearVerifiedMutationTargets(
      s.pendingMutationTargets,
      executedCall,
      outcome.result,
      {
        projectDirectory: s.verificationProjectDirectory
          || s.outputDirectoryContext?.projectDirectory || '',
        projectDirectories: s.verificationProjectDirectories,
        contentBinding: s.mutationContentBinding,
        pendingDeletionTargets: s.pendingDeletionTargets,
        workspaceGitBaseline: s.workspaceGitBaseline || null,
        workspaceFsBaseline: s.workspaceFsBaseline || null,
        turnStartedAt: s.inheritedLocalMutationContinuation ? null : s.job?.turnStartedAt,
      },
    )
    const clearedDeletion = clearVerifiedDeletionTargets(
      s.pendingDeletionTargets, executedCall, outcome.result,
      s.executionScope,
    )
    const clearedCleanup = clearAbsentDeletedMutationTargets(s, executedCall, outcome.result)
    if (clearedCleanup || clearedDeletion) reconcileRemovedPreviewArtifacts(s, executedCall, outcome.result)
    if (clearedMutation || clearedDeletion || clearedCleanup) {
      s.loopGuard.markProgress?.()
      if (!s.pendingMutationTargets.has(PROJECT_SCOPE_TARGET)) s.mutationVerificationRetries = 0
      if (s.recoveredMutationVerificationPending && !s.hasPendingMutationVerification()) {
        s.verifiedRecoveredMutationObserved = true
        s.recoveredMutationVerificationPending = false
      }
    }
  }
}

function recordArtifactOutcome(s, outcome, succeeded) {
  const deliverySatisfied = !s.requiresLocalArtifactDelivery
    || outcome.result?.deliveryStatus !== 'managed_only'
  const artifactVerified = succeeded && deliverySatisfied && isFileArtifactTool(outcome.call?.name)
  const receipts = Array.isArray(outcome.artifactValidationReceipts)
    ? outcome.artifactValidationReceipts
    : []
  recordPdfLayoutMutation(s, receipts.filter((receipt) => receipt?.format === 'pdf')
    .map((receipt) => receipt.sourcePath).filter(Boolean))
  const validatedIds = new Set(receipts.filter((receipt) => receipt?.verified === true)
    .map((receipt) => String(receipt.artifactId || '').trim()).filter(Boolean))
  const metadataById = new Map((Array.isArray(outcome.artifacts) ? outcome.artifacts : [])
    .map((artifact) => [String(artifact?.id || '').trim(), artifact]).filter(([id]) => id))
  const ids = Array.isArray(outcome.artifactIds)
    ? outcome.artifactIds
    : outcome.artifactId ? [outcome.artifactId] : []
  const siblingCalls = artifactVerified
    ? s.iteration.toolCalls?.filter(call => call.name === outcome.call.name) : null
  const deliveryBatchId = siblingCalls?.length > 1
    ? 'batch:' + s.iter + ':' + siblingCalls[0].id
    : ids.length > 1 ? ids[0] : null
  for (const artifactId of ids) {
    const receipt = receipts.find((candidate) => candidate?.artifactId === artifactId)
    s.recordArtifactIds([artifactId], {
      toolName: outcome.call?.name,
      verified: artifactVerified || validatedIds.has(artifactId),
      deliveryBatchId,
      artifactType: metadataById.get(String(artifactId))?.type,
      validation: receipt || null,
    })
  }
  s.recomputeDeliveredArtifactTools()
  // Only select a unique authorized publication after all existing gates pass.
  if (artifactVerified && (outcome.result?.publishedFromEdit === true || outcome.result?.publishedFromExisting === true) && ids.length===1
    && s.expectedArtifactTools.size===1 && s.deliveryContractReadyForSelection()) {
    const approved=s.safeFallbackDeliverableIds()
    if (approved.length===1 && approved[0]===ids[0]) s.selectDeliverables({artifact_ids:ids})
  }
  const verifiedIds = normalizeArtifactIdList(ids)
  const contractTools = new Set()
  for (const id of verifiedIds) {
    for (const name of s.artifactContractToolsForProvenance(s.artifactProvenance.get(id))) {
      contractTools.add(name)
    }
  }
  if (verifiedIds.length > 0 && contractTools.size > 0
    && contractTools.has(s.forcedArtifactToolName)) s.clearArtifactRecovery()
}

function appendToolOutcomeMessages(s, outcome, executedCall, succeeded) {
  const i = s.iteration

  if (executedCall?.name === 'read_file' && succeeded) s.hasSuccessfulRepresentativeRead = true
  s.finalAnswerToolEvidence = appendFinalAnswerToolEvidence(
    s.finalAnswerToolEvidence, executedCall, outcome.result,
  )
  const visibleResult = withProviderExecutionArguments(s.convo, executedCall, outcome.result)
  const bundle = buildToolResultMessageBundle(outcome.call, visibleResult, {
    maxChars: i.toolResultMaxChars,
  })
  if (bundle.compactResult) outcome.result = bundle.compactResult
  if (bundle.ephemeralMessages.length > 0 && outcome.result?.image?.data) {
    const compactImage = { ...outcome.result.image }
    delete compactImage.data
    outcome.result = { ...outcome.result, image: { ...compactImage, captured: true } }
  }
  s.convo.push(...bundle.durableMessages)
  i.deferredEphemeralToolMessages.push(...bundle.ephemeralMessages)
  if (executedCall?.name !== 'request_directory' || !succeeded
    || outcome.result?.already_authorized !== true
    || outcome.result?.authorization?.resource_type !== 'directory') return
  const accessMode = String(outcome.result.authorization.access_mode || '').trim()
  const requiredNames = new Set([
    'list_directory', 'read_file',
    ...(accessMode === 'read_write'
      ? ['write_file', 'edit_file', ...COMMAND_EXECUTION_TOOL_NAMES]
      : []),
  ])
  const byName = new Map(s.activeToolSpecs.map((spec) => [toolNameFromSpec(spec), spec]))
  for (const spec of s.eligibleFallbackToolSpecs) {
    const name = toolNameFromSpec(spec)
    if (requiredNames.has(name) && !byName.has(name)) byName.set(name, spec)
  }
  const refreshed = [...byName.values()].filter(Boolean)
  if (refreshed.length <= s.activeToolSpecs.length) return
  s.activeToolSpecs = refreshed
  // Append the refreshed capability notice at the tail (deferredPostBatchMessages)
  // rather than rewriting the leading system message mid-turn so the established
  // KV-cache prefix stays intact.
  s.availableVerificationToolNames = s.activeToolSpecs.map(toolNameFromSpec)
    .filter((name) => VERIFICATION_TOOLS.has(name) || isCommandExecutionTool(name))
  s.requiresPdfLayoutVerification = s.mutationExecutionRequested
    && s.pdfLayoutDeliveryEligible
    && shouldRequirePdfLayoutVerification(s.executionIntentText)
    && hasCommandExecutionTool(s.activeToolSpecs)
  i.deferredPostBatchMessages.push({
    role: 'system',
    content: [
      `The persisted ${accessMode} directory grant has been verified by the runtime.`,
      `The callable tools for the next response are now: ${s.activeToolSpecs.map(toolNameFromSpec).filter(Boolean).join(', ')}.`,
      `Use the exact authorized directory ${JSON.stringify(outcome.result.authorization.path)} and continue the original task without requesting authorization again.`,
      `This refreshed list supersedes the earlier ${AVAILABLE_TOOL_CAPABILITIES_MARKER} list for local file and code-execution capabilities.`,
    ].join(' '),
  })
}

function recordNoProgressAndSignals(s, outcome, executedCall) {
  const i = s.iteration
  if (i.toolStop || i.goalPlanBlocked) return
  const convergenceBlocked = [
    'execution_convergence_probe_blocked',
    'execution_convergence_install_blocked',
  ].includes(String(outcome.result?.code || ''))
  const progress = convergenceBlocked ? { ok: true } : s.loopGuard.after(outcome.result, outcome.call)
  const toolProgress = convergenceBlocked
    ? { ok: true }
    : s.loopGuard.afterCall?.(executedCall, outcome.result, { executed: outcome.toolExecutionAttempted === true }) || { ok: true }
  if (!i.noProgressReason) {
    const decision = outcome.noProgressReason
      ? { reason: outcome.noProgressReason, result: outcome.result }
      : !toolProgress.ok ? toolProgress : !progress.ok ? progress : null
    i.noProgressReason = decision?.reason || null
    if (i.noProgressReason) {
      const result = decision?.result || {}
      i.noProgressCode = result.code || 'tool_no_progress'
      i.noProgressFailure = {
        code: i.noProgressCode,
        retryable: result.retryable === true,
        ...(result.hint ? { hint: String(result.hint) } : {}),
      }
    }
  }
  // An artifact refused twice by the format policy stops the round, whatever
  // else the batch managed — of which a turn like this one has many, all beside
  // the artifact it cannot finish.
  if (!i.noProgressReason) {
    const rejection = trackPolicyBlockedArtifactRejection(s, outcome.result, executedCall)
    if (rejection) {
      i.noProgressReason = 'artifact_format_policy_blocked'
      i.noProgressCode = rejection.code
      i.incompleteReason = 'artifact_format_policy_blocked'
      i.noProgressFailure = { code: rejection.code, retryable: false }
    }
  }
  if (!i.budgetExceeded && outcome.budgetExceeded) i.budgetExceeded = outcome.budgetExceeded
  if (!i.pausedByClarification && outcome.clarification) {
    i.pausedByClarification = outcome.clarification
  }
}

async function recordOutcome(s, outcome, { persist = true } = {}) {
  const i = s.iteration
  outcome.result = normalizeToolResult(outcome.result)
  const executedCall = outcome.executionArgs === outcome.call?.args
    ? outcome.call
    : { ...outcome.call, args: outcome.executionArgs }
  if (outcome.result?.goalPlanBlocked === true) i.goalPlanBlocked = outcome.result
  i.toolStop ||= toolStopBoundary(outcome.result, outcome.call?.id)
  activateSearchedTools(s, outcome, executedCall)
  activateRequestedSkill(s, outcome, executedCall)
  const succeeded = isSuccessfulToolResult(outcome.result)
  recordExternalAppEvidence(s, executedCall, outcome.result)
  await publishLocalArtifacts(s, outcome, executedCall, succeeded)
  const execution = recordExecutionProgress(s, outcome, executedCall, succeeded)
  recordDynamicFailureRecovery(s, outcome, executedCall, succeeded)
  const scheduledWait = executedCall?.name === 'sleep_until'
    && outcome.result?.paused === true
    && outcome.result?.clarification?.blocker_kind === 'scheduled_wake'
    && Number.isFinite(Number(outcome.result?.clarification?.wakeAt))
    && SCHEDULED_WAIT_INTENT.test(s.executionIntentText)
  if (!execution.semanticControlCall && succeeded
    && (isSubstantiveToolCall(executedCall) || scheduledWait)) {
    s.executionEvidenceObserved = true
  }
  recordMutationExecution(s, outcome, executedCall, succeeded, execution)
  recordVerificationObservations(s, outcome, executedCall, succeeded)
  s.taskWork.observe(executedCall, outcome.result, { iteration:s.iter, executed:outcome.toolExecutionAttempted === true })
  recordArtifactOutcome(s, outcome, succeeded)
  s.taskWork.acceptance?.observe(executedCall, outcome)
  recordMutationVerificationRecoveryOutcome(s, executedCall, outcome.result)
  appendToolOutcomeMessages(s, outcome, executedCall, succeeded)
  recordNoProgressAndSignals(s, outcome, executedCall)
  const shouldPersist = persist
    || outcome.result?.formatValidationPolicyBlocked === true
    || Boolean(i.noProgressCode)
  await i.markCall(outcome.call, {
    checkpointStatus: 'completed',
    checkpointResult: outcome.result,
    checkpointArtifactId: outcome.artifactId || null,
  }, { persist: shouldPersist })
  if (typeof s.onToolCompleted === 'function') await s.onToolCompleted(outcome)
  await s.emitToolProgress('tool_completed')
}

export async function createOutcomeRecorder(s) {
  assertRuntimeStage(s, 'create-outcome-recorder')
  s.iteration.recordOutcome = (outcome, options) => recordOutcome(s, outcome, options)
  return { kind: 'next' }
}
