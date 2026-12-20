import { reportedModelName } from '../../shared/reportedModel.js'
import { normalizeModelPhaseProgress } from '../../shared/modelPhaseProgress.js'
import { normalizeModelUsage } from '../../shared/modelUsage.js'
import { compilerReuse, promptCompilerDiagnosticsSchema } from '../../shared/promptCompilerDiagnostics.js'
import { publicRequestDiagnostics } from '../../shared/publicRequestDiagnostics.js'
import { modelContextUsageSchema } from '../../shared/modelContextUsage.js'
import {
  checkpointMessagesForTurn,
} from './turnRecoveryProjection.js'
import {
  normalizeArtifactIds,
  optionalDeliveryArtifactIds,
  sameArtifactIds,
} from './turnTerminalProjection.js'
import {
  addTurnModelUsage,
  normalizePromptTokenEstimate,
} from './turnModelUsageProjection.js'
import { createChatOnlyToolExecutionError } from './turnModelRequestRuntime.js'
import { TurnEngineError } from './turnResolutionRuntime.js'
import { normalizeTurnOptionalId } from './turnStartRuntime.js'
import { abortError, normalizePositiveInteger } from './turnEnginePolicy.js'
import { getTurnPermissionContextSnapshot } from './turnPermissionContext.js'
import { optionalContextDiagnostics, optionalWireDiagnostics, requireContextDiagnosticDurability } from './loop/runtimeContextDiagnostics.js'
import { copyPublicTimelineCheckpoint, recordPublicToolAnchor, updateTurnPublicText } from './turnPublicTimeline.js'
import { resolveEnvLoopPolicyMode } from '../utils/endpointProfile.js'
import { resolveNativeWebSearch } from '../utils/nativeWebSearch.js'

const ATOMIC_CHECKPOINT_UNSUPPORTED_CODE = 'TURN_ATOMIC_CHECKPOINT_UNSUPPORTED'
const ATOMIC_CHECKPOINT_COMMIT_MISMATCH_CODE = 'TURN_ATOMIC_CHECKPOINT_COMMIT_MISMATCH'

function resolveTurnLoopPolicyMode({ modelRuntimeEnv, env, modelName }) {
  return resolveEnvLoopPolicyMode({ env: modelRuntimeEnv || env || {}, modelName })
}

function createModelRequestReconciler({
  deps,
  scope,
  modelName,
  modelProviderId,
  modelConfigRevision,
  modelRuntimeEnv,
}) {
  return async (invocation) => {
    const manualResolution = typeof deps.readModelRequestResolution === 'function'
      ? await deps.readModelRequestResolution({ ...scope, invocation })
      : null
    if (manualResolution) return manualResolution
    if (typeof deps.reconcileModelRequest !== 'function') return null
    return deps.reconcileModelRequest({
      invocation,
      modelName,
      modelProviderId,
      modelConfigRevision,
      env: modelRuntimeEnv || deps.env,
    })
  }
}

