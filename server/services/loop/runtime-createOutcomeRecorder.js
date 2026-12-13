import { assertRuntimeStage } from './runtimeContract.js'
import { withProviderExecutionArguments } from '../../adapters/providerReplayState.js'
import { recordMutationVerificationRecoveryOutcome } from './mutationVerificationRecovery.js'
import { recordPdfLayoutMutation, recordVerificationObservations } from './runtime-initializeTerminalCompletion.js'
import { observedPatchPaths, recordMutationEvidence } from './runtime-recordMutationEvidence.js'
import { recordExternalAppEvidence } from './runtime-recordMutationEvidence.js'
import { artifactPreviewIdentity } from '../artifactPreviewIdentity.js'
import { trackPolicyBlockedArtifactRejection } from './artifactIntent.js'
import { resolveArtifactToolForSkillId } from '../../../shared/artifactIntent.js'
import { toolStopBoundary } from './runtimeToolStop.js'
import { activateSearchedTools } from './toolDiscovery.js'
import { targetIsWithinDirectory } from './heuristics/mutationClassification.js'
import { extractPatchDeletionTargets } from './heuristics/deletionTargets.js'
import { buildToolResultMessageBundle, isSubstantiveToolCall, normalizeToolResult } from '../../utils/toolCallHarness.js'
import { recordToolProgress } from '../../utils/toolProgress.js'
import { isFileArtifactTool } from '../artifactIntent.js'
import { MAX_DYNAMIC_SKILLS_PER_TURN, prepareRuntimeSkillActivation } from '../runtimeSkillActivation.js'
import { AVAILABLE_TOOL_CAPABILITIES_MARKER, COMMAND_EXECUTION_TOOL_NAMES, PROJECT_SCOPE_TARGET, SCHEDULED_WAIT_INTENT, VERIFICATION_TOOLS, clearArtifactValidatedMutationTargets, clearVerifiedDeletionTargets, clearVerifiedMutationTargets, hasCommandExecutionTool, installAttemptSignature, isExplorationOnlyCall, isLocalMutationCall, isProductiveExecutionOutcome, isSuccessfulToolResult, isVerificationCall, looksLikeDeletionCommand, normalizeMutationTarget, persistLocalToolArtifactsAsync, progressChangesFor, shouldRequirePdfLayoutVerification, staticDeletionTargets, targetsMatch, toolNameFromSpec, isCommandExecutionTool, DYNAMIC_MUTATION_TOOL_NAMES, PATCH_WRITE_TOOL_NAMES, extractMutationTargets } from '../toolLoopHeuristics.js'
import { appendFinalAnswerToolEvidence } from './finalAnswerEvidenceReview.js'
import { normalizeArtifactIdList } from './runtimeState.js'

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
    activation = prepareRuntimeSkillActivation({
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

const WRITE_FILE_STANDALONE_DELIVERABLE_EXTS = new Set([
  '.html', '.htm', '.docx', '.pptx', '.xlsx', '.pdf',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.csv', '.md', '.txt', '.xml', '.zip',
])

function writeFileEligibleForLocalArtifactPublication(s, executedCall, outcome) {
  if (executedCall?.name !== 'write_file' || s.requiresPersistedArtifact) return true
  const rawPath = String(outcome.result?.path || executedCall?.args?.path || '').trim()
  const baseName = rawPath ? rawPath.replaceAll('\\', '/').split('/').at(-1) || '' : ''
  if (baseName.startsWith('_') && !isRequiredRequestedTarget(s, rawPath)) return false
  const ext = rawPath ? rawPath.slice(rawPath.lastIndexOf('.')).toLowerCase() : ''
  return WRITE_FILE_STANDALONE_DELIVERABLE_EXTS.has(ext)
}

async function publishLocalArtifacts(s, outcome, executedCall, succeeded) {

  const declaredOutput = isCommandExecutionTool(executedCall?.name)
    && Array.isArray(outcome.result?.verifiedOutputs)
    && outcome.result.verifiedOutputs.some((output) => (
      output?.type === 'file' && Boolean(String(output?.declaredPath || '').trim())
    ))
  if (!succeeded || outcome.artifactId || (!s.localArtifactPublicationAllowed
    && !(s.requiresPersistedArtifact && declaredOutput))) return
  if (!writeFileEligibleForLocalArtifactPublication(s, executedCall, outcome)) return
  const localArtifacts = await persistLocalToolArtifactsAsync({
    call: executedCall,
    result: outcome.result,
    job: s.job,
    step: s.step,
    toolCallId: outcome.call?.id,
  })
  const failures = Array.isArray(localArtifacts.publicationFailures)
    ? localArtifacts.publicationFailures
    : []
  const receipts = Array.isArray(localArtifacts.verificationReceipts)
    ? localArtifacts.verificationReceipts
    : []
  outcome.artifactValidationReceipts = receipts
  if (localArtifacts.length > 0) {
    outcome.artifactId = localArtifacts[0].id
    outcome.artifactIds = localArtifacts.map((artifact) => artifact.id)
    outcome.artifacts = localArtifacts.map(({ id, filename, type, url }) => ({
      id, filename, type, url,
      ...artifactPreviewIdentity({ filename, type }),
    }))
    outcome.result = {
      ...outcome.result,
      artifactId: localArtifacts[0].id,
      filename: localArtifacts[0].filename,
      url: localArtifacts[0].url,
      artifacts: outcome.artifacts,
      ...(receipts.length > 0
        ? { artifactValidation: { ok: true, receipts } }
        : {}),
    }
  }
  if (failures.length > 0) {
    const validationOnly = failures.every((failure) => failure.code === 'artifact_validation_failed')
    outcome.result = {
      ...outcome.result,
      artifactPublication: {
        ok: false,
        code: validationOnly ? 'artifact_validation_failed' : 'artifact_publication_failed',
        status: localArtifacts.length > 0 ? 'partial' : 'failed',
        retryable: failures.some((failure) => failure.retryable === true),
        message: validationOnly
          ? 'The local output was created, but its binary structure is invalid.'
          : localArtifacts.length > 0
            ? 'Some local outputs could not be added to the managed artifact store.'
            : 'The local output was created, but no downloadable artifact could be published.',
        guidance: validationOnly
          ? 'Regenerate the exact invalid output with a new producing tool call before delivery.'
          : 'Do not rerun the source tool automatically; verify its real side effects first.',
        failures,
      },
    }
  }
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
      DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER,
      `The trusted execution tool ${executedCall.name} failed; this is recoverable runtime feedback, not a final answer.`,
      'Inspect the structured tool result, correct the arguments or switch to an equivalent available mutation tool, and continue the original task now.',
      alternatives.length > 0 ? `Equivalent mutation tools available: ${alternatives.join(', ')}.` : '',
      'Do not paste source code, ask the user to save or run anything, expose the internal error as the final reply, or claim completion before the exact target is read back and verified.',
    ].filter(Boolean).join(' '),
  })
}

