import { normalizeModelUsage } from '../../shared/modelUsage.js'
import {
  buildSessionDeliverablesContextBlock,
  expandStoredMessages,
  selectAttachmentIdsForModelRequest,
  selectStoredMessagesAfterCompaction,
} from './turnMessageContext.js'
import {
  assertTurnExecutionEnvironmentCompatible,
  createTurnExecutionEnvironmentSnapshot,
} from './turnExecutionEnvironment.js'
import { logWarn } from '../utils/logger.js'
import {
  checkpointMessagesForTurn,
  latestLegacyCheckpoint,
  recoveryAttemptAfterCheckpoint,
  storedCheckpointEvent,
} from './turnRecoveryProjection.js'
import { normalizeArtifactIds, optionalDeliveryArtifactIds } from './turnTerminalProjection.js'
import { normalizePromptTokenEstimate } from './turnModelUsageProjection.js'
import { compilerReuse } from '../../shared/promptCompilerDiagnostics.js'
import { publicRequestDiagnostics } from '../../shared/publicRequestDiagnostics.js'
import { createTurnTerminalEvidenceRuntime } from './turnTerminalEvidenceRuntime.js'
import { createTurnLoopExecutionRuntime } from './turnLoopExecutionRuntime.js'
import {
  checkpointStateForResolution,
  isTemporaryTurnEvidence,
  normalizePromptContextSnapshot,
} from './turnEnginePolicy.js'
import { resetManualRetryVerificationBudget } from './turnFailedRetryPolicy.js'
import { filterAuthorizedDirectoryResolutions } from './turnResolutionRuntime.js'
import { normalizeTurnApprovalMode } from './turnStartRuntime.js'
import { PERMISSION_MODES } from '../utils/approvalPolicy.js'
import { isToolFreeResponseRequest } from '../utils/executionIntent.js'
import { createTurnPublicTimeline } from './turnPublicTimeline.js'
import { createBoundBackgroundModelCaller } from '../adapters/modelInvocationRuntime.js'
import { runLoopWithStreamTimeoutRecovery } from './turnStreamTimeoutRecovery.js'
import { resolveToolImplementationRevisions, warmBuiltinToolRevision } from './toolImplementationRevision.js'

export function checkpointStateForFailedRetry(state, { manualRetry = false } = {}) {
  if (!state || typeof state !== 'object') return state || null
  const restored = state.final ? { ...state, final: null } : { ...state }
  return manualRetry ? resetManualRetryVerificationBudget(restored) : restored
}