function createCheckpointWriter({
  deps,
  scope,
  nativeWebSearch,
  content,
  effectiveApprovalMode,
  normalizedModelMode,
  effectiveExecutionEnvironment,
  promptContextSnapshot,
  emitter,
  executionLease,
  state,
}) {
  let writeChain = Promise.resolve()
  return (checkpoint) => {
    const run = async () => {
      if (!deps.supportsAtomicCheckpointState) {
        const error = new TurnEngineError(
          ATOMIC_CHECKPOINT_UNSUPPORTED_CODE,
          'The configured turn event adapter does not support atomic checkpoint state commits.',
          503,
        )
        error.retryable = false
        error.unsafeToReplay = true
        throw error
      }
      state.checkpointMessages = checkpointMessagesForTurn(checkpoint, {
        content,
        fallback: state.checkpointMessages,
      })
      const checkpointState = {
        ...checkpoint,
        nativeWebSearch,
        approvalMode: effectiveApprovalMode,
        turnPermissionContext: getTurnPermissionContextSnapshot(scope),
        modelMode: normalizedModelMode,
        executionEnvironment: effectiveExecutionEnvironment,
        promptContextSnapshot,
        turnMessages: state.checkpointMessages,
        // Host-produced display evidence overrides any loop/plugin checkpoint field.
        publicTimeline: copyPublicTimelineCheckpoint(state.publicTimeline, scope),
        requestDiagnostics: publicRequestDiagnostics(state.requestDiagnostics),
        ...(state.latestModelUsage ? { latestModelUsage: state.latestModelUsage } : {}),
        ...(state.turnModelUsage ? { turnModelUsage: state.turnModelUsage } : {}),
        ...(state.latestEstimatedPromptTokens !== null
          ? { latestEstimatedPromptTokens: state.latestEstimatedPromptTokens }
          : {}),
      }
      const nextCheckpointArtifactIds = normalizeArtifactIds(
        checkpointState?.artifactIds ?? state.checkpointArtifactIds,
      )
      const artifactCollectionChanged = !sameArtifactIds(
        state.checkpointArtifactIds,
        nextCheckpointArtifactIds,
      )
      state.checkpointArtifactIds = nextCheckpointArtifactIds
      state.checkpointDeliveryArtifactIds = optionalDeliveryArtifactIds(
        checkpointState,
        artifactCollectionChanged ? [] : state.checkpointDeliveryArtifactIds,
      )
      state.checkpointIterations = Math.max(
        0,
        Number(checkpointState?.iterations) || state.checkpointIterations,
      )
      state.checkpointRecovery = checkpointState?.recovery || state.checkpointRecovery
      const checkpointEvent = await emitter('turn.checkpoint', {
        storage: 'turn_checkpoints',
        checkpointVersion: 1,
        iterations: state.checkpointIterations,
        toolCallCount: Array.isArray(checkpointState?.toolCalls) ? checkpointState.toolCalls.length : 0,
      }, {
        checkpointState,
        commitEvent: typeof deps.commitTurnCheckpoint === 'function'
          ? ({ event, checkpointState: durableState }) => deps.commitTurnCheckpoint({
              userId: scope.userId,
              event,
              checkpointState: durableState,
              executionLease,
            })
          : null,
      })
      const saved = typeof deps.runtimeCore.checkpoint.loadMeta === 'function'
        ? await deps.runtimeCore.checkpoint.loadMeta(scope)
        : await deps.runtimeCore.checkpoint.load(scope)
      if (saved?.eventSequence !== checkpointEvent.sequence) {
        const error = new TurnEngineError(
          ATOMIC_CHECKPOINT_COMMIT_MISMATCH_CODE,
          'The turn event adapter acknowledged a checkpoint event without atomically committing its state.',
          503,
        )
        error.retryable = false
        error.unsafeToReplay = true
        error.eventSequence = checkpointEvent.sequence
        throw error
      }
      const hasPersistedState = Object.hasOwn(saved || {}, 'hasState')
        ? saved.hasState === true
        : Boolean(saved?.state)
      if (!hasPersistedState) {
        const error = new TurnEngineError(
          'TURN_CHECKPOINT_PERSISTENCE_FAILED',
          'Failed to persist turn checkpoint',
          503,
        )
        error.retryable = true
        throw error
      }
      state.latestCheckpointSequence = checkpointEvent.sequence
      return true
    }
    const next = writeChain.then(run, run)
    writeChain = next.catch(() => {})
    return next
  }
}

const MAX_REASONING_TRACE_CHARS = 32_000

function appendReasoningTraceEntry(state, { text, iteration }) {
  const chunk = String(text || '')
  if (!chunk || !state) return
  if (!Array.isArray(state.reasoningTrace)) state.reasoningTrace = []
  const currentChars = state.reasoningTrace.reduce((sum, entry) => sum + String(entry?.text || '').length, 0)
  if (currentChars >= MAX_REASONING_TRACE_CHARS) return
  const bounded = chunk.slice(0, MAX_REASONING_TRACE_CHARS - currentChars)
  const iter = Number.isInteger(iteration) && iteration >= 0 ? iteration : 0
  const last = state.reasoningTrace.at(-1)
  const toolCountBefore = Array.isArray(state.publicTimeline?.toolAnchors)
    ? state.publicTimeline.toolAnchors.length
    : 0
  if (last && last.iteration === iter && last.toolCountBefore === toolCountBefore) {
    last.text += bounded
    return
  }
  state.reasoningTrace.push({ iteration: iter, text: bounded, toolCountBefore })
}

function toolFailure(result) {
  if (result?.ok !== false) return null
  return {
    code: String(result.code || 'tool_execution_failed'),
    message: String(result.error || 'Tool execution failed.'),
    retryable: result.retryable === true,
    ...(Number.isInteger(result.status) ? { status: result.status } : {}),
    ...(result.hint ? { hint: String(result.hint) } : {}),
    ...(Number.isInteger(result.attempts) ? { attempts: result.attempts } : {}),
  }
}

