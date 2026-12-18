import {
  buildMessageArtifactPreview,
  buildServerArtifactReferences,
  normalizeArtifactLocalPath,
  resolveDeliveryArtifacts,
} from './artifactReferences.js'
import {
  findArtifactReferenceByFilename,
  findArtifactReferenceByHref,
  findArtifactReferenceByLocalPath,
  findArtifactReferenceByRelativePath,
  normalizeArtifactRelativePath,
  normalizeArtifactSingleFileHref,
} from './artifactReferencePath.js'
import {
  buildReferencedLocalFileReferences,
  buildRetainedLocalFileReferences,
  buildVerifiedLocalFileReferences,
  mergeArtifactReferences,
} from './localFileReferences.js'
import {
  absolutePath,
  callArguments,
  callId,
  callName,
  callResult,
  callSucceeded,
  isDryRunCall,
  recordedFilePublications,
} from './toolCallMutationEvidence.js'

export const EMPTY_TRUSTED_SESSION_REFERENCES = Object.freeze([])

const DELETE_TOOL_NAMES = new Set(['delete_file', 'remove_file', 'unlink_file', 'rm_file'])
const trimText = (value) => (typeof value === 'string' ? value.trim() : '')

export function parseTrustedOwnerScope(ownerScope, { backendId = '', ownerId = '' } = {}) {
  const explicitBackend = trimText(backendId)
  const explicitOwner = trimText(ownerId)
  if (explicitBackend && explicitOwner) return { backendId: explicitBackend, ownerId: explicitOwner }
  const raw = trimText(ownerScope)
  if (!raw) return null
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed) && parsed.length >= 2) {
        const b = trimText(String(parsed[0] ?? ''))
        const o = trimText(String(parsed[1] ?? ''))
        if (b && o) return { backendId: b, ownerId: o }
      }
    } catch { return null }
    return null
  }
  const sep = raw.indexOf(':')
  if (sep > 0 && sep < raw.length - 1) {
    const b = trimText(raw.slice(0, sep))
    const o = trimText(raw.slice(sep + 1))
    if (b && o) return { backendId: b, ownerId: o }
  }
  return null
}

/**
 * Canonical `(backend, owner, session)` boundary for cross-turn file links.
 * Returns `null` when any scope component is absent so callers fail closed.
 */
export function normalizeTrustedSessionScope({ ownerScope, backendId, ownerId, sessionId } = {}) {
  const sid = trimText(sessionId)
  if (!sid) return null
  const owner = parseTrustedOwnerScope(ownerScope, { backendId, ownerId })
  if (!owner) return null
  return Object.freeze({
    backendId: owner.backendId,
    ownerId: owner.ownerId,
    sessionId: sid,
    scopeKey: JSON.stringify([owner.backendId, owner.ownerId, sid]),
  })
}

export function referenceCanonicalLocalPath(reference) {
  for (const field of ['path', 'fullPath', 'sourcePath', 'outputPath', 'localPath']) {
    const normalized = normalizeArtifactLocalPath(reference?.[field])
    if (normalized) return normalized
  }
  return ''
}

function normalizeRootPrefix(value) {
  const normalized = normalizeArtifactLocalPath(value)
  return normalized ? (normalized.endsWith('/') ? normalized : `${normalized}/`) : ''
}

function normalizeRevocationList(input = {}) {
  const receiptIds = new Set()
  const turnIds = new Set()
  const paths = new Set()
  const rootPrefixes = new Set()
  const addIds = (target, values) => {
    for (const value of Array.isArray(values) ? values : []) {
      const safe = trimText(typeof value === 'object' && value !== null ? (value.id || value.receiptId) : String(value ?? ''))
      if (safe) target.add(safe)
    }
  }
  addIds(receiptIds, input?.revokedReceiptIds)
  addIds(receiptIds, input?.revokedArtifactIds)
  addIds(turnIds, input?.revokedTurnIds)
  for (const value of Array.isArray(input?.revokedPaths) ? input.revokedPaths : []) {
    const normalized = normalizeArtifactLocalPath(typeof value === 'object' && value !== null ? (value.path || value.fullPath) : value)
    if (normalized) paths.add(normalized)
  }
  const roots = [
    ...(Array.isArray(input?.revokedRoots) ? input.revokedRoots : []),
    ...(Array.isArray(input?.revokedDirectoryGrants) ? input.revokedDirectoryGrants : []),
  ]
  for (const value of roots) {
    const prefix = normalizeRootPrefix(typeof value === 'object' && value !== null ? (value.path || value.root || value.directory) : value)
    if (prefix) rootPrefixes.add(prefix)
  }
  return { receiptIds, turnIds, paths, rootPrefixes }
}