async function loadTurnExecutionRecovery(runtime, input) {
  const { deps } = runtime
  const { userId, sessionId, turnId, content, failedRetryActive, manualFailedRetryActive,
    failedRetryStartCheckpoint, resumeContext } = input
  const scope = { userId, sessionId, turnId }
  const effectiveTurnStartedAt = Number.isFinite(Number(input.turnStartedAt))
    ? Math.max(0, Number(input.turnStartedAt))
    : deps.now()
  const storedCheckpoint = storedCheckpointEvent(await deps.runtimeCore.checkpoint.load(scope))
  const checkpoint = storedCheckpoint || await latestLegacyCheckpoint(deps.replayEvents, scope)
  const resolved = checkpointStateForResolution(checkpoint?.payload?.state, resumeContext)
  // The user's retry opens a fresh window from the original failure only.
  // Reopening the same retry after committed progress keeps its spent budget,
  // completed checks, and final checkpoint, rather than starting it again.
  const atFailedRetryStart = failedRetryActive
    && (failedRetryStartCheckpoint == null || checkpoint?.sequence === failedRetryStartCheckpoint)
  const retryState = atFailedRetryStart
    ? checkpointStateForFailedRetry(resolved, { manualRetry: manualFailedRetryActive })
    : resolved
  let fileAccessStatus
  try { fileAccessStatus = deps.readFileAccessStatus({ userId }) }
  catch { fileAccessStatus = null }
  const restoredCheckpointState = retryState
    && Object.hasOwn(retryState, 'directoryAuthorizationResolution')
    ? {
        ...retryState,
        directoryAuthorizationResolution: filterAuthorizedDirectoryResolutions(
          retryState.directoryAuthorizationResolution,
          fileAccessStatus?.grants,
        ),
      }
    : retryState
  const steeringOwnerId = String(deps.runtimeCore.lease.ownerId || '').trim() || null
  const steeringScope = { ...scope, ownerId: steeringOwnerId }
  if (steeringOwnerId) {
    const appliedSteeringIds = Array.isArray(checkpoint?.payload?.state?.appliedSteeringIds)
      ? checkpoint.payload.state.appliedSteeringIds
      : []
    await deps.acknowledgeAppliedSteering({
      ...steeringScope, steeringIds: appliedSteeringIds, now: deps.now(),
    })
    await deps.releaseStaleSteering({ ...steeringScope, now: deps.now() })
  }
  const pendingRecoveryAttempt = await recoveryAttemptAfterCheckpoint(
    deps.replayEvents,
    scope,
    checkpoint,
  )
  const storedMessages = (await deps.readMessages({
    userId, sessionId, limit: 500, recent: true,
  }))
    .filter((message) => !isTemporaryTurnEvidence(message, turnId))
    .filter((message) => !(message?.id === `${turnId}:assistant`
      && message?.modelContext?.paused === true))
    .filter((message) => !(message?.modelContext?.liveSteering === true
      && message?.modelContext?.turnId === turnId))
    .map((message) => message.id === `${turnId}:user`
      ? { ...message, content }
      : message)
  const currentUserMessage = storedMessages.find((message) => message.id === `${turnId}:user`)
  const previousUserPrompt = (await deps.readPreviousUserMessage({
    userId, sessionId, messageId: `${turnId}:user`,
  }))?.content || ''
  const managedAttachments = Array.isArray(currentUserMessage?.modelContext?.attachments)
    ? currentUserMessage.modelContext.attachments
    : []
  return {
    scope, effectiveTurnStartedAt, checkpoint, restoredCheckpointState,
    fileAccessStatus, steeringOwnerId, steeringScope, pendingRecoveryAttempt,
    storedMessages, currentUserMessage, previousUserPrompt, managedAttachments,
  }
}

function assembleTurnPromptMessages(promptMessages, historyMessages, recovery, resumeContext) {
  let stablePrefixEnd = 0
  while (
    stablePrefixEnd < promptMessages.length
    && promptMessages[stablePrefixEnd]?.role === 'system'
    && promptMessages[stablePrefixEnd]?.__gugoPromptStability === 'stable'
  ) {
    stablePrefixEnd += 1
  }
  const hasPriorHistory = historyMessages.length > 1 && historyMessages.at(-1)?.role === 'user'
  const trailingPromptBlocks = promptMessages.slice(stablePrefixEnd)
  const beforeHistoryBlocks = []
  const volatileTailBlocks = []
  for (const block of trailingPromptBlocks) {
    const text = typeof block?.content === 'string' ? block.content : ''
    if (block?.role === 'system' && text.startsWith('# Session Context') && text.includes('## Compacted Archive')) {
      beforeHistoryBlocks.push(block)
    } else {
      volatileTailBlocks.push(block)
    }
  }
  if (hasPriorHistory) {
    const deliverablesBlock = buildSessionDeliverablesContextBlock(recovery.storedMessages)
    if (deliverablesBlock) volatileTailBlocks.push(deliverablesBlock)
  }
  const baseMessages = hasPriorHistory && stablePrefixEnd > 0 && (beforeHistoryBlocks.length > 0 || volatileTailBlocks.length > 0)
    ? [
        ...promptMessages.slice(0, stablePrefixEnd),
        ...beforeHistoryBlocks,
        ...historyMessages.slice(0, -1),
        ...volatileTailBlocks,
        historyMessages.at(-1),
      ]
    : [...promptMessages, ...historyMessages]
  const earlyPausedResponse = !recovery.restoredCheckpointState
    && resumeContext?.resolution?.type === 'user_paused_resume'
    ? String(resumeContext.resolution.response || '').trim()
    : ''
  if (!earlyPausedResponse) return baseMessages
  return [
    ...baseMessages,
    {
      role: 'user',
      content: `[TURN_RESOLUTION:${resumeContext.pausedSequence ?? 0}] The user sent a new message after pausing: ${JSON.stringify(earlyPausedResponse)}. Read this latest user message carefully and decide the next step — continue with adjustments, change direction, or answer directly. Newer user direction takes precedence over prior plans.`,
    },
  ]
}

