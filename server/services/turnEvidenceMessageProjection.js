import { buildAssistantModelContext } from './turnMessageContext.js'
import { normalizeArtifactIds } from './turnTerminalProjection.js'
import { normalizeTurnOptionalId as normalizeOptionalId } from './turnStartRuntime.js'
import { publicTimelineContext } from './turnPublicTimeline.js'

export function createInitialCancellationMessage({
  userId,
  sessionId,
  turnId,
  turnStartedAt,
  cancelledAt,
}) {
  return {
    id: `${turnId}:assistant`,
    userId,
    sessionId,
    role: 'assistant',
    // Cancellation status is event metadata, not model-authored output.
    content: '',
    modelContext: {
      ...buildAssistantModelContext({
        turnId,
        checkpointMessages: [],
        baselineToolCallIds: new Set(),
        userId,
        verifiedLocalFiles: [],
        retainedLocalFiles: [],
        artifactIds: [],
        deliveryArtifactIds: [],
        iterations: 0,
        turnStartedAt,
        turnCompletedAt: cancelledAt,
      }),
      turnEvidence: true,
      evidenceState: 'cancelled',
    },
    createdAt: cancelledAt,
    updatedAt: cancelledAt,
  }
}

function recoveryProjection(state, blockedRecovery) {
  const recoveryKind = state === 'blocked' && blockedRecovery?.requiresUserVerification === true
    ? String(blockedRecovery.recoveryKind || '').trim()
    : ''
  const recoveryToolCallId = recoveryKind === 'side_effect_outcome_unknown'
    ? normalizeOptionalId(blockedRecovery.toolCallId)
    : null
  const recoveryModelRequestId = recoveryKind === 'model_request_outcome_unknown'
    ? normalizeOptionalId(blockedRecovery.modelRequestId)
    : null
  return ['side_effect_outcome_unknown', 'model_request_outcome_unknown'].includes(recoveryKind)
    ? {
        recoveryKind,
        requiresUserVerification: true,
        ...(recoveryToolCallId ? { toolCallId: recoveryToolCallId } : {}),
        ...(recoveryModelRequestId ? { modelRequestId: recoveryModelRequestId } : {}),
        recoveryAction: { kind: 'open_settings', path: '/settings?tab=recovery' },
      }
    : null
}

export function createTurnEvidenceMessage({
  acceptanceReport,
  state,
  text,
  artifactIds,
  deliveryArtifactIds,
  iterations,
  error = null,
  serverLastSequence = null,
  verifiedLocalFiles,
  retainedLocalFiles,
  referencedLocalFiles,
  blockedRecovery = null,
  writtenAt,
}, {
  userId,
  sessionId,
  turnId,
  checkpointMessages,
  publicTimeline = null,
  reasoningTrace = null,
  baselineToolCallIds,
  pluginPromptBlockIds,
  checkpointRecovery,
  latestModelUsage,
  requestDiagnostics = null,
  turnModelUsage,
  agentId,
  latestEstimatedPromptTokens,
  effectiveTurnStartedAt,
}) {
  // Assistant content is reserved for model-authored output. Failure and
  // recovery copy stays in structured metadata so each client can render
  // it in the user's selected language.
  const evidenceText = String(text ?? '').trim()
  const evidenceArtifacts = normalizeArtifactIds(artifactIds)
  const evidenceIterations = Math.max(0, Number(iterations) || 0)
  const evidenceRecovery = recoveryProjection(state, blockedRecovery)
  return {
    id: `${turnId}:assistant`,
    userId,
    sessionId,
    role: 'assistant',
    content: evidenceText,
    modelContext: {
      ...buildAssistantModelContext({
        turnId,
        checkpointMessages,
        baselineToolCallIds,
        reasoningTrace,
        userId,
        verifiedLocalFiles,
        retainedLocalFiles,
        referencedLocalFiles,
        assistantText: evidenceText,
        artifactIds: evidenceArtifacts,
        deliveryArtifactIds,
        iterations: evidenceIterations,
        pluginPromptBlockIds,
        compactionRecovery: checkpointRecovery,
        usage: latestModelUsage,
        requestDiagnostics,
        turnModelUsage,
        agentId,
        estimatedPromptTokens: latestEstimatedPromptTokens,
        turnStartedAt: effectiveTurnStartedAt,
        turnCompletedAt: writtenAt,
      }),
      ...(acceptanceReport ? { acceptanceReport } : {}),
      turnEvidence: true,
      evidenceState: state,
      ...publicTimelineContext(publicTimeline, { userId, sessionId, turnId }, evidenceText),
      ...(Number.isInteger(serverLastSequence) && serverLastSequence >= 0
        ? { serverLastSequence }
        : {}),
      ...(error ? { error } : {}),
      ...(evidenceRecovery ? { recovery: evidenceRecovery } : {}),
    },
    createdAt: writtenAt,
    updatedAt: writtenAt,
  }
}

