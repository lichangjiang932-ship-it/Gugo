import path from 'node:path'
import { buildFinalAnswerEvidenceReviewPrompt, buildFinalAnswerEvidenceSnapshot, collectFinalAnswerToolEvidence, FINAL_ANSWER_EVIDENCE_REVIEW_MARKER, finalAnswerEvidenceDigest, restoreFinalAnswerToolEvidence } from './finalAnswerEvidenceReview.js'
import { normalizeExternalAppLaunches } from './runtime-recordMutationEvidence.js'
import { createMutationContentBinding } from './runtime-recordMutationEvidence.js'
import { ARTIFACT_DELIVERY_INCOMPLETE_REASON } from '../turnTerminalProjection.js'
import { restoreCompletionPolicyState } from './completionPolicy.js'
import { restoreMutationVerificationRecovery } from './mutationVerificationRecovery.js'
import { createRequestedMutationContract } from './requestedMutationContract.js'
import { isRequiredRequestedTarget } from './mutationCleanup.js'
import { checkpointToolReceipts } from '../turnEventStore.js'
import { cleanupTargetsFromReceipts } from './runtimeState.js'
import { restoreExecutionShortStepContinuation } from './executionShortStep.js'
import { initializePdfLayoutCompletion } from './runtime-initializeTerminalCompletion.js'
import { getTodoStatuses } from '../todoTracker.js'
import {
  captureWorkspaceGitBaseline,
  restoreWorkspaceGitBaseline,
} from './workspaceFsBaseline.js'
import {
  captureWorkspaceFsBaseline,
  restoreWorkspaceFsBaseline,
} from './workspaceFsBaseline.js'
import { isFileArtifactTool } from '../artifactIntent.js'
import { getProjectDirectory } from '../localFileAccessService.js'
import { validateLocalHtmlDelivery } from '../localHtmlDeliveryValidation.js'
import { ADJACENT_ARTIFACT_REVISION_MARKER, ARTIFACT_SOURCE_DELIVERY_POLICY_MARKER, AVAILABLE_TOOL_CAPABILITIES_MARKER, DIRECT_EXECUTION_REQUIRED_MARKER, FILE_WRITE_TOOL_NAMES, GENERATED_ARTIFACT_TYPE, MANAGED_ATTACHMENT_EXECUTION_MARKER, PDF_LAYOUT_EXECUTION_CONTRACT_MARKER, PROJECT_SCOPE_TARGET, buildPdfLayoutExecutionContract, executeServerTool, hasSuccessfulLocalPreflightRead, normalizeMutationTarget, restoreExecutionConvergence, shellTargetWithCwd, targetsMatch, ARTIFACT_RECOVERY_PHASE_DIAGNOSE, ARTIFACT_RECOVERY_PHASE_FORCE, MAX_ARTIFACT_RECOVERY_DIAGNOSTIC_ROUNDS, isCommandExecutionTool, toolNameFromSpec } from '../toolLoopHeuristics.js'
import { priorOutcomeStatusCopy } from './incompleteTerminalPresentation.js'
import { FALSE_SUCCESS_STATUS, INCOMPLETE_STATUS, isTaskContinuation, MUTATION_VERIFICATION_CHECKPOINT_VERSION, recoverCleanupTargets, shouldRepairLegacyWorkspaceMutationCheckpoint, trackInspectedHtmlSource } from './runtimeState.js'
import { createTaskWork } from './taskWork.js'
import { createAcceptanceGate } from './acceptanceGate.js'

/** Restored completion-policy counters, memoized on the loop state when present. */
function completionPolicyCounters(s) {
  return s.completionPolicyState?.counters
    || restoreCompletionPolicyState(s.restoredState?.completionGuards).counters
}

import { missingArtifactBlocker } from './artifactBlockers.js'
export { missingArtifactBlocker } from './artifactBlockers.js'

