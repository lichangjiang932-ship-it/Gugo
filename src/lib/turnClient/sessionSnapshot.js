import { acceptanceReportFields } from '../../../shared/acceptanceReport.js'
import { normalizeModelUsage } from '../../../shared/modelUsage.js'
import { publicRequestDiagnostics } from '../../../shared/publicRequestDiagnostics.js'
import { modelAuthoredTurnEvidenceText } from '../../../shared/turnEvidenceText.js'
import { normalizePublicTurnTimeline } from '../../../shared/publicTurnTimeline.js'
import { removeVerifiedLocalFilesFromRetained } from '../localFileReferences.js'
import { DEFAULT_SNAPSHOT_PAGE_SIZE, DEFAULT_SNAPSHOT_REVISION_ATTEMPTS } from './turnTransport.js'
import { fetchServerSessionSnapshotPages, fetchSnapshotWindow } from './sessionSnapshotFetch.js'
import {
  finiteTimestamp,
  importedToolTrace,
  nonNegativeInteger,
  parseToolResult,
  snapshotLastSequence,
  toolCallsFromContext,
} from './sessionSnapshotToolTrace.js'

function optionalContextArtifactIds(context, key) {
  if (!context || typeof context !== 'object' || !Object.hasOwn(context, key)) return undefined
  return [...new Set((Array.isArray(context[key]) ? context[key] : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean))]
}

function recoveredArtifactUrl(value) {
  const url = String(value || '').trim()
  return url.startsWith('/api/artifacts/') ? url : ''
}

function normalizeRecoveredToolArtifact(value, toolCallId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const id = String(value.id || value.artifactId || '').trim()
  const filename = String(value.filename || '').trim().split(/[\\/]/).pop() || ''
  const url = recoveredArtifactUrl(value.url || value.downloadUrl)
  if (!id || !filename || !url) return null
  return {
    id,
    filename,
    url,
    toolCallId: String(toolCallId || ''),
    ...(value.title ? { title: String(value.title) } : {}),
    ...(value.type ? { type: String(value.type) } : {}),
    ...(value.mimeType ? { mimeType: String(value.mimeType) } : {}),
  }
}

/**
 * Older snapshots did not always copy persisted artifacts onto the assistant
 * message. Recover only server-selected deliverables from successful, stored
 * tool results; assistant prose is never treated as artifact evidence.
 */
function recoverSelectedToolArtifacts(context, deliveryArtifactIds) {
  if (!Array.isArray(deliveryArtifactIds) || deliveryArtifactIds.length === 0) return []
  const selected = new Set(deliveryArtifactIds)
  const recovered = new Map()
  const toolTrace = Array.isArray(context?.toolTrace) ? context.toolTrace : []
  const declaredCallIds = new Set(toolTrace.flatMap((trace) => (
    trace?.role === 'assistant' && Array.isArray(trace.tool_calls)
      ? trace.tool_calls.map((call) => String(call?.id || '').trim()).filter(Boolean)
      : []
  )))
  for (const trace of toolTrace) {
    if (trace?.role !== 'tool') continue
    const toolCallId = String(trace.tool_call_id || '').trim()
    if (!toolCallId || !declaredCallIds.has(toolCallId)) continue
    const parsed = parseToolResult(trace.content)
    if (parsed?.ok !== true) continue
    const result = parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
      ? parsed.result
      : parsed
    const candidates = [
      ...(Array.isArray(result.artifacts) ? result.artifacts : []),
      ...(result.artifact && typeof result.artifact === 'object' ? [result.artifact] : []),
      ...(result.artifactId ? [{
        artifactId: result.artifactId,
        filename: result.filename,
        url: result.url || result.downloadUrl,
        title: result.title,
        type: result.type,
        mimeType: result.mimeType,
      }] : []),
    ]
    for (const candidate of candidates) {
      const artifact = normalizeRecoveredToolArtifact(candidate, toolCallId)
      if (artifact && selected.has(artifact.id) && !recovered.has(artifact.id)) {
        recovered.set(artifact.id, artifact)
      }
    }
  }
  return deliveryArtifactIds.map((id) => recovered.get(id)).filter(Boolean)
}

