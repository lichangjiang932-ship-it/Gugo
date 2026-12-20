import path from 'node:path'
import { localizedTerminalModelText, terminalProtectionCopy } from './incompleteTerminalPresentation.js'
import { resolveSemanticSummaryPolicy } from '../contextSemanticSummaryPolicy.js'
import { synchronizePresentationPromptContext, synchronizeWebpagePromptContext } from './runtime-initializeArtifactSteering.js'
import { withAssistantCommunicationPolicy } from '../../../shared/assistantCommunicationPolicy.js'
import { messageTextContent, sourceHandoffViolation } from './runtimeState.js'
import { completionPolicyAttempts } from './completionPolicy.js'
import { createPreviewVerification } from '../previewVerification.js'
import { createLoopExecutionScope } from './executionScope.js'
import { resolveLocalReadEvidenceRequirement } from './localReadEvidenceGate.js'
import { stripEphemeralToolMediaMessages } from '../../utils/toolCallHarness.js'
import { isFileArtifactTool } from '../artifactIntent.js'
import { getDefaultOutputDirectory, getProjectDirectory } from '../localFileAccessService.js'
import { ensureSafetySystemMessages } from '../promptCompiler.js'
import { replaceRuntimeCapabilityBlock } from '../runtimeCapabilities.js'
import { DIRECTORY_REVIEW_INTENT, buildRepresentativeReadCalls, successfulReadFileInMessages, DIRECTORY_REVIEW_GUARD_MARKER } from '../toolLoopHeuristics.js'
import { listTurnArtifacts } from '../turnArtifactStore.js'
import { normalizeArtifactIdList, sameArtifactIdList, sanitizeIncompleteTerminalText } from './runtimeState.js'

// Exact legacy host records, not a substring/marker match: quoted examples,
// user content and other system safety instructions must survive recovery.
const LEGACY_EXECUTION_SYSTEM_RECORDS = new Set([
  '[DIRECT EXECUTION REQUIRED] The user asked for concrete work, not instructions for doing it later. Use the available tools now, follow the supplied steps, create or modify the requested deliverable, and verify the result before answering. Do not merely print a script or tell the user to run commands. If execution is genuinely blocked, report the concise blocker; full source is allowed only when the artifact source-delivery policy confirms that the user explicitly requested a code snippet. Keep internal deliberation brief; report the completed result or one concise, specific blocker.',
  '[EXECUTION EVIDENCE REQUIRED] The previous response did not establish execution evidence for the current modification target, so it was not accepted as completion. Continue until the requested target has concrete mutation evidence, or an inherited successful mutation has been strictly verified. If indispensable information is missing, call request_clarification instead of presenting instructions as a completed result.',
])