function initializeArtifactCompletionState(s) {

  s.artifactDeliveryRetries = completionPolicyCounters(s).artifactDeliveryRetries || 0
  s.forcedArtifactToolName = s.expectedArtifactTools.has(
    String(s.restoredState?.completionGuards?.forcedArtifactToolName || '').trim(),
  ) ? String(s.restoredState.completionGuards.forcedArtifactToolName).trim() : ''
  s.restoredArtifactRecoveryPhase = String(
    s.restoredState?.completionGuards?.artifactRecoveryPhase || '',
  ).trim()
  s.artifactRecoveryPhase = s.forcedArtifactToolName
    ? ([ARTIFACT_RECOVERY_PHASE_DIAGNOSE, ARTIFACT_RECOVERY_PHASE_FORCE]
        .includes(s.restoredArtifactRecoveryPhase)
        ? s.restoredArtifactRecoveryPhase
        : s.restoredState?.completionGuards?.forcedArtifactAttemptPending === false
          ? ARTIFACT_RECOVERY_PHASE_DIAGNOSE
          : ARTIFACT_RECOVERY_PHASE_FORCE)
    : ''
  s.forcedArtifactAttemptPending = s.forcedArtifactToolName
    && s.artifactRecoveryPhase === ARTIFACT_RECOVERY_PHASE_FORCE
    ? (Object.hasOwn(s.restoredState?.completionGuards || {}, 'forcedArtifactAttemptPending')
        ? s.restoredState.completionGuards.forcedArtifactAttemptPending === true
        : true)
    : false
  s.artifactRecoveryDiagnosticRounds = s.artifactRecoveryPhase === ARTIFACT_RECOVERY_PHASE_DIAGNOSE
    ? Math.min(
        MAX_ARTIFACT_RECOVERY_DIAGNOSTIC_ROUNDS,
        Math.max(0, Math.floor(Number(
          s.restoredState?.completionGuards?.artifactRecoveryDiagnosticRounds,
        ) || 0)),
      )
    : 0
  s.artifactRecoveryIterationLimit = Math.max(
    0,
    Math.floor(Number(s.restoredState?.completionGuards?.artifactRecoveryIterationLimit) || 0),
  )
  s.deliveredArtifactTools = new Set()
  s.artifactContractToolsForProvenance = (provenance) => {
    const covered = new Set()
    if (!provenance || provenance.verified !== true) return covered
    const sourceTool = String(provenance.toolName || '').trim()
    if (s.expectedArtifactTools.has(sourceTool)) covered.add(sourceTool)
    const validation = provenance.validation
    const artifactType = String(provenance.artifactType || '').trim().toLowerCase()
    const declaredOutput = isCommandExecutionTool(sourceTool)
      && validation?.verified === true
      && validation?.verifier === 'bounded_structure_parser'
      && /^[a-f0-9]{64}$/i.test(String(validation?.sha256 || ''))
      && Boolean(String(validation?.declaredPath || '').trim())
    if (!declaredOutput || !artifactType) return covered
    for (const expectedTool of s.expectedArtifactTools) {
      if (GENERATED_ARTIFACT_TYPE[expectedTool] === artifactType) covered.add(expectedTool)
    }
    return covered
  }
  s.recomputeDeliveredArtifactTools = () => {
    s.deliveredArtifactTools.clear()
    for (const [artifactId, provenance] of s.artifactProvenance) {
      if (!s.artifactIds.includes(artifactId) || provenance?.verified !== true) continue
      for (const toolName of s.artifactContractToolsForProvenance(provenance)) {
        s.deliveredArtifactTools.add(toolName)
      }
    }
  }
  s.recomputeDeliveredArtifactTools()
  s.inheritedArtifactEvidence = ['verify', 'finalize'].includes(String(s.step?.kind || ''))
    && Array.isArray(s.job?.steps)
    && s.job.steps.some((step) => step?.id !== s.step?.id
      && step?.status === 'completed'
      && Array.isArray(step?.output?.artifactIds)
      && step.output.artifactIds.length > 0)
  s.executionEvidenceObserved = Boolean(s.restoredState?.completionGuards?.executionEvidenceObserved)
    || s.deliveredArtifactTools.size > 0
    || s.inheritedArtifactEvidence
    || (!s.mutationExecutionRequested && hasSuccessfulLocalPreflightRead(s.job?.prompt))
  s.mutationExecutionObserved = Boolean(s.restoredState?.completionGuards?.mutationExecutionObserved)
    || s.deliveredArtifactTools.size > 0
    || s.inheritedArtifactEvidence
  s.priorOutcomeMutationObserved = Boolean(
    s.restoredState?.completionGuards?.priorOutcomeMutationObserved,
  )
}