function optionalContextLocalFileReceipts(context, key, timestampKey) {
  if (!context || typeof context !== 'object' || !Object.hasOwn(context, key)) return undefined
  const seen = new Set()
  return (Array.isArray(context[key]) ? context[key] : [])
    .map((file) => {
      const id = String(file?.id || '').trim()
      const path = String(file?.path || '').trim()
      const filename = String(file?.filename || '').trim()
      if (!id || !path || !filename || seen.has(id)) return null
      seen.add(id)
      return {
        id,
        path,
        filename,
        ...(Number.isFinite(Number(file?.size)) ? { size: Math.max(0, Number(file.size)) } : {}),
        ...(Number.isFinite(Number(file?.[timestampKey]))
          ? { [timestampKey]: Math.max(0, Number(file[timestampKey])) }
          : {}),
        ...(Array.isArray(file?.relatedArtifactIds) && file.relatedArtifactIds.length > 0
          ? { relatedArtifactIds: [...new Set(file.relatedArtifactIds.map(String).filter(Boolean))] }
          : {}),
      }
    })
    .filter(Boolean)
}

function optionalContextVerifiedLocalFiles(context) {
  return optionalContextLocalFileReceipts(context, 'verifiedLocalFiles', 'verifiedAt')
}

function optionalContextRetainedLocalFiles(context) {
  return optionalContextLocalFileReceipts(context, 'retainedLocalFiles', 'retainedAt')
}

function optionalContextReferencedLocalFiles(context) {
  return optionalContextLocalFileReceipts(context, 'referencedLocalFiles', 'referencedAt')
}

function modelAuthoredEvidenceText(message, failure, state) {
  // Older servers persisted their localized fallback error as assistant
  // content when no model text existed. Keep that durable row intact, but do
  // not reclassify the fallback as model-authored partial output on reload.
  return modelAuthoredTurnEvidenceText({
    content: message?.content,
    failureMessage: failure?.message,
    state,
  })
}

function stableSnapshotFailure(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const failure = { ...value }
  for (const field of ['message', 'hint', 'reason']) delete failure[field]
  if (failure.error && typeof failure.error === 'object' && !Array.isArray(failure.error)) {
    failure.error = stableSnapshotFailure(failure.error)
  } else if (Object.hasOwn(failure, 'error')) {
    delete failure.error
  }
  if (failure.cause && typeof failure.cause === 'object' && !Array.isArray(failure.cause)) {
    failure.cause = stableSnapshotFailure(failure.cause)
  } else if (Object.hasOwn(failure, 'cause')) {
    delete failure.cause
  }
  if (failure.recovery && typeof failure.recovery === 'object' && !Array.isArray(failure.recovery)) {
    const recovery = { ...failure.recovery }
    for (const field of ['message', 'hint', 'reason', 'errorMessage']) delete recovery[field]
    if (recovery.error && typeof recovery.error === 'object' && !Array.isArray(recovery.error)) {
      recovery.error = stableSnapshotFailure(recovery.error)
    } else if (Object.hasOwn(recovery, 'error')) {
      delete recovery.error
    }
    if (recovery.cause && typeof recovery.cause === 'object' && !Array.isArray(recovery.cause)) {
      recovery.cause = stableSnapshotFailure(recovery.cause)
    } else if (Object.hasOwn(recovery, 'cause')) {
      delete recovery.cause
    }
    failure.recovery = recovery
  }
  return failure
}