function createTurnLoopEventCallbacks({ emitter, state, memoryDiagnostics = null, mentionDiagnostics = null, compilerDiagnostics = null }) {
  let memoryReported = false
  let compilerReported = false
  return {
    onModelPhase: requireContextDiagnosticDurability(async ({ phase, iteration, usage, modelName, reportedModel, error, contextDiagnostics, wireDiagnostics, modelSource, modelRequestId, physicalAttempt, contextUsage, budgetSummary, ...progress }) => {
      state.startupStage = null
      if (phase === 'started' || phase === 'completed') {
        state.confirmedStreamedAssistantText = state.streamedAssistantText
      }
      const normalizedUsage = phase === 'completed' ? normalizeModelUsage(usage) : null
      if (normalizedUsage) {
        state.latestModelUsage = normalizedUsage
        state.turnModelUsage = addTurnModelUsage(state.turnModelUsage, normalizedUsage)
      }
      const diagnostics = contextDiagnostics ? optionalContextDiagnostics({ ...contextDiagnostics,
        ...(memoryDiagnostics && !memoryReported ? { memory: memoryDiagnostics } : {}),
        ...(mentionDiagnostics && !memoryReported ? { mentions: mentionDiagnostics } : {}) }) : null
      const wire = wireDiagnostics ? optionalWireDiagnostics(wireDiagnostics) : null
      if (diagnostics) state.requestDiagnostics = { modelContextDiagnostics: diagnostics }
      if (wire) state.requestDiagnostics = { ...state.requestDiagnostics, modelWireDiagnostics: wire }
      const contextObservation = modelContextUsageSchema.safeParse(contextUsage)
      if (contextObservation.success) state.requestDiagnostics = { ...state.requestDiagnostics, modelContextUsage: contextObservation.data }
      const compiler = promptCompilerDiagnosticsSchema.safeParse(compilerReported ? compilerReuse('turn_reuse') : compilerDiagnostics)
      if (diagnostics && compiler.success) state.requestDiagnostics.modelCompilerDiagnostics = compiler.data
      await emitter('model.phase', {
        phase, iteration, usage: normalizedUsage || usage, modelName, error,
        ...(phase === 'completed' && reportedModelName(reportedModel) ? { reportedModel } : {}),
        ...(diagnostics ? { contextDiagnostics: diagnostics, ...(compiler.success ? { compilerDiagnostics: compiler.data } : {}) } : {}),
        ...(wire ? { wireDiagnostics: wire } : {}),
        ...(wire && budgetSummary ? { budgetSummary } : {}),
        ...(modelRequestId ? { modelRequestId } : {}),
        ...(physicalAttempt ? { physicalAttempt } : {}),
        ...(modelSource ? { modelSource } : {}),
        ...(contextObservation.success ? { contextUsage: contextObservation.data } : {}),
        ...normalizeModelPhaseProgress(progress),
      })
      if (diagnostics && memoryDiagnostics) memoryReported = true
      if (diagnostics) compilerReported = true
    }),
    onModelDelta: async ({ text, iteration, modelName }) => {
      state.streamedAssistantText += String(text || '')
      updateTurnPublicText(state, state.streamedAssistantText)
      const event = await emitter('assistant.delta', { text, iteration, modelName })
      if (Number.isInteger(event?.sequence)) state.lastStreamEventSequence = event.sequence
    },
    onReasoningDelta: async ({ text, iteration, modelName }) => {
      appendReasoningTraceEntry(state, { text, iteration })
      const event = await emitter('reasoning.delta', { text, iteration, modelName })
      if (Number.isInteger(event?.sequence)) state.lastStreamEventSequence = event.sequence
    },
    onProgress: async ({
      completed, total, iteration, filesChanged, additions, deletions, phase, nextAction, openSteps, pendingChecks, repairStrategy,
    } = {}) => emitter('turn.progress', {
      ...(completed !== undefined ? { completed } : {}),
      ...(total !== undefined ? { total } : {}),
      ...(iteration !== undefined ? { iteration } : {}),
      ...(filesChanged !== undefined ? { filesChanged } : {}),
      ...(additions !== undefined ? { additions } : {}),
      ...(deletions !== undefined ? { deletions } : {}),
      ...(phase !== undefined ? { phase } : {}),
      ...(nextAction !== undefined ? { nextAction } : {}),
      ...(openSteps !== undefined ? { openSteps } : {}),
      ...(pendingChecks !== undefined ? { pendingChecks } : {}),
      ...(repairStrategy !== undefined ? { repairStrategy } : {}),
    }),
    onToolCall: async (call) => {
      state.startupStage = null
      const textOffset = state.streamedAssistantText.length
      const event = await emitter('tool.call', { toolCallId: call.id, name: call.name, args: call.args })
      recordPublicToolAnchor(state, call, textOffset)
      return event
    },
    onToolStarted: async (call) => {
      const textOffset = state.streamedAssistantText.length
      const event = await emitter('tool.started', {
        toolCallId: call.id, name: call.name, args: call.args, outputReplay: 'live_only',
      })
      recordPublicToolAnchor(state, call, textOffset)
      return event
    },
    onToolCompleted: async (outcome) => {
      const textOffset = state.streamedAssistantText.length
      const event = await emitter('tool.completed', {
        toolCallId: outcome.call.id, name: outcome.call.name,
        args: outcome.executionArgs ?? outcome.call.args, result: outcome.result,
        error: toolFailure(outcome.result), artifactId: outcome.artifactId || null,
        artifacts: Array.isArray(outcome.artifacts) ? outcome.artifacts : [],
      })
      recordPublicToolAnchor(state, outcome.call, textOffset)
      return event
    },
    onApprovalPending: async (approval) => emitter('approval.required', {
      approvalId: approval.id, toolName: approval.toolName, args: approval.args,
      risk: approval.risk, metadataSource: approval.metadataSource,
      reason: approval.reason, expiresAt: approval.expiresAt,
    }),
    onApprovalResolved: async (decision) => emitter('approval.resolved', {
      approvalId: decision.approvalId || null,
      proceed: !!decision.proceed,
      edited: !!decision.edited,
      args: decision.args ?? null,
      reason: decision.reason || null,
    }),
  }
}