function mergeRevocations(base, delta) {
  return {
    receiptIds: new Set([...base.receiptIds, ...delta.receiptIds]),
    turnIds: new Set([...base.turnIds, ...delta.turnIds]),
    paths: new Set([...base.paths, ...delta.paths]),
    rootPrefixes: new Set([...base.rootPrefixes, ...delta.rootPrefixes]),
  }
}

function isReferenceRevoked(reference, revocations) {
  if (!reference || !revocations) return false
  const idCandidates = [
    reference.durableReceiptId,
    reference.id,
    reference.previewArtifact?.directFile?.id,
    ...(Array.isArray(reference.relatedArtifactIds) ? reference.relatedArtifactIds : []),
  ].map((value) => trimText(String(value ?? ''))).filter(Boolean)
  for (const candidate of idCandidates) {
    if (revocations.receiptIds.has(candidate)) return true
    if (candidate.startsWith('local-file:') && revocations.receiptIds.has(candidate.slice(11))) return true
  }
  const turnId = trimText(reference.sourceTurnId || '')
  if (turnId && revocations.turnIds.has(turnId)) return true
  const canonicalPath = referenceCanonicalLocalPath(reference)
  if (!canonicalPath) return false
  if (revocations.paths.has(canonicalPath)) return true
  for (const prefix of revocations.rootPrefixes) {
    if (canonicalPath === prefix.slice(0, -1) || canonicalPath.startsWith(prefix)) return true
  }
  return false
}

/**
 * Extract canonical local paths that a persisted message authoritatively
 * deleted via structured metadata or a successful delete tool receipt.
 * Never scans prose text.
 */
export function extractDeletedLocalPathsFromMessage(msg) {
  const deleted = new Set()
  if (!msg || typeof msg !== 'object') return deleted
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {}
  const explicitEntries = [
    ...(Array.isArray(meta.deletedLocalFiles) ? meta.deletedLocalFiles : []),
    ...(Array.isArray(meta.removedLocalFiles) ? meta.removedLocalFiles : []),
  ]
  for (const entry of explicitEntries) {
    const normalized = normalizeArtifactLocalPath(typeof entry === 'object' && entry !== null ? (entry.path || entry.fullPath) : entry)
    if (normalized) deleted.add(normalized)
  }
  for (const call of Array.isArray(meta.toolCalls) ? meta.toolCalls : []) {
    const name = callName(call)
    const result = callResult(call)
    if (!result || !callSucceeded(call, result) || isDryRunCall(call, result)) continue
    const args = callArguments(call)
    if (DELETE_TOOL_NAMES.has(name)) {
      const candidates = [result.path, result.fullPath, ...(Array.isArray(result.deletedPaths) ? result.deletedPaths : []), args.path, args.targetPath]
      for (const candidate of candidates) {
        const normalized = normalizeArtifactLocalPath(candidate)
        if (normalized) deleted.add(normalized)
      }
      continue
    }
    for (const change of Array.isArray(result.changes) ? result.changes : []) {
      const action = trimText(change?.action || change?.op || change?.type).toLowerCase()
      if (action === 'delete' || action === 'deleted' || action === 'remove' || change?.deleted === true) {
        const normalized = normalizeArtifactLocalPath(change.path || change.fullPath)
        if (normalized) deleted.add(normalized)
      }
    }
    for (const candidate of Array.isArray(result.deletedPaths) ? result.deletedPaths : []) {
      const normalized = normalizeArtifactLocalPath(candidate)
      if (normalized) deleted.add(normalized)
    }
  }
  return deleted
}

function recordPublishedPaths(message, publications, index, seen) {
  if (message?.role !== 'assistant' || !Array.isArray(message.meta?.toolCalls)) return
  const turn = String(message.meta.serverTurnId || message.id || '').trim()
  for (const call of message.meta.toolCalls) {
    const effects = recordedFilePublications(call)
    if (!effects?.length) continue
    const id = callId(call)
    const key = turn && id ? JSON.stringify([turn, id]) : ''
    if (key && seen?.has(key)) continue
    if (key) seen?.add(key)
    for (const { from, to, recursive } of effects) {
      for (const path of [from, to]) {
        if (!path) continue
        const prior = publications.get(path.key)
        publications.set(path.key, { index, recursive: recursive ? index : prior?.recursive ?? -1 })
      }
    }
  }
}