function turnEvidenceMeta(message) {
  const context = message?.modelContext && typeof message.modelContext === 'object'
    ? message.modelContext
    : {}
  const state = context.turnEvidence === true ? String(context.evidenceState || '') : ''
  if (!['blocked', 'cancelled', 'failed', 'incomplete', 'interrupted'].includes(state)) return {}

  // Older evidence rows can carry the diagnosis directly on modelContext.
  const legacyIncomplete = (state === 'failed' || state === 'incomplete')
    && (context.incompleteReason || context.missingRequirements?.length || context.taskVerification?.checks?.length)
  const failure = stableSnapshotFailure(context.error) || (legacyIncomplete ? { code: 'TURN_INCOMPLETE' } : null)
  if (failure) {
    // Persisted legacy snapshots may contain server-authored/localized copy.
    // Keep only stable diagnostic codes in client state.
    for (const key of ['incompleteReason', 'nextAction']) {
      const value = String(context[key] || '').trim()
      if (value) failure[key] = value
    }
    if (Array.isArray(context.missingRequirements) && context.missingRequirements.length > 0) {
      failure.missingRequirements = context.missingRequirements
    }
    if (context.taskVerification && typeof context.taskVerification === 'object'
      && !Array.isArray(context.taskVerification)
      && Object.keys(context.taskVerification).length > 0) {
      failure.taskVerification = context.taskVerification
    }
    if (state === 'blocked' && typeof failure.manualRetryable !== 'boolean') {
      failure.manualRetryable = true
    }
  }
  const artifactIds = optionalContextArtifactIds(context, 'artifactIds')
  const iterations = Number.isInteger(context.iterations) && context.iterations >= 0
    ? context.iterations
    : undefined
  const deliveryArtifactIds = optionalContextArtifactIds(context, 'deliveryArtifactIds')
  const recovery = context.recovery && typeof context.recovery === 'object'
    && !Array.isArray(context.recovery)
    ? context.recovery
    : null
  const sideEffectUnknown = state === 'blocked'
    && recovery?.requiresUserVerification === true
    && ['side_effect_unknown', 'side_effect_outcome_unknown'].includes(recovery?.recoveryKind)
  const modelRequestUnknown = state === 'blocked'
    && recovery?.requiresUserVerification === true
    && recovery?.recoveryKind === 'model_request_outcome_unknown'
  const recoveryToolCallId = sideEffectUnknown && typeof recovery?.toolCallId === 'string'
    && recovery.toolCallId.length <= 256 && !/\s/u.test(recovery.toolCallId)
    && !Array.from(recovery.toolCallId).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    ? recovery.toolCallId
    : ''
  const recoveryModelRequestId = modelRequestUnknown
    ? String(recovery?.modelRequestId || '').trim().slice(0, 200)
    : ''

  return {
    ...(state === 'failed' || state === 'incomplete'
      ? {
          cancelled: false,
          failed: true,
          interrupted: false,
          paused: false,
          streaming: false,
          serverConnectionState: 'failed',
        }
      : state === 'cancelled'
        ? {
            cancelled: true,
            failed: false,
            interrupted: false,
            paused: false,
            streaming: false,
            serverConnectionState: 'cancelled',
          }
        : state === 'interrupted'
          ? {
              cancelled: false,
              failed: false,
              interrupted: true,
              paused: false,
              streaming: true,
              turnCompletedAt: null,
              latency: null,
              serverConnectionState: 'interrupted',
            }
            : {
              cancelled: false,
              failed: false,
              interrupted: false,
              paused: false,
              streaming: false,
              turnCompletedAt: null,
              latency: null,
              serverConnectionState: 'blocked',
              serverRecoveryBlocked: true,
              serverRecoveryKind: sideEffectUnknown
                ? 'side_effect_outcome_unknown'
                : modelRequestUnknown ? 'model_request_outcome_unknown' : null,
              serverRecoveryToolCallId: recoveryToolCallId || null,
              ...(recoveryModelRequestId ? { serverRecoveryModelRequestId: recoveryModelRequestId } : {}),
              serverRecoveryActionPath: modelRequestUnknown
                && recovery?.recoveryAction?.kind === 'open_settings'
                && recovery?.recoveryAction?.path === '/settings?tab=recovery'
                ? '/settings?tab=recovery'
                : null,
            }),
    serverFailure: failure,
    serverPartialText: modelAuthoredEvidenceText(message, context.error, state),
    ...(artifactIds !== undefined && artifactIds.length > 0 ? { serverArtifactIds: artifactIds } : {}),
    ...(deliveryArtifactIds !== undefined && deliveryArtifactIds.length > 0
      ? { serverDeliveryArtifactIds: deliveryArtifactIds }
      : {}),
    ...(iterations !== undefined ? { serverIterations: iterations } : {}),
  }
}

