import {
  buildMessageArtifactPreview,
  buildServerArtifactReferences,
  normalizeArtifactLocalPath,
  resolveDeliveryArtifacts,
} from './artifactReferences.js'
import {
  buildReferencedLocalFileReferences,
  buildRetainedLocalFileReferences,
  buildVerifiedLocalFileReferences,
  mergeArtifactReferences,
} from './localFileReferences.js'

export const EMPTY_SESSION_ARTIFACT_REFERENCES = Object.freeze([])

function referenceCanonicalLocalPath(reference) {
  for (const field of ['path', 'fullPath', 'sourcePath', 'outputPath', 'localPath']) {
    const normalized = normalizeArtifactLocalPath(reference?.[field])
    if (normalized) return normalized
  }
  return ''
}

function supersededManagedArtifactIds(references) {
  const ids = new Set()
  for (const reference of references) {
    if (!reference?.verifiedLocalFile && !reference?.retainedLocalFile) continue
    const related = Array.isArray(reference.relatedArtifactIds) ? reference.relatedArtifactIds : []
    for (const id of related) {
      const safe = String(id || '').trim()
      if (safe) ids.add(safe)
    }
  }
  return ids
}

function deduplicateOrderedReferences(ordered) {
  const supersededIds = supersededManagedArtifactIds(ordered)
  const seenPaths = new Set()
  const seenUrls = new Set()
  const result = []
  for (const reference of ordered) {
    const url = String(reference?.url || '').trim()
    if (!url) continue
    const isLocalFile = reference?.verifiedLocalFile === true
      || reference?.retainedLocalFile === true
      || reference?.referencedLocalFile === true
    if (!isLocalFile && supersededIds.has(String(reference?.id || '').trim())) continue
    const localPath = referenceCanonicalLocalPath(reference)
    if (localPath && seenPaths.has(localPath)) continue
    if (seenUrls.has(url)) continue
    if (localPath) seenPaths.add(localPath)
    seenUrls.add(url)
    result.push(reference)
  }
  return result
}

/**
 * Combine current-turn and earlier-turn trusted references for inline Markdown
 * hyperlinks only. Verified/delivered files always take precedence over
 * read-only `referencedLocalFile` entries for the same canonical path, and
 * newer turns take precedence over older turns.
 */
export function mergeInlineArtifactReferences({
  currentReferences = [],
  priorReferences = [],
  referencedLocalFileReferences = [],
} = {}) {
  const current = Array.isArray(currentReferences) ? currentReferences : []
  const prior = Array.isArray(priorReferences) ? priorReferences : []
  const currentReferenced = Array.isArray(referencedLocalFileReferences) ? referencedLocalFileReferences : []
  if (prior.length === 0 && currentReferenced.length === 0) return current
  const priorDelivered = prior.filter((reference) => reference?.referencedLocalFile !== true)
  const priorReferenced = prior.filter((reference) => reference?.referencedLocalFile === true)
  return deduplicateOrderedReferences([
    ...current,
    ...priorDelivered,
    ...currentReferenced,
    ...priorReferenced,
  ])
}

function extractMessageInlineReferences(msg) {
  if (msg?.role !== 'assistant') return { delivered: [], referenced: [] }
  const isStreaming = msg.meta?.streaming === true
  const isSuspended = msg.meta?.interrupted === true || msg.meta?.paused === true
  const isFailed = msg.meta?.failed === true
  const canPresentManaged = !isStreaming && !isFailed && !isSuspended
  const canPresentLocal = !isStreaming || isSuspended || isFailed
  const deliveryArtifacts = canPresentManaged ? resolveDeliveryArtifacts(msg.meta) : []
  const preview = deliveryArtifacts.length > 0 ? buildMessageArtifactPreview(msg) : null
  const serverReferences = canPresentManaged
    ? buildServerArtifactReferences({
        artifacts: deliveryArtifacts,
        content: String(msg.meta?.artifactSource || msg.content || ''),
        messageId: msg.id,
        preview,
      }).map((reference) => ({ ...reference, sourceMessageId: msg.id }))
    : []
  const verifiedLocalFileReferences = canPresentLocal
    ? buildVerifiedLocalFileReferences({
        toolCalls: msg.meta?.toolCalls,
        verifiedLocalFiles: msg.meta?.verifiedLocalFiles,
        messageId: msg.id,
        turnId: msg.meta?.serverTurnId,
      })
    : []
  const retainedLocalFileReferences = canPresentLocal
    ? buildRetainedLocalFileReferences({
        toolCalls: msg.meta?.toolCalls,
        retainedLocalFiles: msg.meta?.retainedLocalFiles,
        messageId: msg.id,
        turnId: msg.meta?.serverTurnId,
      })
    : []
  const delivered = mergeArtifactReferences({
    serverReferences,
    verifiedLocalFileReferences,
    retainedLocalFileReferences,
  })
  const referenced = canPresentLocal
    ? buildReferencedLocalFileReferences({
        referencedLocalFiles: msg.meta?.referencedLocalFiles,
        messageId: msg.id,
        turnId: msg.meta?.serverTurnId,
      })
    : []
  return { delivered, referenced }
}

/**
 * Precompute the trusted references accumulated strictly before each message
 * index in a session so follow-up replies can resolve hyperlinks to files
 * created, edited, or inspected in earlier turns — even when older turns are
 * outside the windowed message slice.
 */
const messageExtractCache = new WeakMap()
const transitionCache = new WeakMap()

function cachedExtractMessageInlineReferences(msg) {
  if (!msg || typeof msg !== 'object') return extractMessageInlineReferences(msg)
  const hit = messageExtractCache.get(msg)
  if (hit) return hit
  const computed = extractMessageInlineReferences(msg)
  messageExtractCache.set(msg, computed)
  return computed
}

function advanceReferenceState(prevState, msg) {
  if (msg && typeof msg === 'object') {
    const byMsg = transitionCache.get(prevState)
    const cachedNext = byMsg?.get(msg)
    if (cachedNext) return cachedNext
  }
  const { delivered, referenced } = cachedExtractMessageInlineReferences(msg)
  const nextState = delivered.length === 0 && referenced.length === 0
    ? prevState
    : {
        deliveredNewestFirst: delivered.length > 0
          ? [...delivered, ...prevState.deliveredNewestFirst]
          : prevState.deliveredNewestFirst,
        referencedNewestFirst: referenced.length > 0
          ? [...referenced, ...prevState.referencedNewestFirst]
          : prevState.referencedNewestFirst,
        snapshot: null,
      }
  if (nextState !== prevState) {
    nextState.snapshot = Object.freeze(deduplicateOrderedReferences([
      ...nextState.deliveredNewestFirst,
      ...nextState.referencedNewestFirst,
    ]))
  }
  if (msg && typeof msg === 'object') {
    let byMsg = transitionCache.get(prevState)
    if (!byMsg) {
      byMsg = new WeakMap()
      transitionCache.set(prevState, byMsg)
    }
    byMsg.set(msg, nextState)
  }
  return nextState
}

const INITIAL_REFERENCE_STATE = Object.freeze({
  deliveredNewestFirst: Object.freeze([]),
  referencedNewestFirst: Object.freeze([]),
  snapshot: EMPTY_SESSION_ARTIFACT_REFERENCES,
})

export function buildPriorSessionArtifactReferences(messages = []) {
  const list = Array.isArray(messages) ? messages : []
  const byIndex = new Array(list.length)
  let state = INITIAL_REFERENCE_STATE

  for (let index = 0; index < list.length; index += 1) {
    byIndex[index] = state.snapshot
    state = advanceReferenceState(state, list[index])
  }
  return byIndex
}