function initializeConversationContext(s) {
  const { DYNAMIC_EXECUTION_TARGET_MARKER } = s.d
  s.representativeReadCalls = buildRepresentativeReadCalls(s.job?.prompt, s.job?.id)
  s.requiresRepresentativeRead = s.job?.origin === 'chat'
    && DIRECTORY_REVIEW_INTENT.test(String(s.job?.userPrompt || ''))
    && s.activeToolSpecs.some((spec) => spec?.function?.name === 'read_file')
    && s.representativeReadCalls.length > 0
  s.recoverySessionId = s.job?.origin === 'chat' && s.job?.sessionId
    ? String(s.job.sessionId)
    : s.job?.id && s.step?.id
      ? `job:${s.job.id}:${s.step.id}`
      : null
  s.semanticSummary = resolveSemanticSummaryPolicy(s.context.model.semanticSummary, process.env)
  s.outputDirectoryContext = {}
  try {
    s.outputDirectoryContext = {
      defaultOutputDirectory: getDefaultOutputDirectory({ userId: s.job?.userId || null }),
      projectDirectory: getProjectDirectory({ userId: s.job?.userId || null }),
    }
  } catch { /* prompt context is best-effort */ }
  const authorizedRoots = s.directoryAuthorizationResolutions
    .filter((resolution) => (
      resolution?.type === 'directory_authorization'
      && resolution?.approved === true
      && resolution?.access_mode === 'read_write'
      && Boolean(String(resolution?.grant_id || '').trim())
      && path.isAbsolute(String(resolution?.path || '').trim())
    ))
    .map((resolution) => path.resolve(String(resolution.path).trim()))
  const configuredRoot = path.isAbsolute(String(s.outputDirectoryContext.projectDirectory || '').trim())
    ? path.resolve(String(s.outputDirectoryContext.projectDirectory).trim())
    : ''
  s.verificationProjectDirectory = configuredRoot || authorizedRoots[0] || ''
  s.executionScope = createLoopExecutionScope({
    job: s.job, step: s.step, projectDirectory: s.verificationProjectDirectory,
  })
  s.verificationProjectDirectories = [...new Set([configuredRoot, ...authorizedRoots].filter(Boolean))]
  // The preview verifies this conversation's own project, one observation per
  // edit batch, and obeys that project's .gugo/launch.json about whether to run.
  s.previewVerification = createPreviewVerification({
    userId: s.job?.userId || null,
    sessionId: s.job?.sessionId || s.job?.id || '',
    workspaceRoot: s.verificationProjectDirectory,
    signal: s.signal || null,
  })
  s.requiresLocalArtifactDelivery = ['workspace_file', 'mixed'].includes(s.artifactDelivery.target)
    || s.artifactRevisionMode === 'replace_original'
    || Boolean(String(s.outputDirectoryContext.defaultOutputDirectory || '').trim())
  const isRestoredConversation = Array.isArray(s.restoredState?.messages)
  const messages = isRestoredConversation
    ? stripEphemeralToolMediaMessages(s.restoredState.messages)
    : [...s.messages]
  // initializeArtifacts has already re-evaluated the current chat request.
  // Do not replay a legacy code-mode obligation after it became answer-only.
  const discardLegacyExecution = isRestoredConversation && s.job?.origin === 'chat'
    && s.requiresExecutionEvidence === false && s.requiresPersistedArtifact === false
    && !s.revisesAdjacentArtifact && s.expectedArtifactTools.size === 0
  s.convo = ensureSafetySystemMessages(discardLegacyExecution
    ? messages.filter((message) => message?.role !== 'system'
        || !LEGACY_EXECUTION_SYSTEM_RECORDS.has(message.content))
    : messages)
  s.convo = replaceRuntimeCapabilityBlock(s.convo, {
    toolSpecs: s.activeToolSpecs,
    deferredToolSpecs: s.eligibleFallbackToolSpecs,
    approvalMode: s.approvalMode,
    ...s.outputDirectoryContext,
  })
  synchronizePresentationPromptContext(s)
  if (!s.restoredModelInvocation) synchronizeWebpagePromptContext(s)
  // A resumed model/compaction request owns its exact recorded prompt digest.
  // New guidance applies to new turns, never by rewriting an in-flight request.
  if (!isRestoredConversation) s.convo = withAssistantCommunicationPolicy(s.convo)
  if (s.shouldRestoreExecutionTools
    && s.recoveredPriorLocalTargetPaths.length > 0
    && !s.convo.some((message) => message?.role === 'system'
      && messageTextContent(message?.content).includes(DYNAMIC_EXECUTION_TARGET_MARKER.wire))) {
    s.convo.push({
      role: 'system',
      content: [
        DYNAMIC_EXECUTION_TARGET_MARKER.wire,
        `The previous execution turn established these canonical local targets: ${s.recoveredPriorLocalTargetPaths.map((target) => JSON.stringify(target)).join(', ')}.`,
        'Read the intended file before editing it in place. The list can include temporary scripts and debug copies. Verify cleanup using a complete parent directory listing and preserve the user-requested deliverables.',
      ].join(' '),
    })
  }
  s.hasRuntimeMarker = (marker) => s.convo.some((message) => (
    message?.role === 'system' && messageTextContent(message?.content).includes(marker)
  ))
  s.representativeReadsInjected = Boolean(
    s.restoredState?.completionGuards?.representativeReadsInjected,
  ) || s.convo.some((message) => message?.role === 'system'
    && messageTextContent(message?.content).includes(DIRECTORY_REVIEW_GUARD_MARKER))
  s.hasSuccessfulRepresentativeRead = successfulReadFileInMessages(s.convo)
  const localReadRequirement = resolveLocalReadEvidenceRequirement({
    job: s.job,
    activeToolSpecs: s.activeToolSpecs,
    explicitToolFree: s.explicitToolFree,
    requiresExecutionEvidence: s.requiresExecutionEvidence,
    requiresPersistedArtifact: s.requiresPersistedArtifact,
    requiresRepresentativeRead: s.requiresRepresentativeRead,
    projectDirectory: s.verificationProjectDirectory || '',
    userText: s.artifactAuthorizationText || s.currentUserText,
    messages: s.convo,
  })
  s.requiresLocalReadEvidence = localReadRequirement.required
  s.localReadEvidenceTargets = localReadRequirement.targets
  s.localReadEvidenceRetries = 0
}