function pausedTurnMeta(message) {
  const context = message?.modelContext && typeof message.modelContext === 'object'
    ? message.modelContext
    : {}
  if (context.paused !== true) return {}

  const rawClarification = context.clarification
  const clarification = rawClarification
    && typeof rawClarification === 'object'
    && !Array.isArray(rawClarification)
    ? { ...rawClarification }
    : typeof rawClarification === 'string' && rawClarification.trim()
      ? {
          question: rawClarification.trim(),
          reason_code: 'clarification_required',
          blocker_kind: 'missing_info',
        }
      : null
  const pausedSequence = Number(context.pausedSequence ?? context.paused_sequence)

  return {
    cancelled: false,
    failed: false,
    interrupted: false,
    paused: true,
    serverConnectionState: 'paused',
    serverClarification: clarification,
    directoryAuthorizationPending: false,
    serverResumeResolution: null,
    ...(Number.isInteger(pausedSequence) && pausedSequence >= 0
      ? { serverLastSequence: pausedSequence }
      : {}),
  }
}

function activeTurnRecoveryStub(rawMessages) {
  const assistantTurnIds = new Set()
  let latestCanonicalUser = null
  let latestTimestamp = 0

  for (const message of rawMessages) {
    latestTimestamp = Math.max(
      latestTimestamp,
      Number(message?.updatedAt ?? message?.createdAt) || 0,
    )
    const turnId = String(message?.modelContext?.turnId || '').trim()
    if (!turnId) continue
    if (message.role === 'assistant') {
      assistantTurnIds.add(turnId)
      continue
    }
    if (message.role === 'user' && String(message.id || '') === `${turnId}:user`) {
      latestCanonicalUser = { message, turnId }
    }
  }

  if (!latestCanonicalUser || assistantTurnIds.has(latestCanonicalUser.turnId)
    || latestCanonicalUser.message.modelContext?.turnRecoverySuppressed === true) return null
  const { message, turnId } = latestCanonicalUser
  return {
    id: `${turnId}:assistant`,
    role: 'assistant',
    content: '',
    timestamp: latestTimestamp || Number(message.updatedAt ?? message.createdAt) || 0,
    meta: {
      serverTurnId: turnId,
      serverLastSequence: -1,
      serverRecoveryStub: true,
      streaming: true,
    },
  }
}

function snapshotArtifacts(message) {
  const serverDeliveryArtifactIds = message.role === 'assistant'
    ? optionalContextArtifactIds(message?.modelContext, 'deliveryArtifactIds')
    : undefined
  const serverArtifactIds = message.role === 'assistant'
    ? optionalContextArtifactIds(message?.modelContext, 'artifactIds')
    : undefined
  const persistedArtifacts = message.role === 'assistant' && Array.isArray(message?.artifacts)
    ? message.artifacts.filter((artifact) => artifact?.id && artifact?.url && artifact?.filename)
    : []
  const serverArtifacts = persistedArtifacts.length > 0
    ? persistedArtifacts
    : recoverSelectedToolArtifacts(message?.modelContext, serverDeliveryArtifactIds)
  const hasAuthoritativeArtifactCollection = message.role === 'assistant'
    && (serverArtifactIds !== undefined || Object.hasOwn(message, 'artifacts'))
  const verifiedLocalFiles = message.role === 'assistant'
    ? optionalContextVerifiedLocalFiles(message?.modelContext)
    : undefined
  const retainedLocalFiles = message.role === 'assistant'
    ? removeVerifiedLocalFilesFromRetained(
        optionalContextRetainedLocalFiles(message?.modelContext),
        verifiedLocalFiles,
      )
    : undefined
  const referencedLocalFiles = message.role === 'assistant'
    ? optionalContextReferencedLocalFiles(message?.modelContext)
    : undefined
  return {
    ...(hasAuthoritativeArtifactCollection || serverArtifacts.length
      ? { serverArtifacts }
      : {}),
    ...(serverArtifactIds !== undefined ? { serverArtifactIds } : {}),
    ...(serverDeliveryArtifactIds !== undefined ? { serverDeliveryArtifactIds } : {}),
    ...(verifiedLocalFiles !== undefined ? { verifiedLocalFiles } : {}),
    ...(retainedLocalFiles !== undefined ? { retainedLocalFiles } : {}),
    ...(referencedLocalFiles !== undefined ? { referencedLocalFiles } : {}),
    ...acceptanceReportFields(message.modelContext?.acceptanceReport),
  }
}