function initializeMutationVerification(s) {
  s.guardPriorOutcomeStatusText = (value) => {
    const text = String(value || '')
    if (!s.isPriorOutcomeStatusInquiry
      || (s.priorOutcomeMutationObserved && !s.hasPendingMutationVerification())
      || INCOMPLETE_STATUS.test(text)
      || !FALSE_SUCCESS_STATUS.test(text)) return text
    const blocker = String(
      s.priorTurnOutcome?.error?.message || s.priorTurnOutcome?.error?.code || '',
    ).trim()
    const verifiedFiles = Array.isArray(s.priorTurnOutcome?.verifiedLocalFiles)
      ? s.priorTurnOutcome.verifiedLocalFiles
          .map((file) => String(file?.path || '').trim()).filter(Boolean)
      : []
    return priorOutcomeStatusCopy(s.locale, { blocker, verifiedFiles })
  }
  const restoredPolicies = completionPolicyCounters(s)
  for (const name of [
    'executionEvidenceRetries', 'executionReasoningRetries',
    'sourceHandoffRetries', 'directoryResumeRetries',
  ]) s[name] = restoredPolicies[name] || 0
  s.hasVerifiedDirectoryResolution = s.directoryAuthorizationResolutions.some(
    (resolution) => resolution?.type === 'directory_authorization' && resolution?.approved === true,
  )
  const rawTargets = Array.isArray(s.restoredState?.completionGuards?.pendingMutationTargets)
    ? s.restoredState.completionGuards.pendingMutationTargets
    : s.restoredState?.completionGuards?.pendingMutationVerification ? [PROJECT_SCOPE_TARGET] : []
  const repairedLegacyDebt = rawTargets.length === 1
    && normalizeMutationTarget(rawTargets[0]) === PROJECT_SCOPE_TARGET
    && !(s.restoredState?.completionGuards?.pendingDeletionTargets || []).length
    && shouldRepairLegacyWorkspaceMutationCheckpoint(s.restoredState?.messages, s.restoredState, s.executionScope)
  s.restoredMutationTargets = repairedLegacyDebt ? [] : rawTargets
  s.recoveredHistoricalTargets = s.recoveredPriorLocalTargets
  const guards = s.restoredState?.completionGuards
  const restorePending = guards?.mutationVerificationVersion === MUTATION_VERIFICATION_CHECKPOINT_VERSION
    && Array.isArray(guards.pendingMutationTargets) && Array.isArray(guards.pendingDeletionTargets)
  const inheritTargets = !s.inheritedFreshLocalMutationRevision && !restorePending
  s.pendingMutationTargets = new Set([
    ...s.restoredMutationTargets,
    ...(inheritTargets ? s.recoveredHistoricalTargets.mutationTargets : []),
  ].map(normalizeMutationTarget).filter(Boolean))
  s.hostVerifiedLocalPaths = new Set()
  const cleanupTargets = s.restoredState?.completionGuards?.pendingCleanupTargets
  s.pendingCleanupTargets = new Set(Array.isArray(cleanupTargets)
    ? cleanupTargets.filter(target => target !== PROJECT_SCOPE_TARGET && s.pendingMutationTargets.has(target))
    : [])
  s.pendingDeletionTargets = new Set([
    ...(Array.isArray(s.restoredState?.completionGuards?.pendingDeletionTargets)
      ? s.restoredState.completionGuards.pendingDeletionTargets
      : []),
    ...(inheritTargets ? s.recoveredHistoricalTargets.deletionTargets : []),
  ].map(normalizeMutationTarget).filter(Boolean))
  s.auxiliaryMutationTargets = new Set(
    (Array.isArray(s.restoredState?.completionGuards?.auxiliaryMutationTargets)
      ? s.restoredState.completionGuards.auxiliaryMutationTargets
      : []).map(normalizeMutationTarget).filter(Boolean),
  )
  // The bytes each write reported; a read-back clears its debt only on a match.
  s.mutationContentBinding = createMutationContentBinding(
    guards?.mutationContentDigests ?? (inheritTargets ? s.recoveredHistoricalTargets.digests : undefined),
    guards?.mutationContentMismatches,
  )
  // Probe-named scripts this turn wrote with file-writing code: running one is not exempt from debt.
  s.mutatingProbeScripts = new Set(
    (Array.isArray(s.restoredState?.completionGuards?.mutatingProbeScripts)
      ? s.restoredState.completionGuards.mutatingProbeScripts
      : []).map(normalizeMutationTarget).filter(Boolean),
  )
  s.recoveredMutationVerificationPending = false
  s.verifiedRecoveredMutationObserved = Boolean(
    s.restoredState?.completionGuards?.verifiedRecoveredMutationObserved,
  )
  s.mutationSteeringPending = Boolean(s.restoredState?.completionGuards?.mutationSteeringPending)
  s.mutationVerificationRetries = restoredPolicies.mutationVerificationRetries || 0
  s.mutationVerificationRecovery = restoreMutationVerificationRecovery(
    s.restoredState?.completionGuards?.mutationVerificationRecovery,
  )
  s.workspaceGitBaseline = restoreWorkspaceGitBaseline(guards?.workspaceGitBaseline)
  s.workspaceFsBaseline = restoreWorkspaceFsBaseline(guards?.workspaceFsBaseline)
  // Only an explicit pending marker proves a resumed turn has not reached its
  // first local write. Legacy checkpoints may already contain completed writes.
  const canCapture = !s.restoredState || guards?.workspaceBaselinePending === true
  const executionRequested = s.mutationExecutionRequested || s.requiresExecutionEvidence
  const chatWithTools = s.job?.origin === 'chat'
    && (s.eligibleFallbackToolSpecs.length > 0 || (s.toolSpecs ?? s.activeToolSpecs).length > 0)
  if (canCapture && !s.workspaceGitBaseline && !s.workspaceFsBaseline
    && s.executeTool === executeServerTool && s.enforceExecutionIntent
    && !s.explicitToolFree && !s.explicitReadOnlyConstraint && s.approvalMode !== 'plan'
    && (executionRequested || chatWithTools)) {
    s.captureWorkspaceBaseline = () => {
      // Claim the synchronous scan before probing. A failed probe must not
      // trigger another snapshot after a concurrent call or retry has written.
      if (!s.captureWorkspaceBaseline) return
      s.captureWorkspaceBaseline = null
      const root = s.verificationProjectDirectory || s.executionScope?.projectDirectory
        || s.outputDirectoryContext?.projectDirectory
      s.workspaceGitBaseline = captureWorkspaceGitBaseline(root)
      if (!s.workspaceGitBaseline) s.workspaceFsBaseline = captureWorkspaceFsBaseline(root)
    }
    // Generating a managed artifact counts as a mutation even without local execution.
    const managedArtifactOnly = s.requiresPersistedArtifact && !s.directExecutionRequested
    if (executionRequested && !managedArtifactOnly) s.captureWorkspaceBaseline()
  }
  initializePdfLayoutCompletion(s)
  s.pdfLayoutVerificationRetries = restoredPolicies.pdfLayoutVerificationRetries || 0
}