function initializeArtifactProvenance(s) {
  s.artifactIds = normalizeArtifactIdList(s.restoredState?.artifactIds)
  s.artifactProvenance = new Map(
    (Array.isArray(s.restoredState?.completionGuards?.artifactProvenance)
      ? s.restoredState.completionGuards.artifactProvenance
      : [])
      .map((entry) => [
        String(entry?.artifactId || '').trim(),
        {
          toolName: String(entry?.toolName || '').trim(),
          verified: entry?.verified === true,
          ...(entry?.deliveryBatchId ? { deliveryBatchId: entry.deliveryBatchId } : {}),
          ...(entry?.artifactType
            ? { artifactType: String(entry.artifactType).trim().toLowerCase() }
            : {}),
          ...(entry?.validation && typeof entry.validation === 'object'
            ? { validation: { ...entry.validation } }
            : {}),
        },
      ])
      .filter(([artifactId, entry]) => s.artifactIds.includes(artifactId) && entry.toolName),
  )
}

function installTerminalProtection(s) {

  const terminalCopy = terminalProtectionCopy(s.locale)
  s.protectTerminalText = (text, { incomplete = false } = {}) => {
    const value = incomplete
      ? sanitizeIncompleteTerminalText(
          text,
          s.requiresPersistedArtifact
            ? terminalCopy.unverifiedFileText
            : terminalCopy.incompleteTaskText,
        )
      : String(text || '')
    if (!s.requiresSourceHandoffProtection || !sourceHandoffViolation(value)) return value
    if (s.artifactIds.length > 0) {
      return incomplete ? terminalCopy.unverifiedFileText : terminalCopy.filteredCompletedFileText
    }
    return incomplete ? terminalCopy.incompleteTaskText : terminalCopy.filteredCompletedTaskText
  }
  s.protectClarification = (clarification) => {
    if (!clarification || typeof clarification !== 'object') return clarification
    const detectionSeen = new WeakSet()
    const containsSourceHandoff = (value) => {
      if (typeof value === 'string') return sourceHandoffViolation(value)
      if (!value || typeof value !== 'object' || detectionSeen.has(value)) return false
      detectionSeen.add(value)
      return Object.values(value).some(containsSourceHandoff)
    }
    const sourceWasFiltered = s.requiresSourceHandoffProtection
      && containsSourceHandoff(clarification)
    const rawQuestion = clarification.question || clarification.message || clarification.why
    const localizedQuestion = localizedTerminalModelText(
      s.locale,
      rawQuestion,
      { strictLocale: true },
    )
    const safeQuestion = sourceWasFiltered
      ? terminalCopy.filteredClarificationText
      : localizedQuestion
        ? s.protectTerminalText(localizedQuestion, { incomplete: true })
        : terminalCopy.clarificationText
    const seen = new WeakSet()
    const protectValue = (value) => {
      if (typeof value === 'string' && s.requiresSourceHandoffProtection) {
        return sourceHandoffViolation(value) ? safeQuestion : value
      }
      if (!value || typeof value !== 'object') return value
      if (seen.has(value)) return null
      seen.add(value)
      if (Array.isArray(value)) return value.map(protectValue)
      return Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [key, protectValue(nested)]),
      )
    }
    const protectedClarification = protectValue(clarification)
    const localizeOptionalProse = (value, fallback = '') => {
      if (typeof value !== 'string') return value
      return localizedTerminalModelText(s.locale, value, { strictLocale: true }) || fallback
    }
    return {
      ...protectedClarification,
      question: safeQuestion,
      ...(typeof protectedClarification.message === 'string'
        ? { message: localizeOptionalProse(protectedClarification.message, safeQuestion) }
        : {}),
      ...(typeof protectedClarification.why === 'string'
        ? { why: localizeOptionalProse(protectedClarification.why) }
        : {}),
    }
  }
}