export function normalizeServerSessionSnapshot(snapshot, { window = false, earlier = false } = {}) {
  if (!snapshot || (!window && snapshot.complete !== true)) return null
  const activeTurnId = String(snapshot.activeTurnId || '').trim()
  const rawMessages = Array.isArray(snapshot.messages) ? snapshot.messages : []
  const resultRows = new Map()
  const legacyTurnStartedAt = new Map()
  rawMessages.forEach((message, index) => {
    if (message?.role === 'user') {
      const turnId = String(message?.modelContext?.turnId || '').trim()
      const createdAt = finiteTimestamp(message?.createdAt)
      if (turnId && createdAt !== null) legacyTurnStartedAt.set(turnId, createdAt)
    }
    if (message?.role !== 'tool') return
    const callId = String(
      message?.modelContext?.toolCallId || message?.tool_call_id || message?.toolCallId || '',
    ).trim()
    if (!callId) return
    const entries = resultRows.get(callId) || []
    entries.push({ index, message })
    resultRows.set(callId, entries)
  })
  const consumedRows = new Set()
  const messages = normalizeSnapshotRows(rawMessages, activeTurnId, resultRows, consumedRows, legacyTurnStartedAt)
  const recoveryStub = earlier ? null : activeTurnRecoveryStub(rawMessages)
  if (recoveryStub && !messages.some((message) => message.id === recoveryStub.id)) {
    messages.push(recoveryStub)
  }
  return {
    ...snapshot,
    messages,
  }
}