function createTurnSteeringOptions({ deps, scope, steeringOwnerId, steeringScope }) {
  if (!steeringOwnerId) {
    return {
      claimSteering: null,
      acknowledgeSteering: null,
      releaseSteering: null,
      beforeFinalCompletion: null,
    }
  }
  return {
    claimSteering: async () => deps.claimSteering({ ...steeringScope, now: deps.now() }),
    acknowledgeSteering: async (leaseId) => deps.acknowledgeSteering({
      ...steeringScope, leaseId, now: deps.now(),
    }),
    releaseSteering: async (leaseId) => deps.releaseSteering({
      ...steeringScope, leaseId, now: deps.now(),
    }),
    beforeFinalCompletion: async () => {
      const decision = await deps.runtimeCore.lease.closeSteeringInbox(scope)
      if (!decision?.closed && decision?.reason !== 'pending') {
        throw abortError('TURN_LEASE_LOST', 'Turn execution lease was lost before completion')
      }
      return decision
    },
  }
}

function restoreAttemptPublicText(state, attempt) {
  state.streamedAssistantText = String(attempt?.assistantText || '')
  state.confirmedStreamedAssistantText = state.streamedAssistantText
  updateTurnPublicText(state, state.streamedAssistantText)
}

function createTurnModelRunner(deps, {
  scope, emitter, state, modelName, modelProviderId, modelRuntimeEnv, locale,
  normalizedModelMode, modelConfigRevision, contextWindow,
  attachmentIdsForFirstModelRequest, pendingRecoveryAttempt,
}) {
  const runModel = deps.modelRequestRunnerFactory({
    runModel: deps.runModel,
    prepareAttachments: deps.prepareAttachments,
    publishActivity: deps.publishActivity,
    emitEvent: emitter,
    userId: scope.userId,
    sessionId: scope.sessionId,
    turnId: scope.turnId,
    locale,
    modelName,
    modelProviderId,
    modelRuntimeEnv,
    modelMode: normalizedModelMode,
    modelConfigRevision,
    onBudgetUsage: usage => {
      const normalized = normalizeModelUsage(usage)
      if (normalized) {
        state.latestModelUsage = normalized
        state.turnModelUsage = addTurnModelUsage(state.turnModelUsage, normalized)
      }
    },
    streamSnapshot: () => ({
      assistantText: state.streamedAssistantText || '',
      checkpointSequence: state.latestCheckpointSequence ?? null,
      previousStreamSequence: state.lastStreamEventSequence ?? 0,
    }),
    env: deps.env,
    contextWindow,
    firstRequestAttachmentIds: attachmentIdsForFirstModelRequest,
    pendingRecoveryAttempt,
    onRecoveryAttempt: attempt => restoreAttemptPublicText(state, attempt),
    onPromptTokenEstimate: value => {
      state.latestEstimatedPromptTokens = normalizePromptTokenEstimate(value)
    },
    now: deps.now,
  })
  if (typeof runModel !== 'function') {
    throw new TypeError('modelRequestRunnerFactory must return a runModel function')
  }
  return runModel
}

