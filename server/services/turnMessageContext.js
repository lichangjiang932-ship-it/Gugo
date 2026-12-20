import { normalizeModelUsage } from '../../shared/modelUsage.js'
import { publicRequestDiagnostics } from '../../shared/publicRequestDiagnostics.js'
import { modelAuthoredTurnEvidenceText } from '../../shared/turnEvidenceText.js'
import {
  canonicalLocalPath,
  extractReferencedLocalFiles,
  extractRetainedLocalFiles,
  extractVerifiedLocalFiles,
  normalizedReferencedLocalFiles,
  normalizedRetainedLocalFiles,
  normalizedVerifiedLocalFiles,
  recoverLegacyVerifiedLocalFiles,
} from './turnMessageLocalFileEvidence.js'
import {
  TURN_TOOL_CONTEXT_LIMITS,
  MAX_SESSION_TOOL_CONTEXT_CHARS,
  collectToolCallIds,
  extractTurnToolTrace,
  jsonLength,
  normalizeCall,
  resolveStoredMessagesAfterCompaction,
  selectStoredMessagesAfterCompaction,
  splitStoredToolTrace,
  storedMessageSourceId,
  tagStoredMessageSource,
} from './turnMessageHistoryTrace.js'

export {
  TURN_TOOL_CONTEXT_LIMITS,
  collectToolCallIds,
  extractReferencedLocalFiles,
  extractRetainedLocalFiles,
  extractTurnToolTrace,
  extractVerifiedLocalFiles,
  recoverLegacyVerifiedLocalFiles,
  resolveStoredMessagesAfterCompaction,
  selectStoredMessagesAfterCompaction,
  storedMessageSourceId,
}

const MAX_MANAGED_ATTACHMENTS_PER_MESSAGE = 32
const MAX_HISTORICAL_ATTACHMENTS_PER_REQUEST = 4
const HISTORICAL_ATTACHMENT_REFERENCE_PATTERN = /(?:attachment:\/\/|(?:刚才|之前|上次|前面|同一|同一个|那个|那张|这张|这份|上一张|原来).{0,16}(?:附件|图片|图像|照片|截图|图表|文件|文档|pdf)|(?:附件|图片|图像|照片|截图|图表|文档|pdf).{0,16}(?:重新|再|继续).{0,8}(?:看|读|分析|检查|查看)|(?:same|previous|earlier|that|the\s+attached)\s+(?:attachment|image|photo|screenshot|diagram|file|document|pdf)|(?:re-?inspect|re-?read|look\s+again\s+at).{0,24}(?:attachment|image|photo|file|document|pdf))/i
function normalizeManagedAttachmentRefs(values) {
  const refs = []
  const seen = new Set()
  for (const value of Array.isArray(values) ? values : []) {
    const id = String(value?.id || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const ref = {
      id,
      name: String(value?.name || 'attachment').split(/[\\/]/).pop(),
      mimeType: String(value?.mimeType || 'application/octet-stream'),
      size: Math.max(0, Number(value?.size) || 0),
      sha256: String(value?.sha256 || ''),
      uri: String(value?.uri || `attachment://${id}`),
      downloadUrl: String(value?.downloadUrl || ''),
    }
    if (typeof value?.status === 'string') ref.status = value.status
    if (Object.hasOwn(value || {}, 'sessionId')) {
      ref.sessionId = value.sessionId === null ? null : String(value.sessionId || '')
    }
    if (Object.hasOwn(value || {}, 'messageId')) {
      ref.messageId = value.messageId === null ? null : String(value.messageId || '')
    }
    refs.push(ref)
    if (refs.length >= MAX_MANAGED_ATTACHMENTS_PER_MESSAGE) break
  }
  return refs
}

function hasCompleteAttachmentReceipt(attachment, sessionId) {
  const id = String(attachment?.id || '')
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/.test(id)
    && typeof attachment?.name === 'string'
    && attachment.name.length > 0
    && typeof attachment?.mimeType === 'string'
    && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(attachment.mimeType)
    && Number.isSafeInteger(attachment?.size)
    && attachment.size >= 0
    && /^[a-f0-9]{64}$/.test(String(attachment?.sha256 || ''))
    && attachment?.status === 'ready'
    && attachment?.sessionId === sessionId
    && Object.hasOwn(attachment, 'messageId')
    && attachment.uri === `attachment://${id}`
    && attachment.downloadUrl === `/api/attachments/${encodeURIComponent(id)}/content`
}

function frozenExpectedAttachmentReceipts(attachments) {
  return Object.freeze(attachments.map((attachment) => Object.freeze({
    id: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    size: attachment.size,
    sha256: attachment.sha256,
    status: attachment.status,
    sessionId: attachment.sessionId,
    messageId: attachment.messageId,
    uri: attachment.uri,
    downloadUrl: attachment.downloadUrl,
  })))
}

function normalizeAttachmentIds(values, limit = MAX_MANAGED_ATTACHMENTS_PER_MESSAGE) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value?.id || value || '').trim())
    .filter(Boolean))]
    .slice(0, limit)
}