function publicationAffectsReference(reference, publications, earlierThan = -1) {
  if (publications.size === 0) return false
  // Use the physical receipt identity here; POSIX paths are case-sensitive.
  const key = ['path', 'fullPath', 'sourcePath', 'outputPath', 'localPath']
    .map(field => absolutePath(reference?.[field])?.key).find(Boolean)
  if (!key) return false
  if (publications.get(key)?.index > earlierThan) return true
  for (let end = key.lastIndexOf('/'); end >= 0; end = key.lastIndexOf('/', end - 1)) {
    if (publications.get(key.slice(0, end))?.recursive > earlierThan
      || publications.get(key.slice(0, end + 1))?.recursive > earlierThan) return true
    if (end === 0) break
  }
  return false
}

export function withoutInvalidatedPriorFileReferences(references, message) {
  const deleted = extractDeletedLocalPathsFromMessage(message)
  const published = new Map()
  recordPublishedPaths(message, published, 0)
  if ((!deleted.size && !published.size) || !references.length) return references
  return references.filter(reference => (
    !deleted.has(referenceCanonicalLocalPath(reference)) && !publicationAffectsReference(reference, published)
  ))
}

export function messageScopeMatchesIndex(msg, scope) {
  if (!scope || !msg || typeof msg !== 'object') return true
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {}
  const msgSessionId = trimText(meta.sessionId || meta.serverSessionId || '')
  if (msgSessionId && msgSessionId !== scope.sessionId) return false
  const claimedBackend = trimText(meta.backendId || meta.backendInstanceId)
  const claimedOwner = trimText(meta.ownerId || meta.userId)
  if ((claimedBackend && claimedBackend !== scope.backendId) || (claimedOwner && claimedOwner !== scope.ownerId)) return false
  for (const claim of [meta.ownerScope, meta.recoveryOwnerScope]) {
    if (!claim) continue
    const msgOwner = parseTrustedOwnerScope(claim)
    if (!msgOwner || msgOwner.backendId !== scope.backendId || msgOwner.ownerId !== scope.ownerId) return false
  }
  return true
}

function stampReference(reference, { msg, messageIndex, scopeKey, revision }) {
  const rawId = trimText(reference?.previewArtifact?.directFile?.id || reference?.id || '')
  const turnId = trimText(msg?.meta?.serverTurnId || '')
  const msgId = trimText(msg?.id || '')
  const canonicalPath = referenceCanonicalLocalPath(reference)
  return Object.freeze({
    ...reference,
    sourceMessageId: trimText(reference?.sourceMessageId || msgId),
    sourceTurnId: turnId,
    sourceMessageIndex: messageIndex,
    durableReceiptId: [rawId || 'ref', turnId || msgId || 'turn', canonicalPath || reference?.url || ''].join('|'),
    trustedIndexScopeKey: scopeKey,
    indexRevision: revision,
  })
}

export function extractTrustedMessageReceipts(msg, { messageIndex = 0, scopeKey = '', revision = 0 } = {}) {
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
      })
    : []
  const verifiedLocalFileReferences = canPresentLocal
    ? buildVerifiedLocalFileReferences({
        toolCalls: msg.meta?.toolCalls,
        verifiedLocalFiles: msg.meta?.verifiedLocalFiles,
        serverArtifacts: canPresentManaged ? msg.meta?.serverArtifacts : [],
        deliveryArtifactIds: canPresentManaged ? msg.meta?.serverDeliveryArtifactIds : null,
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
  }).map((reference) => stampReference(reference, { msg, messageIndex, scopeKey, revision }))
  const referenced = canPresentLocal
    ? buildReferencedLocalFileReferences({
        referencedLocalFiles: msg.meta?.referencedLocalFiles,
        messageId: msg.id,
        toolCalls: msg.meta?.toolCalls,
        turnId: msg.meta?.serverTurnId,
      }).map((reference) => stampReference(reference, { msg, messageIndex, scopeKey, revision }))
    : []
  return { delivered, referenced }
}