function initializeDeliverableSelection(s) {
  s.deliveryArtifactSelectionExplicit = Object.hasOwn(s.restoredState || {}, 'deliveryArtifactIds')
  s.deliveryArtifactIds = s.deliveryArtifactSelectionExplicit
    ? normalizeArtifactIdList(s.restoredState.deliveryArtifactIds)
    : []
  s.restoredSelectionArtifactIds = s.restoredState?.completionGuards
    ?.deliveryArtifactSelectionArtifactIds
  s.deliveryArtifactSelectionArtifactIds = s.deliveryArtifactSelectionExplicit
    ? normalizeArtifactIdList(Array.isArray(s.restoredSelectionArtifactIds)
        ? s.restoredSelectionArtifactIds
        : s.artifactIds)
    : []
  if (s.deliveryArtifactSelectionExplicit && (
    (s.requiresPersistedArtifact && !s.deliveryArtifactIds.length)
    || !sameArtifactIdList(s.deliveryArtifactSelectionArtifactIds, s.artifactIds)
  )) {
    s.deliveryArtifactSelectionExplicit = false
    s.deliveryArtifactIds = []
    s.deliveryArtifactSelectionArtifactIds = []
  }
  s.deliverableSelectionRetries = completionPolicyAttempts(
    s.restoredState?.completionGuards,
    'deliverableSelectionRetries',
  )
  s.hasCurrentDeliverableSelection = () => s.deliveryArtifactSelectionExplicit
    && sameArtifactIdList(s.deliveryArtifactSelectionArtifactIds, s.artifactIds)
  s.deliverySelectionFields = () => {
    if (s.hasCurrentDeliverableSelection()) {
      return { deliveryArtifactIds: [...s.deliveryArtifactIds] }
    }
    if (s.job?.origin === 'chat' && s.artifactIds.length > 0) {
      return { deliveryArtifactIds: [] }
    }
    return {}
  }
  s.invalidateDeliverableSelection = () => {
    s.deliveryArtifactSelectionExplicit = false
    s.deliveryArtifactIds = []
    s.deliveryArtifactSelectionArtifactIds = []
    s.deliverableSelectionRetries = 0
  }
}