function isRequiredRequestedTarget(s, target) {
  const required = [
    ...(s.requestedMutationContract?.snapshot?.()?.required || []),
    ...(s.exactWorkspaceTargetPaths || []),
  ]
  return required.some((candidate) => targetsMatch(target, candidate, s.executionScope))
}

function applyStaticDeletionTargets(s, deletions) {
  const matchesOrInside = (pending, target) => (
    targetsMatch(pending, target, s.executionScope)
    || targetIsWithinDirectory(pending, target, s.executionScope)
  )
  for (const target of deletions) {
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
  if (!s.unattributedDeletionObserved || !s.pendingMutationTargets.size) return false
  const candidates = new Set([...s.pendingMutationTargets].filter((target) => (
    target !== PROJECT_SCOPE_TARGET && !isRequiredRequestedTarget(s, target)
  )))
  if (!candidates.size) return false
  const before = new Set(candidates)
  const cleared = clearVerifiedDeletionTargets(candidates, executedCall, result, s.executionScope)
  if (!cleared) return false
  for (const target of before) {
    if (!candidates.has(target)) s.pendingMutationTargets.delete(target)
  }
  return true
}

function recordMutationExecution(s, outcome, executedCall, succeeded, execution) {

  const mutationSucceeded = recordMutationEvidence(s, outcome, executedCall, succeeded, execution)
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
    const repair = s.taskWork.mutation(currentTargets)
    if (repair.changed) {
      s.iteration.deferredPostBatchMessages.push({
        role: 'system', content: s.taskWork.repairPrompt(),
      })
    }
    const commandText = executedCall?.args?.command || executedCall?.args?.cmd
    const commandIsDeletion = looksLikeDeletionCommand(commandText)
    const patchDeletions = patch ? new Set(patch.removed.map(normalizeMutationTarget))
      : extractPatchDeletionTargets(executedCall, outcome.result)
    const deletions = commandIsDeletion
      ? staticDeletionTargets(executedCall, outcome.result)
      : null
    if (patchDeletions.size > 0) applyStaticDeletionTargets(s, patchDeletions)
    if (deletions?.size) {
      applyStaticDeletionTargets(s, deletions)
    } else if (currentTargets.size > 0 || patchDeletions.size === 0) {
      if (commandIsDeletion) s.unattributedDeletionObserved = true
      s.mutationContentBinding.observe([...currentTargets].filter((target) => target !== PROJECT_SCOPE_TARGET), outcome.result, s.executionScope)
      for (const target of currentTargets) {
        s.pendingMutationTargets.add(target)
        if (s.isLocalHtmlTarget(target)) s.localHtmlDeliveryTargets.add(target)
        if (target === PROJECT_SCOPE_TARGET) continue
        for (const deleted of [...s.pendingDeletionTargets]) {
          if (targetsMatch(deleted, target, s.executionScope)) s.pendingDeletionTargets.delete(deleted)
        }
      }
      for (const target of s.exactWorkspaceTargetPaths) {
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
        workspaceGitBaseline: s.workspaceGitBaseline || null,
        workspaceFsBaseline: s.workspaceFsBaseline || null,
      },
    )
    const clearedDeletion = clearVerifiedDeletionTargets(
      s.pendingDeletionTargets, executedCall, outcome.result,
      s.executionScope,
    ) || clearAbsentDeletedMutationTargets(s, executedCall, outcome.result)
    if (clearedMutation || clearedDeletion) {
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
  for (const artifactId of ids) {
    const receipt = receipts.find((candidate) => candidate?.artifactId === artifactId)
    s.recordArtifactIds([artifactId], {
      toolName: outcome.call?.name,
      verified: artifactVerified || validatedIds.has(artifactId),
      artifactType: metadataById.get(String(artifactId))?.type,
      validation: receipt || null,
    })
  }
  s.recomputeDeliveredArtifactTools()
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
  s.finalAnswerToolEvidence = appendFinalAnswerToolEvidence(
    s.finalAnswerToolEvidence, executedCall, outcome.result,
  )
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
    : s.loopGuard.afterCall?.(executedCall, outcome.result) || { ok: true }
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
  s.taskWork.observe(executedCall, outcome.result)
  recordArtifactOutcome(s, outcome, succeeded)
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