async function prepareTurnPromptAndTools(runtime, input, recovery, configuredApprovalMode, signal) {
  const { deps, executionToolContextRuntime } = runtime
  const { userId, sessionId, turnId, content, agentId, skillIds, skillDefinitions } = input
  const restoredSnapshot = normalizePromptContextSnapshot(
    recovery.restoredCheckpointState?.promptContextSnapshot,
  )
  let canaryAssignment = restoredSnapshot?.canaryAssignment || null
  let promptContext = {
    messages: [],
    effectiveAgentId: restoredSnapshot?.effectiveAgentId || agentId,
    skillIds: restoredSnapshot?.skillIds || skillIds,
    memoryIds: restoredSnapshot?.memoryIds || [],
    pluginPromptBlockIds: restoredSnapshot?.pluginPromptBlockIds || [],
    compactionArchiveId: null,
    compactionBoundary: null,
    canaryAssignment,
    compilerDiagnostics: compilerReuse(restoredSnapshot ? 'checkpoint_reuse' : 'turn_preparation'),
  }
  if (!restoredSnapshot) {
    try {
      canaryAssignment = await deps.resolveCanaryAssignment({
        userId, sessionId, turnId, env: deps.env, now: deps.now(),
      })
    } catch (error) {
      try { logWarn('evolution.canary.resolve', error, recovery.scope) } catch { /* optional */ }
    }
    try {
      // Optional semantic memory recall. Both calls are best-effort and only
      // active when embeddings are explicitly configured; a failure degrades to
      // the lexical path instead of blocking the turn.
      let memoryQueryVector = null
      if (typeof deps.prepareMemoryQueryVector === 'function') {
        try {
          memoryQueryVector = await deps.prepareMemoryQueryVector({ query: content, env: deps.env, signal })
        } catch { memoryQueryVector = null }
      }
      const includeSkillCatalog = !isToolFreeResponseRequest(content)
        && input.toolsConfig?.load_skill !== false
      promptContext = await deps.preparePromptContext({
        userId, agentId, skillIds, skillDefinitions, sessionId,
        recentMessages: recovery.storedMessages,
        includeRecentTranscript: false,
        includeSkillCatalog,
        query: content,
        memoryQueryVector,
        signal,
        canaryAssignment,
        env: deps.env,
      }) || promptContext
      if (typeof deps.indexMemoryEmbeddings === 'function') {
        try {
          const indexing = deps.indexMemoryEmbeddings({ userId,
            agentId: promptContext.effectiveAgentId || agentId || null, env: deps.env, signal })
          if (indexing && typeof indexing.catch === 'function') indexing.catch(() => {})
        } catch { /* optional memory indexing cannot fail the task */ }
      }
    } catch (error) {
      if (String(error?.code || '').trim() !== 'TURN_PROMPT_RUNTIME_NOT_CONFIGURED') {
        logWarn('turn.optional_prompt_context', error, recovery.scope)
      }
      canaryAssignment = null
    }
  }
  const promptContextSnapshot = restoredSnapshot || normalizePromptContextSnapshot({
    effectiveAgentId: promptContext.effectiveAgentId || agentId,
    skillIds: promptContext.skillIds,
    memoryIds: promptContext.memoryIds,
    pluginPromptBlockIds: promptContext.pluginPromptBlockIds,
    canaryAssignment: canaryAssignment || promptContext.canaryAssignment,
  })
  const selected = selectStoredMessagesAfterCompaction(
    recovery.storedMessages,
    promptContext.compactionBoundary,
  )
  const promptStoredMessages = recovery.currentUserMessage
    && !selected.some((message) => message?.id === recovery.currentUserMessage.id)
    ? [...selected, recovery.currentUserMessage]
    : selected
  const historyMessages = expandStoredMessages(promptStoredMessages)
  const promptMessages = Array.isArray(promptContext.messages) ? promptContext.messages : []
  const messages = assembleTurnPromptMessages(promptMessages, historyMessages, recovery, input.resumeContext)
  const toolResolutionMessages = Array.isArray(recovery.restoredCheckpointState?.messages)
    ? recovery.restoredCheckpointState.messages
    : messages
  const attachmentIdsForFirstModelRequest = selectAttachmentIdsForModelRequest(messages, {
    currentAttachmentIds: recovery.managedAttachments.map((attachment) => attachment.id),
    prompt: content,
  })
  const toolContext = await executionToolContextRuntime.resolve({
    userId,
    content,
    modelMode: input.modelMode,
    toolsConfig: input.toolsConfig,
    intentMode: input.intentMode,
    approvalMode: input.approvalMode,
    configuredApprovalMode,
    resumeResolution: input.resumeContext?.resolution,
    restoredCheckpointState: recovery.restoredCheckpointState,
    fileAccessStatus: recovery.fileAccessStatus,
    promptContextSkillIds: promptContextSnapshot?.skillIds || promptContext.skillIds,
    fallbackSkillIds: skillIds,
    toolResolutionMessages,
    baseToolSpecs: deps.toolSpecs,
    directoryAuthorizationToolSpecs: deps.directoryAuthorizationToolSpecs,
  })
  return {
    promptContext, promptContextSnapshot, canaryAssignment,
    historyMessages, messages, attachmentIdsForFirstModelRequest, toolContext,
  }
}