function deduplicateLiveReferences(ordered, revocations) {
  const live = ordered.filter((reference) => !isReferenceRevoked(reference, revocations))
  const supersededIds = new Set()
  for (const reference of live) {
    if (!reference?.verifiedLocalFile && !reference?.retainedLocalFile) continue
    for (const id of Array.isArray(reference.relatedArtifactIds) ? reference.relatedArtifactIds : []) {
      const safe = trimText(id)
      if (safe) supersededIds.add(safe)
    }
  }
  const seenPaths = new Set()
  const seenUrls = new Set()
  const seenDurableIds = new Set()
  const result = []
  for (const reference of live) {
    const url = trimText(reference?.url || '')
    if (!url) continue
    const isLocal = reference?.verifiedLocalFile === true || reference?.retainedLocalFile === true || reference?.referencedLocalFile === true
    if (!isLocal && supersededIds.has(trimText(reference?.id || ''))) continue
    const localPath = referenceCanonicalLocalPath(reference)
    const durableId = trimText(reference?.durableReceiptId || '')
    if ((localPath && seenPaths.has(localPath)) || seenUrls.has(url) || (durableId && seenDurableIds.has(durableId))) continue
    if (localPath) seenPaths.add(localPath)
    seenUrls.add(url)
    if (durableId) seenDurableIds.add(durableId)
    result.push(reference)
  }
  return Object.freeze(result)
}

// The workbench needs only the current snapshot, not a frozen lookup at
// every message. A path mutation affects earlier receipts, not a later recreation.
export function currentDeliveryReferences(messages, newestFirst) {
  if (!newestFirst.length) return []
  const lastDelete = new Map()
  const publications = new Map()
  const seenPublications = new Set()
  let revoked = normalizeRevocationList()
  messages.forEach((message, index) => {
    if (!message?.meta) return
    for (const path of extractDeletedLocalPathsFromMessage(message)) lastDelete.set(path, index)
    recordPublishedPaths(message, publications, index, seenPublications)
    const delta = normalizeRevocationList(message.meta)
    if (delta.receiptIds.size || delta.paths.size || delta.rootPrefixes.size || delta.turnIds.size) {
      revoked = mergeRevocations(revoked, delta)
    }
  })
  const live = newestFirst.filter(reference => {
    const deletedAt = lastDelete.get(referenceCanonicalLocalPath(reference))
    return !(deletedAt > reference.sourceMessageIndex)
      && !publicationAffectsReference(reference, publications, reference.sourceMessageIndex)
  })
  return deduplicateLiveReferences(live, revoked)
}

function createFailClosedIndex({ reason = 'invalid_scope', length = 0, revision = 0 } = {}) {
  return Object.freeze({
    validScope: false,
    reason,
    scope: null,
    scopeKey: '',
    revision,
    byIndex: Object.freeze(Array.from({ length }, () => EMPTY_TRUSTED_SESSION_REFERENCES)),
    liveReferences: EMPTY_TRUSTED_SESSION_REFERENCES,
    referencesForMessage: () => EMPTY_TRUSTED_SESSION_REFERENCES,
    snapshotForScope: () => EMPTY_TRUSTED_SESSION_REFERENCES,
    resolveReference: () => Object.freeze({ reference: null, reason }),
  })
}

function resolveQueryAgainstReferences(references, query = '') {
  const target = trimText(query)
  if (!target || !Array.isArray(references) || references.length === 0) {
    return Object.freeze({ reference: null, reason: 'not_found' })
  }
  const byHref = findArtifactReferenceByHref(references, target)
  if (byHref) return Object.freeze({ reference: byHref, reason: 'matched_href' })
  if (normalizeArtifactLocalPath(target)) {
    const byLocal = findArtifactReferenceByLocalPath(references, target)
    return Object.freeze({ reference: byLocal, reason: byLocal ? 'matched_local_path' : 'not_found' })
  }
  if (normalizeArtifactRelativePath(target)) {
    const rel = normalizeArtifactRelativePath(target).toLowerCase()
    const suffix = `/${rel}`
    const localMatches = references.filter((ref) => {
      const normalized = referenceCanonicalLocalPath(ref)
      return Boolean(normalized) && (normalized === rel || normalized.endsWith(suffix))
    })
    if (localMatches.length > 1) return Object.freeze({ reference: null, reason: 'ambiguous', candidates: Object.freeze(localMatches) })
    const byRelative = findArtifactReferenceByRelativePath(references, target)
    return Object.freeze({ reference: byRelative, reason: byRelative ? 'matched_relative_path' : 'not_found' })
  }
  const singleFile = normalizeArtifactSingleFileHref(target) || target
  const lowerName = singleFile.normalize('NFC').toLowerCase()
  const filenameMatches = references.filter((ref) => trimText(ref?.filename || ref?.title || '').normalize('NFC').toLowerCase() === lowerName)
  if (filenameMatches.length > 1) return Object.freeze({ reference: null, reason: 'ambiguous', candidates: Object.freeze(filenameMatches) })
  const byFilename = findArtifactReferenceByFilename(references, singleFile)
  return Object.freeze({ reference: byFilename, reason: byFilename ? 'matched_filename' : 'not_found' })
}