function installLocalHtmlVerification(s) {
  const { LOCAL_HTML_DELIVERY_GUARD_MARKER } = s.d
  s.isLocalHtmlTarget = (value) => {
    const target = normalizeMutationTarget(value)
    if (target === PROJECT_SCOPE_TARGET || !/\.html?$/i.test(target)) return false
    if (process.platform !== 'win32' && /^[a-z]:\//i.test(target)) return false
    return true
  }
  s.localHtmlDeliveryTargets = new Set([
    ...(Array.isArray(s.restoredState?.completionGuards?.localHtmlDeliveryTargets)
      ? s.restoredState.completionGuards.localHtmlDeliveryTargets
      : []),
    ...(s.mutationExecutionObserved ? s.exactWorkspaceTargetPaths : []),
    ...(s.mutationExecutionObserved || isTaskContinuation(s.artifactAuthorizationText) ? s.pendingMutationTargets : []),
  ].map(normalizeMutationTarget).filter(s.isLocalHtmlTarget))
  s.localHtmlReadSources = new Map()
  s.localHtmlDeliveryValidationPending = s.localHtmlDeliveryTargets.size > 0
  s.localHtmlDeliveryRetries = completionPolicyCounters(s).localHtmlDeliveryRetries || 0
  s.absoluteLocalHtmlPath = (target) => {
    const normalized = normalizeMutationTarget(target)
    if (!normalized || normalized === PROJECT_SCOPE_TARGET) return ''
    if (path.isAbsolute(normalized) || /^[a-z]:\//i.test(normalized)) return path.normalize(normalized)
    return path.resolve(getProjectDirectory({ userId: s.job?.userId || null }), normalized)
  }
  s.readSourceForHtmlTarget = (target) => {
    for (const [candidate, source] of s.localHtmlReadSources) {
      if (targetsMatch(candidate, target, s.executionScope)) return source
    }
    return undefined
  }
  s.validateLocalHtmlDeliveries = async () => {
    if (!s.requiresLocalArtifactDelivery || s.localHtmlDeliveryTargets.size === 0) {
      s.localHtmlDeliveryValidationPending = false
      return null
    }
    if (!s.localHtmlDeliveryValidationPending) return null
    for (const target of s.localHtmlDeliveryTargets) {
      try {
        await validateLocalHtmlDelivery({
          filePath: s.absoluteLocalHtmlPath(target),
          source: s.readSourceForHtmlTarget(target),
        })
      } catch (error) { return { target, error } }
    }
    s.localHtmlDeliveryValidationPending = false
    return null
  }
  s.appendLocalHtmlDeliveryRepairPrompt = ({ target, error }, content = '') => {
    if (content) s.convo.push({ role: 'assistant', content })
    s.convo.push({
      role: 'system',
      content: [
        LOCAL_HTML_DELIVERY_GUARD_MARKER,
        'The previous completion claim was discarded because the final local HTML would not render completely in the project side preview.',
        `HTML target: ${target}.`,
        `Validation failure: ${String(error?.code || 'HTML_DELIVERY_VALIDATION_FAILED')} — ${String(error?.message || error)}.`,
        error?.reference ? `Broken reference: ${String(error.reference).slice(0, 400)}.` : '',
        error?.resourcePath ? `Resolved resource path: ${String(error.resourcePath).slice(0, 800)}.` : '',
        'Correct the actual HTML file now with the available tools. Every local src, srcset, poster, stylesheet, script, font, CSS url(), import, and fetch dependency must exist beneath the HTML file directory; use browser-style forward-slash relative URLs. Referenced images must be real decodable image files.',
        'If an input image is outside that directory, either embed it into the HTML or, when the user permits additional files, copy it into an adjacent asset subdirectory and update the reference. Do not print source code or ask the user to repair it manually.',
        'After correcting all affected files, read back the exact final HTML and continue the task. The runtime will validate it again automatically.',
      ].filter(Boolean).join(' '),
    })
  }
}

function installTaskVerification(s) {

  s.auxiliaryScriptTarget = (target) => /(?:^|\/)[._-]?(?:run|generate|render|verify|validate|inspect|probe|cleanup|tmp|temp)(?:[-_.][^/]*)?\.(?:py|m?js|cjs|ts|ps1|sh|cmd|bat)$/i
    .test(normalizeMutationTarget(target))
  s.commandReferencesTarget = (call, target) => {
    if (!isCommandExecutionTool(call)) return false
    const command = String(call?.args?.command || call?.args?.cmd || '')
    const cwd = call?.args?.cwd
    const references = new Set()
    const addReference = (value) => {
      const candidate = String(value || '').trim()
      if (!candidate || candidate.startsWith('-')) return
      const resolved = shellTargetWithCwd(candidate, cwd)
      if (resolved) references.add(resolved)
    }
    const quoted = /"([^"\r\n]+)"|'([^'\r\n]+)'/g
    for (const match of command.matchAll(quoted)) addReference(match[1] || match[2])
    const literal = /(?:^|[\s=,(])([^\s"'<>|;&,)]+)/g
    for (const match of command.replace(quoted, ' ').matchAll(literal)) addReference(match[1])
    return [...references].some((candidate) => targetsMatch(candidate, target, s.executionScope))
  }
  const work = createTaskWork({
    acceptance: createAcceptanceGate(s),
    job:s.job,
    userId: s.job?.userId,
    guards: s.restoredState?.completionGuards,
    workspaceRoot: s.verificationProjectDirectory || s.outputDirectoryContext?.projectDirectory || '',
    maxFailures: s.loopPolicyMode === 'light' ? 6 : undefined,
    locale: s.locale,
  })
  s.taskWork = work
  s.hasPendingTaskVerificationRepair = work.pending
  s.hasPendingMutationVerification = () => s.pendingMutationTargets.size > 0
    || s.pendingDeletionTargets.size > 0
    || s.hasPendingTaskVerificationRepair()
  s.recoveredMutationVerificationPending = !s.mutationExecutionObserved
    && s.hasPendingMutationVerification()
  s.executionConvergence = restoreExecutionConvergence(
    s.restoredState?.completionGuards?.executionConvergence,
  )
}

function installCompletionPrompts(s) {

  if (s.hasManagedAttachments && !s.hasRuntimeMarker(MANAGED_ATTACHMENT_EXECUTION_MARKER)) {
    const uris = (s.job?.managedAttachments || []).map((item) => String(item?.uri || '').trim())
      .filter(Boolean).slice(0, 16)
    s.convo.push({ role: 'system', content: [
      MANAGED_ATTACHMENT_EXECUTION_MARKER,
      'The attached files are already uploaded into Gugo-managed storage and require no directory permission or cloud connector.',
      uris.length ? `Use read_file with these exact URIs when file contents are needed: ${uris.join(', ')}.` : 'Use the attachment:// URI shown in the user message with read_file when file contents are needed.',
      'Do not search Dropbox, Google Drive, OneDrive, or browser apps to locate these files. Prefer the supplied extracted PDF/text content when it is already present.',
    ].join(' ') })
  }
  if (s.priorArtifacts.length > 0 && s.revisesAdjacentArtifact
    && !s.hasRuntimeMarker(ADJACENT_ARTIFACT_REVISION_MARKER)) {
    const instruction = s.artifactRevisionMode === 'replace_original'
      ? ['The user explicitly requested an in-place revision of the original file.', 'Call each matching artifact generator with replace_artifact_id set to the exact authorized artifact ID shown above. The tool will preserve that artifact ID and filename while replacing its contents.', 'Do not create or deliver a second file for that artifact.']
      : s.artifactRevisionMode === 'create_copy'
        ? ['The user explicitly requested a new or separate file and wants the original preserved.', 'Call the matching artifact generator without replace_artifact_id and deliver the newly returned artifact ID.', 'Do not overwrite or mutate the adjacent original artifact.']
        : s.artifactRevisionMode === 'conflict'
          ? ['The current request contains conflicting instructions about replacing the original versus creating a separate file.', 'Call request_clarification before any artifact generator. Do not guess which file disposition the user intended.']
          : ['No explicit in-place replacement was authorized. Create and deliver a new revised artifact ID, preserving the prior delivered file.']
    s.convo.push({ role: 'system', content: [
      ADJACENT_ARTIFACT_REVISION_MARKER,
      'The current user request is a revision of the authorized delivered files listed below. An exact filename or artifact ID in the current request may deliberately select an older delivered file instead of the immediately preceding one.',
      `Prior delivered artifacts: ${JSON.stringify(s.priorArtifacts)}.`,
      'Use the preceding tool-call arguments and current user request as the source of truth, apply the requested changes, and call the matching artifact generator.',
      ...instruction,
      'Do not answer with source code, save instructions, or a request for the user to recreate the file manually.',
    ].join(' ') })
  }
  if ((s.directExecutionRequested || s.requiresPersistedArtifact || s.revisesAdjacentArtifact || s.codeSnippetRequested)
    && !s.hasRuntimeMarker(ARTIFACT_SOURCE_DELIVERY_POLICY_MARKER)) {
    s.convo.push({ role: 'system', content: s.codeSnippetRequested
      ? `${ARTIFACT_SOURCE_DELIVERY_POLICY_MARKER} The user explicitly requested a code snippet, so you may include the specifically requested snippet in the answer. If the user also requested a downloadable artifact, the snippet does not replace the required successful artifact tool call.`
      : `${ARTIFACT_SOURCE_DELIVERY_POLICY_MARKER} The user did not explicitly request a code snippet. Never output complete source code, a large code block, copy/paste instructions, or directions telling the user to create, save, rename, or convert the file manually. This remains true after malformed arguments, a failed artifact tool call, retries, missing capabilities, or exhausted execution budget. Correct and retry with tools when safe; otherwise report one concise blocker without source code.` })
  }
  if ((s.requiresExecutionEvidence || s.requiresPersistedArtifact)
    && !s.hasRuntimeMarker(AVAILABLE_TOOL_CAPABILITIES_MARKER)) {
    const activeNames = s.activeToolSpecs.map(toolNameFromSpec).filter(Boolean)
    const commandNames = activeNames.filter(isCommandExecutionTool)
    const notes = []
    if (commandNames.length) notes.push(`${commandNames.join('/')} can run commands and installed Python/Node scripts in an authorized workspace or local directory`)
    if (process.platform === 'win32' && commandNames.length && activeNames.includes('write_file')) notes.push(`on Windows, ${commandNames.join('/')} uses cmd.exe; for multiline or long Python such as PDF/image generation, write a UTF-8 .py file with write_file and then run that file instead of embedding the program in python -c, and do not use Unix-only tail/grep/sed/awk pipelines`)
    const writable = activeNames.filter((name) => FILE_WRITE_TOOL_NAMES.has(name))
    if (writable.length) notes.push(`${writable.join('/')} can create or modify authorized files`)
    const artifacts = activeNames.filter(isFileArtifactTool)
    if (artifacts.length) notes.push(`${artifacts.join('/')} can create persisted downloadable artifacts`)
    s.convo.push({ role: 'system', content: [
      AVAILABLE_TOOL_CAPABILITIES_MARKER,
      `The callable tools for this turn are: ${activeNames.join(', ') || '(none)'}.`,
      notes.length ? `${notes.join('; ')}.` : '',
      'Treat this runtime-provided list as authoritative. A malformed argument or one failed tool call does not mean that the tool is unavailable.',
      'Do not call request_clarification merely to claim that a listed capability is missing; correct the arguments or use another listed tool and continue.',
    ].filter(Boolean).join(' ') })
  }
  if ((s.requiresExecutionEvidence || s.requiresPersistedArtifact)
    && !s.hasRuntimeMarker(DIRECT_EXECUTION_REQUIRED_MARKER)) {
    s.convo.push({ role: 'system', content: `${DIRECT_EXECUTION_REQUIRED_MARKER} The user asked for concrete work, not instructions for doing it later. For nontrivial tasks, establish the approach and dependencies first. Use tools to gather context, act, and verify; adapt to what each result shows. Execute the work, not just the plan. Do not merely print a script or tell the user to run commands. If execution is genuinely blocked, report the concise blocker; full source is allowed only when the artifact source-delivery policy confirms that the user explicitly requested a code snippet. Keep internal deliberation brief; report the completed result or one concise, specific blocker.` })
  }
  if (s.requiresPdfLayoutVerification && !s.hasRuntimeMarker(PDF_LAYOUT_EXECUTION_CONTRACT_MARKER)) {
    s.convo.push({ role: 'system', content: buildPdfLayoutExecutionContract(s.executionIntentText) })
  }
}

function isWorkspaceFileRequirement(s, file, action) {
  // A bare requested name of an expressly managed output belongs to the
  // artifact contract. Do not demand a second workspace copy or suppress a
  // different local source edit in a mixed edit-and-deliver task.
  if (!action.creation || !s.requiresPersistedArtifact || /[\\/]/u.test(file)
    || s.exactWorkspaceTargetPaths?.some(target => targetsMatch(target, file, s.executionScope))) return true
  const extension = path.extname(file).slice(1).toLowerCase()
  return ![...s.expectedArtifactTools].some(tool => {
    const type = GENERATED_ARTIFACT_TYPE[tool]
    return type === extension || (type === 'image' && /^(?:png|jpe?g|gif|webp|bmp|svg)$/u.test(extension))
      || (type === 'html' && extension === 'htm')
  })
}

function installFinalAnswerEvidence(s) {
  s.requestedMutationContract = createRequestedMutationContract({
    text: s.executionIntentText,
    scope: s.executionScope,
    enabled: s.job?.origin === 'chat' && s.mutationExecutionRequested
      && !s.explicitReadOnlyConstraint && !s.generatedWorkflowStep,
    enforceScope: s.job?.origin === 'chat' && !s.generatedWorkflowStep,
    workspaceOutput: (file, action) => isWorkspaceFileRequirement(s, file, action),
    restored: s.restoredState?.completionGuards?.requestedMutationContract,
  })
  // Older checkpoints omitted cleanup candidates for inherited helpers and
  // temporary HTML. Recover hints only. Verification still needs a fresh listing.
  const history = s.restoredState?.messages || s.messages
  if (s.pendingMutationTargets.size && Array.isArray(history)) {
    const start = s.inheritedLocalMutationContinuation ? history.indexOf(s.previousUserMessage) : -1
    const fallback = history.findLastIndex(message => message?.role === 'user')
    const relevant = history.slice((start >= 0 ? start : fallback) + 1)
    const compacted = s.restoredState && history.some(message => message.meta?.compaction)
    const receipts = compacted && !s.pendingCleanupTargets.size
      ? checkpointToolReceipts(s.job, s.restoredState.progress?.completedCallIds) : []
    const candidates = receipts.length
      ? cleanupTargetsFromReceipts(receipts, s.pendingMutationTargets, s.executionScope)
      : recoverCleanupTargets(relevant, s.pendingMutationTargets, s.executionScope)
    trackInspectedHtmlSource(s, relevant, candidates)
    for (const candidate of candidates) {
      if (!isRequiredRequestedTarget(s, candidate)) s.pendingCleanupTargets.add(candidate)
    }
  }
  if (s.inheritedLocalMutationContinuation && s.recoveredHistoricalTargets.objective
    && !s.restoredState?.completionGuards?.requestedMutationContract
    && !s.requestedMutationContract.requiresConcreteMutationEvidence) {
    // Paired writes count toward the original target list. They remain in
    // pendingMutationTargets until fresh readback verifies their contents.
    s.requestedMutationContract.record(s.recoveredHistoricalTargets.mutationTargets)
  }
  s.missingArtifactTools = () => {
    s.recomputeDeliveredArtifactTools()
    return [...s.expectedArtifactTools].filter((name) => !s.deliveredArtifactTools.has(name))
  }
  s.hasRequiredArtifacts = () => !s.requiresPersistedArtifact || s.missingArtifactTools().length === 0
  s.hasRequiredExecutionEvidence = () => s.requestedMutationContract.satisfied()
    && (!s.requiresExecutionEvidence
    || (s.mutationExecutionRequested
      ? !s.mutationSteeringPending && (s.mutationExecutionObserved || (
          !s.requiresPersistedArtifact
          && s.verifiedRecoveredMutationObserved
          && s.executionEvidenceObserved
          && !s.hasPendingMutationVerification()
        ))
      : s.executionEvidenceObserved))
  s.deliveryContractReadyForSelection = () => s.hasRequiredArtifacts()
    && s.hasRequiredExecutionEvidence()
    && !s.hasPendingMutationVerification()
    && (!s.requiresPdfLayoutVerification || s.pdfLayoutVerificationObserved)
    && !s.localHtmlDeliveryValidationPending
  s.safeFallbackDeliverableIds = () => {
    if (!s.requiresPersistedArtifact || s.expectedArtifactTools.size === 0) return []
    const candidates = s.artifactIds.filter((id) => {
      const provenance = s.artifactProvenance.get(id)
      return provenance?.verified === true
        && s.artifactContractToolsForProvenance(provenance).size > 0
    })
    const latestByTool = new Map()
    for (const id of candidates) {
      for (const toolName of s.artifactContractToolsForProvenance(s.artifactProvenance.get(id))) {
        latestByTool.set(toolName, id)
      }
    }
    if (![...s.expectedArtifactTools].every((name) => latestByTool.has(name))) return []
    return [...new Set([...latestByTool.values()])]
  }
  s.applySafeDeliverableFallback = () => {
    if (!s.deliveryContractReadyForSelection()) return null
    const ids = s.safeFallbackDeliverableIds()
    if (ids.length === 0) return null
    const selection = s.selectDeliverables({ artifact_ids: ids })
    return selection?.ok === true
      ? { ...selection, code: 'deliverable_selection_safe_fallback', fallback: true }
      : null
  }
  s.missingArtifactBlocker = () => missingArtifactBlocker(s.missingArtifactTools())
  s.externalAppLaunches = normalizeExternalAppLaunches(s.restoredState?.completionGuards?.externalAppLaunches)
  s.externalAppLaunchOverflow = s.restoredState?.completionGuards?.externalAppLaunchOverflow === true
  const restoredReview = s.restoredState?.completionGuards?.finalAnswerEvidenceReview
  const restoredEvidence = s.restoredState?.completionGuards?.finalAnswerToolEvidence
  const scope = { steeringCount: s.restoredState?.appliedSteeringIds?.length || 0 }
  s.finalAnswerToolEvidence = Array.isArray(restoredEvidence)
    ? restoreFinalAnswerToolEvidence(restoredEvidence, s.convo, scope)
    : collectFinalAnswerToolEvidence(s.convo, scope)
  s.finalAnswerClaimAuditRetries = Math.max(0, Math.floor(Number(s.restoredState?.completionGuards?.finalAnswerClaimAuditRetries) || 0))
  s.executionShortStepContinuation = restoreExecutionShortStepContinuation(s.restoredState?.completionGuards?.executionShortStepContinuation)
  s.reasoningRunawayRetries = Math.max(s.executionShortStepContinuation ? 1 : 0,
    Math.floor(Number(s.restoredState?.completionGuards?.reasoningRunawayRetries) || 0))
  s.finalAnswerEvidenceReview = /^[a-f0-9]{64}$/i.test(String(restoredReview?.digest || ''))
    ? { digest: String(restoredReview.digest), iteration: Math.max(0, Number(restoredReview.iteration) || 0) }
    : null
  s.requiresFinalAnswerEvidenceReview = () => s.loopPolicyMode !== 'light'
    && (s.mutationExecutionObserved === true
      || (s.hasCurrentDeliverableSelection() && s.deliveryArtifactIds.length > 0))
  s.finalAnswerEvidenceSnapshot = () => buildFinalAnswerEvidenceSnapshot({
    objective: s.artifactAuthorizationText || s.job?.prompt || '',
    workspaceRoot: s.verificationProjectDirectory,
    requiredArtifactTools: [...s.expectedArtifactTools],
    artifacts: s.artifactIds.map((id) => {
      const provenance = s.artifactProvenance.get(id)
      return {
        id,
        tool: provenance?.toolName,
        type: provenance?.artifactType,
        ...(provenance?.validation?.sourcePath ? { path: provenance.validation.sourcePath } : {}),
        verified: provenance?.verified === true,
      }
    }),
    selectedArtifactIds: s.hasCurrentDeliverableSelection() ? s.deliveryArtifactIds : [],
    mutationExecutionObserved: s.mutationExecutionObserved,
    executionEvidenceObserved: s.executionEvidenceObserved,
    postMutationVerificationPassed: s.mutationExecutionObserved
      && !s.hasPendingMutationVerification() && !s.hasPendingTaskVerificationRepair(),
    pdfLayoutVerificationPassed: !s.requiresPdfLayoutVerification || s.pdfLayoutVerificationObserved,
    localHtmlValidationPassed: !s.localHtmlDeliveryValidationPending,
    toolEvidence: s.finalAnswerToolEvidence,
  })
  s.currentFinalAnswerEvidenceDigest = () => finalAnswerEvidenceDigest(s.finalAnswerEvidenceSnapshot())
  s.finalAnswerEvidenceReady = () => s.requiresFinalAnswerEvidenceReview()
    && s.hasRequiredArtifacts()
    && s.hasRequiredExecutionEvidence()
    && !s.hasPendingTaskVerificationRepair()
    && !s.hasPendingMutationVerification()
    && (!s.requiresPdfLayoutVerification || s.pdfLayoutVerificationObserved)
    && !s.localHtmlDeliveryValidationPending
    && !s.needsDeliverableSelection()
  s.hasCurrentFinalAnswerEvidenceReview = (digest = null) => {
    if (!s.finalAnswerEvidenceReady()) return false
    const current = s.currentFinalAnswerEvidenceDigest()
    return s.finalAnswerEvidenceReview?.digest === current && (digest === null || digest === current)
  }
  s.prepareFinalAnswerEvidenceReview = () => {
    if (!s.finalAnswerEvidenceReady() || s.hasCurrentFinalAnswerEvidenceReview()) return false
    const snapshot = s.finalAnswerEvidenceSnapshot()
    const digest = finalAnswerEvidenceDigest(snapshot)
    s.finalAnswerEvidenceReview = { digest, iteration: s.iter }
    // Supersede (not stack) earlier review snapshots: each tool batch changes the
    // evidence digest, and re-appending the full HOST_EVIDENCE dump every
    // iteration bloated context and busted the prompt cache.
    s.convo = s.convo.filter((message) => !(message?.role === 'system'
      && typeof message.content === 'string'
      && message.content.startsWith(FINAL_ANSWER_EVIDENCE_REVIEW_MARKER)))
    s.convo.push({ role: 'system', content: buildFinalAnswerEvidenceReviewPrompt(snapshot, digest) })
    return true
  }
}

export async function initializeCompletion(s) {
  initializeArtifactCompletionState(s)
  initializeMutationVerification(s)
  installLocalHtmlVerification(s)
  installTaskVerification(s)
  installCompletionPrompts(s)
  installFinalAnswerEvidence(s)
  // Remember the session todo list as it stood at turn start so completion can
  // tell whether this turn actually worked on a checklist (stale todos from an
  // earlier turn must never block an unrelated answer).
  s.todoBaselineSignature = JSON.stringify([...getTodoStatuses(s.job?.sessionId)])
  s.openTodosReminded = s.restoredState?.completionGuards?.openTodosReminded === true
  return { kind: 'next' }
}