function attachmentReferenceLine(attachment) {
  const name = String(attachment?.name || 'attachment').replace(/["\\\r\n]/g, '_')
  return `[GUGO_MANAGED_ATTACHMENT id="${attachment.id}" uri="${attachment.uri || `attachment://${attachment.id}`}" name="${name}" mime="${attachment.mimeType || 'application/octet-stream'}" size=${Math.max(0, Number(attachment.size) || 0)}]`
}

function contentWithAttachmentReferences(content, refs) {
  const text = textContent(content).trim()
  const references = normalizeManagedAttachmentRefs(refs).map(attachmentReferenceLine).join('\n')
  return [text, references].filter(Boolean).join('\n\n')
}

/**
 * New uploads are sent to the model once. Older binary attachments are only
 * revisited when the user's prompt explicitly refers back to them; ordinary
 * follow-up turns retain lightweight attachment:// references instead.
 */
export function selectAttachmentIdsForModelRequest(messages, {
  currentAttachmentIds = [],
  prompt = '',
  maxHistorical = MAX_HISTORICAL_ATTACHMENTS_PER_REQUEST,
} = {}) {
  const current = normalizeAttachmentIds(currentAttachmentIds)
  if (current.length) return current
  if (!HISTORICAL_ATTACHMENT_REFERENCE_PATTERN.test(String(prompt || ''))) return []

  const source = Array.isArray(messages) ? messages : []
  for (let index = source.length - 1; index >= 0; index -= 1) {
    if (source[index]?.role !== 'user') continue
    const refs = normalizeManagedAttachmentRefs(source[index]?.managedAttachments)
    if (!refs.length) continue
    return refs.slice(-Math.max(1, Math.floor(Number(maxHistorical) || 1))).map((attachment) => attachment.id)
  }
  return []
}

function textContent(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return String(value ?? '')
  return value
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

function historicalTurnEvidence(context) {
  if (context?.turnEvidence === true) return context
  const provenance = context?.forkSource
  return provenance && typeof provenance === 'object' && !Array.isArray(provenance)
    && provenance.turnEvidence === true ? provenance : null
}

function storedModelAuthoredContent(message, context) {
  const content = String(context?.modelContent ?? message?.content ?? '')

  const evidence = historicalTurnEvidence(context)
  const state = String(evidence?.evidenceState || '').trim()
  if (!['blocked', 'cancelled', 'failed', 'interrupted'].includes(state)) return content

  const failureValue = evidence?.error
  const failureMessage = typeof failureValue === 'object' && failureValue !== null
    ? String(failureValue.message || failureValue.error || '').trim()
    : String(failureValue || '').trim()
  return modelAuthoredTurnEvidenceText({ content, failureMessage, state })
}

function storedMessageToWire(message) {
  // System blocks are rebuilt by promptCompiler for every request. Replaying a
  // stored/imported system row would duplicate stale identity, skill, runtime,
  // or UI state and could elevate untrusted imported transcript text back to
  // system authority. Durable conversation facts remain in user/assistant and
  // paired tool messages.
  if (message?.role === 'system') return null
  const context = message.modelContext && typeof message.modelContext === 'object'
    ? message.modelContext
    : null
  const wire = {
    role: message.role,
    content: storedModelAuthoredContent(message, context),
  }
  const managedAttachments = message.role === 'user'
    ? normalizeManagedAttachmentRefs(context?.attachments)
    : []
  if (managedAttachments.length) wire.managedAttachments = managedAttachments
  if (message.role === 'assistant' && Array.isArray(context?.toolCalls)) {
    wire.tool_calls = context.toolCalls.map(normalizeCall).filter(Boolean)
  }
  if (message.role === 'tool') {
    if (context?.toolCallId) wire.tool_call_id = String(context.toolCallId)
    if (context?.name) wire.name = String(context.name)
  }
  return wire
}

function priorTurnFailureChecks(errorValue) {
  const checks = Array.isArray(errorValue?.taskVerification?.checks)
    ? errorValue.taskVerification.checks
    : []
  return checks
    .filter((check) => String(check?.status || '').trim().toLowerCase() !== 'passed')
    .slice(0, 6)
    .map((check) => ({
      name: String(check?.name || check?.label || check?.command || check?.commandScope || check?.kind || '').slice(0, 120),
      status: String(check?.status || 'failed').slice(0, 32),
      ...(check?.summary || check?.diagnostic ? { summary: String(check.summary || check.diagnostic).slice(0, 200) } : {}),
    }))
    .filter((check) => check.name)
}

function priorTurnOutcomeWire(message) {
  const context = message?.modelContext && typeof message.modelContext === 'object'
    ? message.modelContext
    : null
  const evidence = historicalTurnEvidence(context)
  const state = String(evidence?.evidenceState || '').trim()
  if (!['blocked', 'failed', 'interrupted'].includes(state)) return null
  const errorValue = evidence?.error
  const incompleteReason = String(errorValue?.incompleteReason || '').trim().slice(0, 96)
  const missingRequirements = Array.isArray(errorValue?.missingRequirements)
    ? [...new Set(errorValue.missingRequirements.map((item) => String(item || '').trim().slice(0, 96)).filter(Boolean))].slice(0, 8)
    : []
  const nextAction = String(errorValue?.nextAction || '').trim().slice(0, 80)
  const failedChecks = priorTurnFailureChecks(errorValue)
  const rawMessage = errorValue && typeof errorValue === 'object'
    ? String(errorValue.message || errorValue.error || '').slice(0, 1_000)
    : String(errorValue || '').slice(0, 1_000)
  const fallbackMessage = !rawMessage && (incompleteReason || missingRequirements.length > 0)
    ? [incompleteReason, missingRequirements.length > 0 ? `missing: ${missingRequirements.join(', ')}` : ''].filter(Boolean).join('; ')
    : rawMessage
  const error = errorValue && typeof errorValue === 'object'
    ? {
        code: String(errorValue.code || '').slice(0, 160),
        message: fallbackMessage,
        ...(incompleteReason ? { incompleteReason } : {}),
        ...(missingRequirements.length > 0 ? { missingRequirements } : {}),
        ...(nextAction ? { nextAction } : {}),
        ...(failedChecks.length > 0 ? { failedChecks } : {}),
      }
    : { message: fallbackMessage }
  const verifiedLocalFiles = normalizedVerifiedLocalFiles(context.verifiedLocalFiles)
    .map((file) => ({
      id: file.id,
      path: file.path,
      filename: file.filename,
      ...(Array.isArray(file.relatedArtifactIds)
        ? { relatedArtifactIds: file.relatedArtifactIds }
        : {}),
    }))
  const retainedLocalFiles = normalizedRetainedLocalFiles(context.retainedLocalFiles)
    .map((file) => ({
      id: file.id,
      path: file.path,
      filename: file.filename,
    }))
  const deliveryArtifactIds = [...new Set((Array.isArray(context.deliveryArtifactIds)
    ? context.deliveryArtifactIds
    : []).map(String).filter(Boolean))]
  return {
    role: 'system',
    content: [
      '[PRIOR TURN OUTCOME]',
      JSON.stringify({ state, error, verifiedLocalFiles, retainedLocalFiles, deliveryArtifactIds }),
      'This prior turn did not complete. A status answer must preserve that failure state and its concrete blocker. Do not claim that it completed or had no problem unless this current turn obtains new successful execution and verification evidence. Verified local files may be reused as continuation targets. Retained local files were written successfully but still require verification; they may be inspected or continued from, but must not be described as verified.',
    ].join('\n'),
  }
}

/**
 * Summarize already-verified or delivered files from earlier turns in the
 * session so follow-up requests ("make it a PPT", "link the files", "edit the
 * report") retain exact canonical paths even after tool traces roll off or
 * history is compacted.
 */
export function buildSessionDeliverablesContextBlock(storedMessages = [], { maxItems = 12 } = {}) {
  const entries = []
  const seenPaths = new Set()
  const list = Array.isArray(storedMessages) ? storedMessages : []
  for (let index = list.length - 1; index >= 0 && entries.length < maxItems; index -= 1) {
    const message = list[index]
    if (message?.role !== 'assistant') continue
    const context = message?.modelContext && typeof message.modelContext === 'object' ? message.modelContext : null
    if (!context) continue
    for (const file of normalizedVerifiedLocalFiles(context.verifiedLocalFiles)) {
      const key = canonicalLocalPath(file.path)
      if (!key || seenPaths.has(key)) continue
      seenPaths.add(key)
      entries.push(`- ${file.filename}: ${file.path} (verified)`)
      if (entries.length >= maxItems) break
    }
    for (const file of normalizedRetainedLocalFiles(context.retainedLocalFiles)) {
      if (entries.length >= maxItems) break
      const key = canonicalLocalPath(file.path)
      if (!key || seenPaths.has(key)) continue
      seenPaths.add(key)
      entries.push(`- ${file.filename}: ${file.path} (retained, verification pending)`)
    }
  }
  if (entries.length === 0) return null
  return {
    role: 'system',
    content: [
      '[SESSION DELIVERABLES]',
      'Files already produced in earlier turns of this session (newest first):',
      ...entries,
      'Reuse these exact paths when the user asks to inspect, update, convert, or link earlier outputs instead of guessing paths or recreating them from scratch unless requested.',
    ].join('\n'),
  }
}

/**
 * Materialize managed attachment references only for the provider request.
 * The tool loop and its checkpoints keep the original lightweight messages,
 * while the returned copy may contain extracted text or inline media.
 */
export async function materializeManagedAttachmentMessages(messages, {
  userId,
  sessionId,
  prepareAttachments,
  inlineAttachmentIds,
} = {}) {
  const requestedInlineIds = inlineAttachmentIds === undefined
    ? null
    : new Set(normalizeAttachmentIds(inlineAttachmentIds))
  const materialized = []
  for (const source of Array.isArray(messages) ? messages : []) {
    const { managedAttachments: rawRefs, ...wire } = source || {}
    const refs = normalizeManagedAttachmentRefs(rawRefs)
    if (wire.role !== 'user' || refs.length === 0) {
      materialized.push({ ...wire })
      continue
    }
    const selectedInlineRefs = requestedInlineIds === null
      ? refs
      : refs.filter((attachment) => requestedInlineIds.has(attachment.id))
    const inlineRefs = selectedInlineRefs.filter((attachment) => (
      hasCompleteAttachmentReceipt(attachment, sessionId)
    ))
    const inlineIds = new Set(inlineRefs.map((attachment) => attachment.id))
    const referenceRefs = refs.filter((attachment) => !inlineIds.has(attachment.id))
    if (inlineRefs.length === 0) {
      materialized.push({
        ...wire,
        content: contentWithAttachmentReferences(wire.content, refs),
      })
      continue
    }
    if (typeof prepareAttachments !== 'function') {
      throw new TypeError('prepareAttachments is required for managed attachment messages')
    }
    const prepared = await prepareAttachments({
      userId,
      sessionId,
      attachmentIds: inlineRefs.map((attachment) => attachment.id),
      expectedAttachments: frozenExpectedAttachmentReceipts(inlineRefs),
      text: contentWithAttachmentReferences(wire.content, referenceRefs),
    })
    materialized.push({
      ...wire,
      content: prepared?.content ?? wire.content,
    })
  }
  return materialized
}

export function expandStoredMessages(messages) {
  const traces = new Map()
  let retainedChars = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const trace = messages[index]?.modelContext?.toolTrace
    if (!Array.isArray(trace) || trace.length === 0) continue
    const { primary, readbacks } = splitStoredToolTrace(trace)
    const size = primary.length ? jsonLength(primary) : 0
    if (retainedChars + size > MAX_SESSION_TOOL_CONTEXT_CHARS) continue
    retainedChars += size
    traces.set(index, { primary, readbacks })
  }

  // Spend only the remaining session budget on automatic reads. Inserting
  // newest first preserves the original offsets, including adjacent batches.
  for (const { primary, readbacks } of traces.values()) {
    for (const { offset, messages: group } of readbacks) {
      const size = jsonLength(group)
      if (retainedChars + size > MAX_SESSION_TOOL_CONTEXT_CHARS) continue
      primary.splice(offset, 0, ...group)
      retainedChars += size
    }
  }

  const expanded = []
  messages.forEach((message, index) => {
    const trace = traces.get(index)
    if (trace) {
      expanded.push(...trace.primary.map((item) => (
        tagStoredMessageSource({ ...item }, message.id)
      )))
    }
    const priorOutcome = priorTurnOutcomeWire(message)
    if (priorOutcome) expanded.push(tagStoredMessageSource(priorOutcome, message.id))
    const wire = storedMessageToWire(message)
    if (wire) expanded.push(tagStoredMessageSource(wire, message.id))
  })
  return expanded
}

function normalizeReasoningTraceEntries(values) {
  if (!Array.isArray(values)) return []
  const result = []
  let totalChars = 0
  for (const entry of values) {
    const text = String(entry?.text || '')
    if (!text.trim()) continue
    if (totalChars >= 32_000) break
    const bounded = text.slice(0, 32_000 - totalChars)
    totalChars += bounded.length
    result.push({
      iteration: Number.isInteger(entry?.iteration) && entry.iteration >= 0 ? entry.iteration : 0,
      text: bounded,
      toolCountBefore: Number.isInteger(entry?.toolCountBefore) && entry.toolCountBefore >= 0
        ? entry.toolCountBefore
        : 0,
    })
  }
  return result
}

export function buildAssistantModelContext({
  turnId,
  checkpointMessages,
  baselineToolCallIds,
  userId = null,
  verifiedLocalFiles,
  retainedLocalFiles = [],
  referencedLocalFiles,
  assistantText = '',
  artifactIds = [],
  deliveryArtifactIds,
  iterations = 0,
  paused = false,
  pluginPromptBlockIds = [],
  compactionArchiveId = null,
  compactionRecovery = null,
  usage = null,
  turnModelUsage = null,
  agentId,
  requestDiagnostics = null,
  estimatedPromptTokens = null,
  turnStartedAt = null,
  turnCompletedAt = null,
  reasoningTrace = null,
} = {}) {
  const localFileReceipts = normalizedVerifiedLocalFiles(
    verifiedLocalFiles ?? extractVerifiedLocalFiles(checkpointMessages, {
      userId,
      baselineToolCallIds: baselineToolCallIds || new Set(),
      verifiedAt: turnCompletedAt || Date.now(),
    }),
  )
  const retainedFileReceipts = normalizedRetainedLocalFiles(retainedLocalFiles)
    .filter((retained) => !localFileReceipts.some((verified) => (
      canonicalLocalPath(verified.path) === canonicalLocalPath(retained.path)
    )))
  const occupiedPaths = new Set([
    ...localFileReceipts.map((file) => canonicalLocalPath(file.path)),
    ...retainedFileReceipts.map((file) => canonicalLocalPath(file.path)),
  ])
  const referencedFileReceipts = normalizedReferencedLocalFiles(
    referencedLocalFiles ?? extractReferencedLocalFiles(checkpointMessages, {
      userId,
      baselineToolCallIds: baselineToolCallIds || new Set(),
      assistantText,
    }),
  ).filter((referenced) => !occupiedPaths.has(canonicalLocalPath(referenced.path)))
  const normalizedUsage = normalizeModelUsage(usage)
  const normalizedTurnModelUsage = normalizeModelUsage(turnModelUsage)
  const normalizedEstimatedPromptTokens = (
    estimatedPromptTokens !== null
    && estimatedPromptTokens !== undefined
    && estimatedPromptTokens !== ''
    && typeof estimatedPromptTokens !== 'boolean'
    && Number.isFinite(Number(estimatedPromptTokens))
    && Number(estimatedPromptTokens) >= 0
  ) ? Math.floor(Number(estimatedPromptTokens)) : null
  const normalizedPluginPromptBlockIds = [...new Set(
    (Array.isArray(pluginPromptBlockIds) ? pluginPromptBlockIds : [])
      .map((value) => String(value || '').trim().slice(0, 160))
      .filter(Boolean),
  )].slice(0, 32)
  const normalizedStartedAt = Number.isFinite(Number(turnStartedAt))
    ? Math.max(0, Number(turnStartedAt))
    : null
  const normalizedCompletedAt = Number.isFinite(Number(turnCompletedAt))
    ? Math.max(0, Number(turnCompletedAt))
    : null
  const latency = normalizedStartedAt !== null && normalizedCompletedAt !== null
    ? Math.max(0, normalizedCompletedAt - normalizedStartedAt)
    : null
  const normalizedReasoningTrace = normalizeReasoningTraceEntries(reasoningTrace)
  return {
    version: 1,
    turnId: String(turnId || ''),
    toolTrace: extractTurnToolTrace(checkpointMessages, {
      excludedCallIds: baselineToolCallIds || new Set(),
    }),
    ...(normalizedReasoningTrace.length > 0 ? { reasoningTrace: normalizedReasoningTrace } : {}),
    // Presence is authoritative. Persist an explicit empty list for new turns
    // so restored clients never reinterpret an intentionally unverified write
    // through the legacy tool-trace compatibility path.
    verifiedLocalFiles: localFileReceipts,
    // A retained receipt is authorized and clickable, but explicitly does not
    // satisfy the independent verification gate.
    retainedLocalFiles: retainedFileReceipts,
    ...(referencedFileReceipts.length > 0
      ? { referencedLocalFiles: referencedFileReceipts }
      : {}),
    artifactIds: Array.isArray(artifactIds) ? artifactIds.map(String) : [],
    ...(Array.isArray(deliveryArtifactIds)
      ? { deliveryArtifactIds: deliveryArtifactIds.map(String) }
      : {}),
    iterations: Math.max(0, Number(iterations) || 0),
    paused: !!paused,
    ...(normalizedPluginPromptBlockIds.length
      ? { pluginPromptBlockIds: normalizedPluginPromptBlockIds }
      : {}),
    ...publicRequestDiagnostics(requestDiagnostics),
    ...(normalizedUsage ? { usage: normalizedUsage } : {}),
    ...(normalizedTurnModelUsage ? { turnModelUsage: normalizedTurnModelUsage } : {}),
    ...(agentId === null || typeof agentId === 'string' ? { agentId } : {}),
    ...(normalizedEstimatedPromptTokens !== null
      ? { estimatedPromptTokens: normalizedEstimatedPromptTokens }
      : {}),
    ...(normalizedStartedAt !== null ? { turnStartedAt: normalizedStartedAt } : {}),
    ...(normalizedCompletedAt !== null ? { turnCompletedAt: normalizedCompletedAt } : {}),
    ...(latency !== null ? { latency } : {}),
    ...(compactionArchiveId || compactionRecovery?.archiveId
      ? { compactionArchiveId: String(compactionArchiveId || compactionRecovery.archiveId) }
      : {}),
    ...(compactionRecovery?.firstKeptMessageId
      ? { compactionFirstKeptMessageId: String(compactionRecovery.firstKeptMessageId) }
      : {}),
    ...(compactionRecovery?.lastCompactedMessageId
      ? { compactionLastCompactedMessageId: String(compactionRecovery.lastCompactedMessageId) }
      : {}),
    ...(compactionRecovery?.compactCheckpointSource
      && typeof compactionRecovery.compactCheckpointSource === 'object'
      ? { compactCheckpointSource: compactionRecovery.compactCheckpointSource }
      : {}),
  }
}