function installArtifactRecording(s) {
  s.recordArtifactIds = (ids, provenance = null) => {
    let added = false
    let selectedArtifactInvalidated = false
    for (const id of normalizeArtifactIdList(ids)) {
      if (!s.artifactIds.includes(id)) {
        s.artifactIds.push(id)
        added = true
      }
      if (provenance?.toolName) {
        const previous = s.artifactProvenance.get(id)
        const next = {
          toolName: String(provenance.toolName),
          verified: provenance.verified === true,
          ...(provenance.deliveryBatchId ? { deliveryBatchId: provenance.deliveryBatchId } : {}),
          ...(provenance.artifactType
            ? { artifactType: String(provenance.artifactType).trim().toLowerCase() }
            : {}),
          ...(provenance.validation && typeof provenance.validation === 'object'
            ? { validation: { ...provenance.validation } }
            : {}),
        }
        s.artifactProvenance.set(id, next)
        if (previous?.verified === true
          && (next.verified !== true
            || previous.toolName !== next.toolName
            || previous.artifactType !== next.artifactType)
          && s.deliveryArtifactIds.includes(id)) {
          selectedArtifactInvalidated = true
        }
      }
    }
    if ((added || selectedArtifactInvalidated) && s.deliveryArtifactSelectionExplicit) {
      s.invalidateDeliverableSelection()
    }
    return added
  }
  const hasDeliverablesToolAvailable = () => {
    const matches = (spec) => String(spec?.function?.name || spec?.name || '').trim() === 'set_deliverables'
    return (Array.isArray(s.activeToolSpecs) && s.activeToolSpecs.some(matches))
      || (Array.isArray(s.eligibleFallbackToolSpecs) && s.eligibleFallbackToolSpecs.some(matches))
  }
  s.needsDeliverableSelection = () => s.job?.origin === 'chat'
    && s.artifactIds.length > 0
    && hasDeliverablesToolAvailable()
    && s.deliveryContractReadyForSelection()
    && !s.hasCurrentDeliverableSelection()
  s.suppressTerminalArtifacts = () => {
    // Withholding output on failure must not certify a selection for retry.
    // Keep a valid explicit empty choice for tasks with optional deliverables.
    if (!s.requiresPersistedArtifact && s.hasCurrentDeliverableSelection() && !s.deliveryArtifactIds.length) return
    s.deliveryArtifactIds = []
    s.deliveryArtifactSelectionArtifactIds = []
    s.deliveryArtifactSelectionExplicit = true
  }
  s.selectDeliverables = (args = {}) => {
    if (s.job?.origin !== 'chat' || !s.job?.userId || !s.job?.sessionId || !s.job?.id) {
      return {
        ok: false,
        code: 'deliverable_scope_unavailable',
        error: 'Final deliverables can only be selected for a persisted chat turn.',
        retryable: false,
      }
    }
    const requested = args.artifact_ids
    if (!Array.isArray(requested)
      || requested.some((id) => typeof id !== 'string' || !id || id.trim() !== id)
      || new Set(requested).size !== requested.length) {
      return {
        ok: false,
        code: 'invalid_deliverable_artifact_ids',
        error: 'artifact_ids must contain unique, non-empty artifact ID strings without surrounding whitespace.',
        retryable: false,
      }
    }
    const ownedIds = new Set(listTurnArtifacts({
      userId: s.job.userId,
      sessionId: s.job.sessionId,
      turnId: s.job.id,
    }).map((artifact) => artifact.id))
    if (s.artifactRevisionMode === 'replace_original') {
      for (const artifact of s.priorArtifacts) {
        if (s.artifactIds.includes(artifact.id)) ownedIds.add(artifact.id)
      }
    }
    const invalidArtifactIds = requested.filter((id) => !ownedIds.has(id))
    if (invalidArtifactIds.length > 0) {
      return {
        ok: false,
        code: 'deliverable_artifact_scope_mismatch',
        error: 'Every deliverable artifact ID must be created by this turn or be an adjacent artifact successfully replaced in place by this turn.',
        invalidArtifactIds,
        retryable: false,
      }
    }
    if (s.requiresPersistedArtifact) {
      const ineligibleArtifactIds = requested.filter((id) => {
        const provenance = s.artifactProvenance.get(id)
        const verifiedGenerator = provenance?.verified === true
          && isFileArtifactTool(provenance.toolName)
          && s.authorizedArtifactTools.has(provenance.toolName)
        const verifiedEquivalent = provenance?.verified === true
          && s.artifactContractToolsForProvenance(provenance).size > 0
        return !verifiedGenerator && !verifiedEquivalent
      })
      if (ineligibleArtifactIds.length > 0) {
        return {
          ok: false,
          code: 'deliverable_artifact_provenance_mismatch',
          error: 'Final deliverables must come from a verified generator or a structurally verified declared command output of the requested type. Intermediate files cannot be selected.',
          invalidArtifactIds: ineligibleArtifactIds,
          retryable: true,
          hint: 'Select only verified artifact IDs that satisfy the requested output type.',
        }
      }
      const missingSelectedTools = [...s.expectedArtifactTools].filter((toolName) => (
        !requested.some((id) => (
          s.artifactContractToolsForProvenance(s.artifactProvenance.get(id)).has(toolName)
        ))
      ))
      if (missingSelectedTools.length > 0) {
        return {
          ok: false,
          code: 'required_deliverable_not_selected',
          error: `Every requested file type must be selected. Missing verified deliverables from: ${missingSelectedTools.join(', ')}.`,
          missingTools: missingSelectedTools,
          retryable: true,
          hint: 'Include one verified artifact ID for every requested output type.',
        }
      }
    }
    s.deliveryArtifactIds = [...requested]
    s.deliveryArtifactSelectionArtifactIds = [...s.artifactIds]
    s.deliveryArtifactSelectionExplicit = true
    s.deliverableSelectionRetries = 0
    return {
      ok: true,
      deliveryArtifactIds: [...s.deliveryArtifactIds],
      selected: s.deliveryArtifactIds.length,
      replaced: true,
    }
  }
}

export async function initializeConversation(s) {
  initializeConversationContext(s)
  initializeArtifactProvenance(s)
  installTerminalProtection(s)
  initializeDeliverableSelection(s)
  installArtifactRecording(s)
  return { kind: 'next' }
}