function createTurnExecutionState(runtime, input, recovery, prepared) {
  const restored = recovery.restoredCheckpointState
  const state = {
    startupStage: restored || recovery.pendingRecoveryAttempt ? null : 'environment',
    checkpointMessages: checkpointMessagesForTurn(restored, { content: input.content }),
    baselineToolCallIds: new Set(),
    checkpointArtifactIds: normalizeArtifactIds(restored?.artifactIds),
    checkpointDeliveryArtifactIds: optionalDeliveryArtifactIds(restored),
    checkpointIterations: Math.max(0, Number(restored?.iterations) || 0),
    checkpointRecovery: restored?.recovery || null,
    latestCheckpointSequence: Number.isInteger(recovery.checkpoint?.sequence)
      ? recovery.checkpoint.sequence
      : null,
    requestDiagnostics: publicRequestDiagnostics(restored?.requestDiagnostics),
    latestModelUsage: normalizeModelUsage(restored?.latestModelUsage),
    turnModelUsage: normalizeModelUsage(restored?.turnModelUsage)
      || normalizeModelUsage(restored?.latestModelUsage),
    latestEstimatedPromptTokens: normalizePromptTokenEstimate(restored?.latestEstimatedPromptTokens),
    streamedAssistantText: String(
      recovery.pendingRecoveryAttempt?.assistantText || restored?.retryAssistantText || '',
    ),
    confirmedStreamedAssistantText: String(
      recovery.pendingRecoveryAttempt?.assistantText || restored?.retryAssistantText || '',
    ),
    reasoningTrace: [],
    lastStreamEventSequence: 0,
  }
  state.publicTimeline = createTurnPublicTimeline({ userId: input.userId, sessionId: input.sessionId, turnId: input.turnId },
    restored, state.streamedAssistantText)
  if (!state.streamedAssistantText && state.publicTimeline) {
    state.streamedAssistantText = state.publicTimeline.text
    state.confirmedStreamedAssistantText = state.publicTimeline.text
  }
  const recordCanaryTerminal = (
    terminalState,
    errorCode = null,
    completedAt = runtime.deps.now(),
    evaluationOutput = '',
  ) => runtime.canaryOutcomeRuntime({
    canaryAssignment: prepared.canaryAssignment,
    userId: input.userId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    effectiveTurnStartedAt: recovery.effectiveTurnStartedAt,
    turnModelUsage: state.turnModelUsage,
    latestModelUsage: state.latestModelUsage,
    modelProviderId: input.modelProviderId,
    modelName: input.modelName,
    modelConfigRevision: input.modelConfigRevision,
    evaluationInput: input.content,
    terminalState,
    errorCode,
    completedAt,
    evaluationOutput,
  })
  const readTerminalState = () => ({
    ...state,
    effectiveTurnStartedAt: recovery.effectiveTurnStartedAt,
    promptContextSnapshot: prepared.promptContextSnapshot,
    promptContext: prepared.promptContext,
    historyMessages: prepared.historyMessages,
    agentId: input.agentId,
    failedRetryActive: input.failedRetryActive,
    manualFailedRetryActive: input.manualFailedRetryActive,
    bindBackgroundModel: (callModel) => input.modelRuntimeEnv && input.modelName && input.modelProviderId
      ? createBoundBackgroundModelCaller({
          callModel,
          env: input.modelRuntimeEnv,
          modelName: input.modelName,
          providerId: input.modelProviderId,
          usageOwnerId: input.userId,
        })
      : ({ messages, signal }) => callModel({
          messages, signal, userId: input.userId,
          ...(input.modelName ? { modelName: input.modelName } : {}),
          ...(input.modelProviderId ? { modelProviderId: input.modelProviderId } : {}),
        }),
  })
  return { state, recordCanaryTerminal, readTerminalState }
}