function normalizeSnapshotRows(rawMessages, activeTurnId, resultRows, consumedRows, legacyTurnStartedAt) {
  return rawMessages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => message.role === 'user' || message.role === 'assistant')
    .map(({ message, index: messageIndex }) => {
      const steeringClientRequestId = message.role === 'user'
        ? String(
            message?.modelContext?.steeringClientRequestId
              || message?.modelContext?.clientRequestId
              || '',
          ).trim()
        : ''
      const explicitTrace = Array.isArray(message?.modelContext?.toolTrace)
        ? message.modelContext.toolTrace.map((entry) => ({ ...entry }))
        : []
      const toolTrace = message.role === 'assistant' && explicitTrace.length === 0
        ? importedToolTrace(message, messageIndex, resultRows, consumedRows)
        : explicitTrace
      const toolCalls = message.role === 'assistant'
        ? toolCallsFromContext({ toolTrace })
        : []
      const publicTimeline = message.role === 'assistant' && message.modelContext?.turnId
        ? normalizePublicTurnTimeline(message.modelContext?.publicTimeline, {
            turnId: message.modelContext?.turnId, canonicalText: message.content,
          }) : null

      const modelUsage = message.role === 'assistant'
        ? normalizeModelUsage(message?.modelContext?.usage)
        : null
      const turnModelUsage = message.role === 'assistant'
        ? normalizeModelUsage(message?.modelContext?.turnModelUsage)
        : null
      const estimatedPromptTokens = message.role === 'assistant'
        ? nonNegativeInteger(message?.modelContext?.estimatedPromptTokens)
        : null
      const assistantTurnId = message.role === 'assistant'
        ? String(message?.modelContext?.turnId || '').trim()
        : ''
      const evidenceState = message.role === 'assistant'
        && message?.modelContext?.turnEvidence === true
        ? String(message.modelContext.evidenceState || '')
        : ''
      const interrupted = evidenceState === 'interrupted'
      const serverLastSequence = message.role === 'assistant'
        ? snapshotLastSequence(message?.modelContext)
        : null
      const storedTurnStartedAt = message.role === 'assistant'
        ? finiteTimestamp(message?.modelContext?.turnStartedAt)
        : null
      const turnStartedAt = storedTurnStartedAt
        ?? (assistantTurnId ? legacyTurnStartedAt.get(assistantTurnId) ?? null : null)
      const storedTurnCompletedAt = message.role === 'assistant'
        ? finiteTimestamp(message?.modelContext?.turnCompletedAt)
        : null
      const turnCompletedAt = interrupted
        ? null
        : storedTurnCompletedAt
          ?? (message.role === 'assistant' ? finiteTimestamp(message?.createdAt) : null)
      const storedLatency = message.role === 'assistant'
        ? finiteTimestamp(message?.modelContext?.latency)
        : null
      const latency = storedLatency ?? (
        turnStartedAt !== null && turnCompletedAt !== null
          ? Math.max(0, turnCompletedAt - turnStartedAt)
          : null
      )
      const storedAttachments = message?.attachments ?? message?.modelContext?.attachments
      const attachments = message.role === 'user' && Array.isArray(storedAttachments)
        ? storedAttachments.filter((attachment) => attachment?.id).map((attachment) => ({
            id: String(attachment.id),
            name: String(attachment.name || 'attachment').split(/[\\/]/).pop(),
            mimeType: String(attachment.mimeType || 'application/octet-stream'),
            size: Math.max(0, Number(attachment.size) || 0),
            sha256: String(attachment.sha256 || ''),
            downloadUrl: String(attachment.downloadUrl || ''),
          }))
        : []
      return {
        id: message.id || (steeringClientRequestId ? `steer:${steeringClientRequestId}` : undefined),
        role: message.role,
        content: message.content,
        timestamp: message.createdAt,
        ...(attachments.length ? { attachments } : {}),
        ...(steeringClientRequestId ? {
          meta: {
            steering: true,
            steeringClientRequestId,
            serverTurnId: message.modelContext?.turnId || null,
            serverAuthoritative: true,
          },
        } : {}),
        ...(message.role === 'assistant' ? {
          meta: {
            serverTurnId: message.modelContext?.turnId || null,
            streaming: false,
            ...(Object.hasOwn(message.modelContext || {}, 'agentId') ? { agentId: message.modelContext.agentId } : {}),
            serverAuthoritative: true,
            toolCalls,
            ...publicRequestDiagnostics(message.modelContext),
            ...(publicTimeline ? { publicTimeline } : {}),
            ...(toolTrace.length ? { toolTrace } : {}),
            ...snapshotArtifacts(message),
            ...(modelUsage ? {
              modelUsage,
              actualPromptTokens: modelUsage.promptTokens,
            } : {}),
            ...(turnModelUsage ? { turnModelUsage } : {}),
            ...(estimatedPromptTokens !== null
              ? { serverEstimatedPromptTokens: estimatedPromptTokens }
              : {}),
            ...(turnStartedAt !== null ? { turnStartedAt } : {}),
            ...(turnCompletedAt !== null ? { turnCompletedAt } : {}),
            ...(latency !== null ? { latency } : {}),
            ...(serverLastSequence !== null
              ? { serverLastSequence }
              : interrupted ? { serverLastSequence: -1 } : {}),
            ...turnEvidenceMeta(message),
            ...pausedTurnMeta(message),
            ...(activeTurnId && assistantTurnId === activeTurnId ? {
              streaming: true,
              paused: false,
              failed: false,
              cancelled: false,
              interrupted: false,
              serverConnectionState: 'reconnecting',
              turnCompletedAt: null,
              latency: null,
            } : {}),
          },
        } : {}),
      }
    })
}

export function fetchServerSessionWindow(options) {
  return fetchSnapshotWindow(options, normalizeServerSessionSnapshot)
}

export async function fetchServerSessionSnapshot({
  sessionId,
  signal,
  isCurrent,
  fetchImpl = fetch,
  pageSize = DEFAULT_SNAPSHOT_PAGE_SIZE,
  revisionAttempts = DEFAULT_SNAPSHOT_REVISION_ATTEMPTS,
}) {
  return fetchServerSessionSnapshotPages({
    sessionId,
    signal,
    isCurrent,
    fetchImpl,
    pageSize,
    revisionAttempts,
  }, normalizeServerSessionSnapshot)
}
