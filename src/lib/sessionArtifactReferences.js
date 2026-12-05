import {
  EMPTY_TRUSTED_SESSION_REFERENCES,
  createTrustedSessionFileIndex,
  extractDeletedLocalPathsFromMessage,
  referenceCanonicalLocalPath,
} from './trustedSessionFileIndex.js'

export const EMPTY_SESSION_ARTIFACT_REFERENCES = EMPTY_TRUSTED_SESSION_REFERENCES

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
 * newer turns take precedence over older turns. Any path authoritatively
 * deleted in the current turn is excluded from inherited prior references.
 */
export function mergeInlineArtifactReferences({
  currentReferences = [],
  priorReferences = [],
  referencedLocalFileReferences = [],
  currentMessage = null,
} = {}) {
  const current = Array.isArray(currentReferences) ? currentReferences : []
  const rawPrior = Array.isArray(priorReferences) ? priorReferences : []
  const deletedInCurrent = currentMessage ? extractDeletedLocalPathsFromMessage(currentMessage) : null
  const prior = deletedInCurrent && deletedInCurrent.size > 0
    ? rawPrior.filter((reference) => {
        const localPath = referenceCanonicalLocalPath(reference)
        return !localPath || !deletedInCurrent.has(localPath)
      })
    : rawPrior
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

/**
 * Precompute the trusted references accumulated strictly before each message
 * index in a session via the scoped trusted session file index. When an
 * explicit `(backend, owner, session)` scope is provided, receipts are bound
 * strictly to that scope and fail closed on scope mismatch or missing session.
 */
export function buildPriorSessionArtifactReferences(messages = [], options = {}) {
  const list = Array.isArray(messages) ? messages : []
  const hasExplicitOwnerScope = options && (
    Object.hasOwn(options, 'ownerScope')
    || Object.hasOwn(options, 'backendId')
    || Object.hasOwn(options, 'ownerId')
  ) && (
    options.ownerScope !== undefined
    || options.backendId !== undefined
    || options.ownerId !== undefined
  )
  const requireExplicitScope = options?.requireExplicitScope === true || hasExplicitOwnerScope
  const index = createTrustedSessionFileIndex({
    ownerScope: options?.ownerScope,
    backendId: options?.backendId,
    ownerId: options?.ownerId,
    sessionId: options?.sessionId,
    revision: options?.revision ?? 0,
    messages: list,
    revocations: options?.revocations,
    allowEphemeralScope: !requireExplicitScope,
  })
  return index.byIndex
}