async function executePreparedTurn(runtime, input, recovery, prepared, signal) {
  const { deps, terminalOutcomeRuntime, runTurnLoopExecution } = runtime
  const execution = createTurnExecutionState(runtime, input, recovery, prepared)
  const evidence = createTurnTerminalEvidenceRuntime({
    scope: recovery.scope,
    emitter: input.emitter,
    executionLease: input.executionLease,
    now: deps.now,
    writeMessage: deps.writeMessage,
    writeRecoveryFailure: deps.writeRecoveryFailure,
    commitTurnBoundary: deps.commitTurnBoundary,
    recordCanaryTerminal: execution.recordCanaryTerminal,
    readState: execution.readTerminalState,
    replayEvents: deps.replayEvents,
  })
  let contextWindow, actionProfile, nativeWebSearchObservation
  try {
    contextWindow = await deps.getContextWindow({
      signal, onActionProfile: profile => { actionProfile = profile },
      onNativeWebSearch: capability => { nativeWebSearchObservation = capability },
      // Bound environments suppress provider re-resolution, but discovery
      // must still be scoped to the owner and exact binding generation.
      catalogUserId: input.userId,
      catalogProviderId: input.modelProviderId,
      modelConfigRevision: input.modelConfigRevision,
      userId: input.modelRuntimeEnv ? null : input.userId,
      modelName: input.modelName || undefined,
      modelProviderId: input.modelRuntimeEnv ? undefined : (input.modelProviderId || undefined),
      env: input.modelRuntimeEnv || deps.env,
    })
  } catch (error) {
    logWarn('turn.context_window_discovery', error, recovery.scope)
  }
  try {
    if (deps.resolveToolImplementationRevisions === resolveToolImplementationRevisions) {
      await warmBuiltinToolRevision()
    }
    const fileAccess = prepared.toolContext.modelToolFileAccessStatus ?? recovery.fileAccessStatus
    const runtimePlugins = deps.readRuntimePlugins()
    let runtimePluginStates
    try {
      runtimePluginStates = deps.readRuntimePluginStates({ verifyActiveReleases: true })
    } catch (error) {
      if (recovery.restoredCheckpointState
        && String(error?.code || '').trim() === 'PLUGIN_RELEASE_CORRUPT') {
        error.retryable = false
        error.unsafeToReplay = true
      }
      throw error
    }
    const environmentInput = {
      modelName: input.modelName,
      modelProviderId: input.modelProviderId,
      modelConfigRevision: input.modelConfigRevision,
      modelMode: prepared.toolContext.normalizedModelMode,
      policy: deps.readRuntimePolicyProvenance(),
      toolsConfig: prepared.toolContext.effectiveToolsConfig,
      toolSpecs: prepared.toolContext.resolvedToolSpecs,
      toolImplementations: deps.resolveToolImplementationRevisions({
        userId: input.userId,
        toolSpecs: prepared.toolContext.resolvedToolSpecs,
      }),
      fileAccess,
      runtimePlugins,
      runtimePluginStates,
    }
    const observed = createTurnExecutionEnvironmentSnapshot({
      ...environmentInput,
      approvalMode: prepared.toolContext.currentApprovalMode,
    })
    const effective = createTurnExecutionEnvironmentSnapshot({
      ...environmentInput,
      approvalMode: prepared.toolContext.effectiveApprovalMode,
    })
    if (recovery.restoredCheckpointState) {
      const options = {
        directoryAuthorization: input.resumeContext?.resolution,
        privateDraftRestart: input.privateDraftRestart === true && input.manualFailedRetryActive === true
          && recovery.checkpoint?.sequence === input.failedRetryStartCheckpoint,
      }
      assertTurnExecutionEnvironmentCompatible(
        recovery.restoredCheckpointState.executionEnvironment,
        observed,
        options,
      )
      assertTurnExecutionEnvironmentCompatible(
        recovery.restoredCheckpointState.executionEnvironment,
        effective,
        options,
      )
    }
    const result = await runLoopWithStreamTimeoutRecovery({
      runOnce: ({ restoredCheckpointState, messages, pendingRecoveryAttempt }) => runTurnLoopExecution({
        ...input,
        scope: recovery.scope,
        signal,
        contextWindow,
        nativeWebSearchObservation,
        ...(actionProfile ? { actionProfile } : {}),
        attachmentIdsForFirstModelRequest: prepared.attachmentIdsForFirstModelRequest,
        pendingRecoveryAttempt,
        promptContextSnapshot: prepared.promptContextSnapshot,
        promptContext: prepared.promptContext,
        previousUserPrompt: recovery.previousUserPrompt,
        managedAttachments: recovery.managedAttachments,
        messages,
        steeringOwnerId: recovery.steeringOwnerId,
        steeringScope: recovery.steeringScope,
        restoredCheckpointState,
        effectiveExecutionEnvironment: effective,
        state: execution.state,
        ...prepared.toolContext,
      }),
      loadCheckpoint: () => deps.runtimeCore.checkpoint.load(recovery.scope),
      emitter: input.emitter,
      signal,
      state: execution.state,
      initialRestoredCheckpointState: recovery.restoredCheckpointState,
      initialMessages: prepared.messages,
      initialPendingRecoveryAttempt: recovery.pendingRecoveryAttempt,
      modelName: input.modelName,
      maxAttempts: deps.autoRecoverModelStreamTimeouts,
      retryBaseDelayMs: deps.autoRecoverModelStreamRetryDelayMs,
    })
    execution.state.startupStage = null
    await terminalOutcomeRuntime.settleResult({
      scope: recovery.scope,
      signal,
      result,
      state: execution.readTerminalState(),
      evidence,
      recordCanaryTerminal: execution.recordCanaryTerminal,
    })
  } catch (error) {
    await terminalOutcomeRuntime.settleError({
      scope: recovery.scope,
      signal,
      error,
      state: execution.readTerminalState(),
      evidence,
      recordCanaryTerminal: execution.recordCanaryTerminal,
    })
  }
}