export function createTurnLoopExecutionRuntime({ deps }) {
  return async function runTurnLoopExecution({
    scope,
    turnStartedAt,
    signal,
    content,
    displayContent,
    locale,
    modelName,
    modelProviderId,
    modelConfigRevision,
    modelRuntimeEnv,
    normalizedModelMode,
    contextWindow, actionProfile, nativeWebSearchObservation,
    attachmentIdsForFirstModelRequest,
    pendingRecoveryAttempt,
    effectiveIntentMode,
    resolvedToolSpecs,
    deferredToolSpecs = resolvedToolSpecs,
    effectiveToolsConfig,
    toolResolutionDecision,
    activeSkillId,
    effectiveSkillIds,
    skillDefinitions,
    promptContextSnapshot,
    promptContext,
    agentId,
    previousUserPrompt,
    managedAttachments,
    messages,
    chatOnlyMode,
    effectiveApprovalMode,
    steeringOwnerId,
    steeringScope,
    restoredCheckpointState,
    effectiveExecutionEnvironment,
    emitter,
    executionLease,
    state,
  }) {
    const { userId, sessionId, turnId } = scope
    const nativeWebSearch = resolveNativeWebSearch({ ...scope, modelName, modelProviderId, modelConfigRevision },
      nativeWebSearchObservation, restoredCheckpointState?.nativeWebSearch)
    const runTurnModelRequest = createTurnModelRunner(deps, {
      scope, emitter, state, modelName, modelProviderId, modelRuntimeEnv, locale,
      normalizedModelMode, modelConfigRevision, contextWindow,
      attachmentIdsForFirstModelRequest, pendingRecoveryAttempt,
    })
    const reconcileModelRequest = createModelRequestReconciler({
      deps,
      scope,
      modelName,
      modelProviderId,
      modelConfigRevision,
      modelRuntimeEnv,
    })
    const saveCheckpoint = createCheckpointWriter({
      deps,
      scope,
      nativeWebSearch,
      content,
      effectiveApprovalMode,
      normalizedModelMode,
      effectiveExecutionEnvironment,
      promptContextSnapshot,
      emitter,
      executionLease,
      state,
    })
    const eventCallbacks = createTurnLoopEventCallbacks({ emitter, state,
      memoryDiagnostics: promptContext?.memoryDiagnostics || null, mentionDiagnostics: promptContext?.mentionDiagnostics || null, compilerDiagnostics: promptContext?.compilerDiagnostics || null })
    const steeringOptions = createTurnSteeringOptions({
      deps, scope, steeringOwnerId, steeringScope,
    })
    const resolvedLoopPolicyMode = resolveTurnLoopPolicyMode({
      modelRuntimeEnv,
      env: deps.env,
      modelName,
    })
    if (state.startupStage === 'environment') state.startupStage = 'loop'
    return deps.runLoop({
      ...(resolvedLoopPolicyMode ? { loopPolicyMode: resolvedLoopPolicyMode } : {}),
      job: {
        id: turnId,
        turnStartedAt,
        userId,
        sessionId,
        ...(actionProfile ? { actionProfile } : {}),
        ...(nativeWebSearch ? { nativeWebSearch } : {}),
        modelName: String(modelName || '').trim() || null,
        modelProviderId: normalizeTurnOptionalId(modelProviderId),
        modelConfigRevision: normalizePositiveInteger(modelConfigRevision),
        modelMode: normalizedModelMode,
        agentId: promptContextSnapshot?.effectiveAgentId
          || promptContext.effectiveAgentId
          || agentId
          || null,
        skillIds: effectiveSkillIds,
        skillDefinitions,
        origin: 'chat',
        locale,
        prompt: content,
        userPrompt: displayContent || content,
        previousUserPrompt,
        title: content.slice(0, 120),
        managedAttachments,
        hasManagedAttachments: managedAttachments.length > 0,
      },
      step: { id: turnId, kind: 'chat' },
      messages,
      contextWindow,
      intentMode: effectiveIntentMode,
      signal,
      toolSpecs: resolvedToolSpecs,
      toolsConfig: effectiveToolsConfig,
      fallbackToolSpecs: deferredToolSpecs,
      toolResolutionDecision,
      skillId: activeSkillId,
      executeTool: chatOnlyMode
        ? async () => { throw createChatOnlyToolExecutionError() }
        : deps.executeTool,
      approvalOrigin: 'chat',
      approvalSessionId: sessionId,
      approvalMode: effectiveApprovalMode,
      ...steeringOptions,
      loadCheckpoint: async () => restoredCheckpointState || null,
      reconcileModelRequest,
      saveCheckpoint,
      runModel: runTurnModelRequest,
      ...eventCallbacks,
    })
  }
}