/**
 * Build a deterministic, session-scoped trusted file reference index bound to
 * `(backendId, ownerId, sessionId)` and durable receipt identity.
 */
export function createTrustedSessionFileIndex({
  ownerScope,
  backendId,
  ownerId,
  sessionId,
  revision = 0,
  messages = [],
  revocations = {},
  allowEphemeralScope = false,
} = {}) {
  const list = Array.isArray(messages) ? messages : []
  const safeRevision = Number.isInteger(revision) && revision >= 0 ? revision : 0
  let scope = normalizeTrustedSessionScope({ ownerScope, backendId, ownerId, sessionId })
  if (!scope) {
    if (!allowEphemeralScope) return createFailClosedIndex({ reason: 'missing_scope', length: list.length, revision: safeRevision })
    const fallbackSession = trimText(sessionId) || '__ephemeral__'
    scope = Object.freeze({
      backendId: '__ephemeral__',
      ownerId: '__ephemeral__',
      sessionId: fallbackSession,
      scopeKey: JSON.stringify(['__ephemeral__', '__ephemeral__', fallbackSession]),
    })
  }

  let activeRevocations = normalizeRevocationList(revocations)
  const seenPublications = new Set()
  let deliveredNewestFirst = []
  let referencedNewestFirst = []
  let prior = EMPTY_TRUSTED_SESSION_REFERENCES
  const byIndex = new Array(list.length)

  for (let index = 0; index < list.length; index += 1) {
    // Most messages have no new receipts or revocations. Keep their immutable
    // snapshot shared rather than rechecking every earlier receipt on each row.
    byIndex[index] = prior
    const msg = list[index]
    if (!msg || typeof msg !== 'object' || !messageScopeMatchesIndex(msg, scope)) continue

    const msgRevocations = normalizeRevocationList(msg.meta)
    const hasRevocations = msgRevocations.receiptIds.size || msgRevocations.turnIds.size || msgRevocations.paths.size || msgRevocations.rootPrefixes.size
    if (hasRevocations) activeRevocations = mergeRevocations(activeRevocations, msgRevocations)
    const deletedPaths = extractDeletedLocalPathsFromMessage(msg)
    const publications = new Map()
    recordPublishedPaths(msg, publications, index, seenPublications)
    const invalidated = deletedPaths.size > 0 || publications.size > 0
    if (invalidated) {
      const isLive = reference => !deletedPaths.has(referenceCanonicalLocalPath(reference))
        && !publicationAffectsReference(reference, publications)
      deliveredNewestFirst = deliveredNewestFirst.filter(isLive)
      referencedNewestFirst = referencedNewestFirst.filter(isLive)
    }
    const { delivered, referenced } = extractTrustedMessageReceipts(msg, { messageIndex: index, scopeKey: scope.scopeKey, revision: safeRevision })
    if (delivered.length > 0) deliveredNewestFirst = [...delivered, ...deliveredNewestFirst]
    if (referenced.length > 0) referencedNewestFirst = [...referenced, ...referencedNewestFirst]
    if (hasRevocations || invalidated || delivered.length > 0 || referenced.length > 0) {
      prior = deduplicateLiveReferences([...deliveredNewestFirst, ...referencedNewestFirst], activeRevocations)
    }
  }

  const liveReferences = prior
  const frozenByIndex = Object.freeze(byIndex)
  const checkAccess = (query = {}) => {
    const normalized = normalizeTrustedSessionScope(query)
    if (!normalized || normalized.scopeKey !== scope.scopeKey) return 'scope_mismatch'
    const minRev = Number.isInteger(query?.minRevision) ? query.minRevision : 0
    return safeRevision < minRev ? 'stale_revision' : ''
  }

  return Object.freeze({
    validScope: true,
    reason: 'ok',
    scope,
    scopeKey: scope.scopeKey,
    revision: safeRevision,
    byIndex: frozenByIndex,
    liveReferences,
    referencesForMessage(messageIndex, queryScope) {
      if (checkAccess(queryScope) || !Number.isInteger(messageIndex) || messageIndex < 0 || messageIndex >= frozenByIndex.length) {
        return EMPTY_TRUSTED_SESSION_REFERENCES
      }
      return frozenByIndex[messageIndex]
    },
    snapshotForScope(queryScope) {
      return checkAccess(queryScope) ? EMPTY_TRUSTED_SESSION_REFERENCES : liveReferences
    },
    resolveReference(query, options = {}) {
      const denial = checkAccess(options)
      if (denial) return Object.freeze({ reference: null, reason: denial })
      const pool = Number.isInteger(options.atIndex) ? (frozenByIndex[options.atIndex] || EMPTY_TRUSTED_SESSION_REFERENCES) : liveReferences
      return resolveQueryAgainstReferences(pool, query)
    },
  })
}