export function createTurnExecutionRuntime({
  deps,
  executionToolContextRuntime,
  canaryOutcomeRuntime,
  terminalOutcomeRuntime,
}) {
  const runtime = {
    deps,
    executionToolContextRuntime,
    canaryOutcomeRuntime,
    terminalOutcomeRuntime,
    runTurnLoopExecution: createTurnLoopExecutionRuntime({ deps }),
  }
  return async function executeTurn(input, signal) {
    const scope = { userId: input.userId, sessionId: input.sessionId, turnId: input.turnId }
    if (signal.aborted) {
      await terminalOutcomeRuntime.cancelBeforeExecution({
        scope,
        signal,
        emitter: input.emitter,
        executionLease: input.executionLease,
        turnStartedAt: input.turnStartedAt,
      })
      return
    }
    const recovery = await loadTurnExecutionRecovery(runtime, input)
    // Preserve the unscoped observed mode for recovery drift checks. A narrower
    // executable scope must never rewrite a conflicting stored environment.
    const configuredApprovalMode = String(deps.readApprovalMode({ userId: input.userId }) || '').trim()
    const checkpointMode = normalizeTurnApprovalMode(recovery.restoredCheckpointState?.approvalMode)
    const permissionMode = checkpointMode || normalizeTurnApprovalMode(input.approvalMode)
      || (PERMISSION_MODES.includes(configuredApprovalMode) ? configuredApprovalMode : null)
    const run = async () => {
      try { recovery.fileAccessStatus = deps.readFileAccessStatus({ userId: input.userId }) }
      catch { recovery.fileAccessStatus = null }
      const prepared = await prepareTurnPromptAndTools(runtime, input, recovery, configuredApprovalMode, signal)
      await executePreparedTurn(runtime, input, recovery, prepared, signal)
    }
    // Older injected runLoop hosts use off/unattended/all as deployment queue
    // modes. Keep that contract without treating them as user permission grants.
    if (!permissionMode || typeof deps.runWithApprovalMode !== 'function') return run()
    await deps.runWithApprovalMode({
      ...scope,
      permissionMode,
      checkpointMode,
      restored: recovery.restoredCheckpointState?.turnPermissionContext || null,
      resuming: Boolean(recovery.checkpoint),
    }, run)
  }
}