export function createPausedTurnMessage({
  userId,
  sessionId,
  turnId,
  text,
  clarification,
  pausedEventSequence,
  checkpointMessages,
  publicTimeline = null,
  reasoningTrace = null,
  baselineToolCallIds,
  verifiedLocalFiles,
  retainedLocalFiles,
  referencedLocalFiles,
  artifactIds,
  deliveryArtifactIds,
  iterations,
  pluginPromptBlockIds,
  compactionArchiveId,
  compactionRecovery,
  latestModelUsage,
  requestDiagnostics = null,
  turnModelUsage,
  agentId,
  latestEstimatedPromptTokens,
  effectiveTurnStartedAt,
  pausedAt,
}) {
  return {
    id: `${turnId}:assistant`,
    userId,
    sessionId,
    role: 'assistant',
    content: text,
    modelContext: {
      ...buildAssistantModelContext({
        turnId,
        checkpointMessages,
        baselineToolCallIds,
        reasoningTrace,
        userId,
        verifiedLocalFiles,
        retainedLocalFiles,
        referencedLocalFiles,
        assistantText: text,
        artifactIds,
        deliveryArtifactIds,
        iterations,
        paused: true,
        pluginPromptBlockIds,
        compactionArchiveId,
        compactionRecovery,
        usage: latestModelUsage,
        requestDiagnostics,
        turnModelUsage,
        agentId,
        estimatedPromptTokens: latestEstimatedPromptTokens,
        turnStartedAt: effectiveTurnStartedAt,
        turnCompletedAt: pausedAt,
      }),
      clarification,
      ...publicTimelineContext(publicTimeline, { userId, sessionId, turnId }, text),
      pausedSequence: pausedEventSequence,
    },
    createdAt: pausedAt,
    updatedAt: pausedAt,
  }
}

export function createCompletedTurnMessage({
  acceptanceReport,
  userId,
  sessionId,
  turnId,
  text,
  checkpointMessages,
  publicTimeline = null,
  reasoningTrace = null,
  baselineToolCallIds,
  verifiedLocalFiles,
  retainedLocalFiles,
  referencedLocalFiles,
  artifactIds,
  deliveryArtifactIds,
  iterations,
  pluginPromptBlockIds,
  compactionArchiveId,
  compactionRecovery,
  latestModelUsage,
  requestDiagnostics = null,
  turnModelUsage,
  agentId,
  latestEstimatedPromptTokens,
  effectiveTurnStartedAt,
  completedAt,
}) {
  return {
    id: `${turnId}:assistant`,
    userId,
    sessionId,
    role: 'assistant',
    content: text,
    modelContext: {
      ...buildAssistantModelContext({
      turnId,
      checkpointMessages,
      baselineToolCallIds,
      reasoningTrace,
      userId,
      verifiedLocalFiles,
      retainedLocalFiles,
      referencedLocalFiles,
      assistantText: text,
      artifactIds,
      deliveryArtifactIds,
      iterations,
      pluginPromptBlockIds,
      compactionArchiveId,
      compactionRecovery,
      usage: latestModelUsage,
        requestDiagnostics,
      turnModelUsage,
      agentId,
      estimatedPromptTokens: latestEstimatedPromptTokens,
      turnStartedAt: effectiveTurnStartedAt,
      turnCompletedAt: completedAt,
      }),
      ...(acceptanceReport ? { acceptanceReport } : {}),
      ...publicTimelineContext(publicTimeline, { userId, sessionId, turnId }, text),
    },
    createdAt: completedAt,
    updatedAt: completedAt,
  }
}