/**
 * Stateful registry for live UI sessions keyed strictly by `(backend, owner, session)`
 * with monotonic revision fencing against stale/out-of-order responses.
 */
export function createScopedSessionFileIndexStore() {
  const records = new Map()
  return Object.freeze({
    commit({ ownerScope, backendId, ownerId, sessionId, revision = 0, messages = [], revocations = {} } = {}) {
      const scope = normalizeTrustedSessionScope({ ownerScope, backendId, ownerId, sessionId })
      if (!scope) return Object.freeze({ applied: false, stale: false, reason: 'invalid_scope', index: createFailClosedIndex() })
      const nextRevision = Number.isInteger(revision) && revision >= 0 ? revision : 0
      const existing = records.get(scope.scopeKey)
      if (existing && nextRevision < existing.revision) {
        return Object.freeze({ applied: false, stale: true, reason: 'stale_revision', index: existing.index })
      }
      const mergedRevocations = existing ? mergeRevocations(existing.revocations, normalizeRevocationList(revocations)) : normalizeRevocationList(revocations)
      const index = createTrustedSessionFileIndex({
        backendId: scope.backendId,
        ownerId: scope.ownerId,
        sessionId: scope.sessionId,
        revision: nextRevision,
        messages,
        revocations: {
          revokedReceiptIds: [...mergedRevocations.receiptIds],
          revokedTurnIds: [...mergedRevocations.turnIds],
          revokedPaths: [...mergedRevocations.paths],
          revokedRoots: [...mergedRevocations.rootPrefixes],
        },
      })
      records.set(scope.scopeKey, { scope, revision: nextRevision, messages: Array.isArray(messages) ? [...messages] : [], revocations: mergedRevocations, index })
      return Object.freeze({ applied: true, stale: false, reason: 'ok', index })
    },
    read({ ownerScope, backendId, ownerId, sessionId, minRevision = 0 } = {}) {
      const scope = normalizeTrustedSessionScope({ ownerScope, backendId, ownerId, sessionId })
      if (!scope) return createFailClosedIndex({ reason: 'invalid_scope' })
      const existing = records.get(scope.scopeKey)
      if (!existing) return createFailClosedIndex({ reason: 'not_found' })
      return existing.revision < (Number.isInteger(minRevision) ? minRevision : 0)
        ? createFailClosedIndex({ reason: 'stale_revision', revision: existing.revision })
        : existing.index
    },
    revoke({ ownerScope, backendId, ownerId, sessionId, revision, revocations = {} } = {}) {
      const scope = normalizeTrustedSessionScope({ ownerScope, backendId, ownerId, sessionId })
      if (!scope) return Object.freeze({ applied: false, reason: 'invalid_scope', index: createFailClosedIndex() })
      const existing = records.get(scope.scopeKey)
      if (!existing) return Object.freeze({ applied: false, reason: 'not_found', index: createFailClosedIndex() })
      const nextRevision = Number.isInteger(revision) ? revision : existing.revision + 1
      if (nextRevision < existing.revision) return Object.freeze({ applied: false, stale: true, reason: 'stale_revision', index: existing.index })
      return this.commit({ backendId: scope.backendId, ownerId: scope.ownerId, sessionId: scope.sessionId, revision: nextRevision, messages: existing.messages, revocations })
    },
    clearScope(query = {}) {
      const scope = normalizeTrustedSessionScope(query)
      return scope ? records.delete(scope.scopeKey) : false
    },
    clearOwner({ ownerScope, backendId, ownerId } = {}) {
      const owner = parseTrustedOwnerScope(ownerScope, { backendId, ownerId })
      if (!owner) return 0
      let removed = 0
      for (const [key, record] of records.entries()) {
        if (record.scope.backendId === owner.backendId && record.scope.ownerId === owner.ownerId) {
          records.delete(key)
          removed += 1
        }
      }
      return removed
    },
    size: () => records.size,
  })
}
