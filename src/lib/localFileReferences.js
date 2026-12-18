import { buildArtifactPreview } from './artifactPreview.js'
import {
  buildArtifactReferenceIdentity,
  normalizeArtifactReferenceType,
} from './artifactReferences.js'
import { normalizeVerifiedLocalFilePath } from './verifiedLocalFileIdentity.js'
import {
  MUTATION_TOOL_NAMES,
  absolutePath,
  callArguments,
  callId,
  callName,
  callResult,
  callSucceeded,
  isDryRunCall,
  isUnappliedMutation,
  pathContainsKey,
  recordedFilePublications,
  resultPaths,
  validChangeStats,
  workspacePathResolver,
} from './toolCallMutationEvidence.js'


// Persisted local receipts are turn-scoped, not ordered by call. When this
// same turn later publishes/moves that path, require fresh readback before
// treating an undated local receipt as proof of the current content.
function hasCurrentFileReceipt(toolCalls) {
  const calls = Array.isArray(toolCalls) ? toolCalls : []
  const publications = calls.flatMap((call, index) =>
    (recordedFilePublications(call) || []).map(effect => ({ ...effect, index })))
  if (!publications.length) return () => true

  const readbacks = new Map()
  const mutations = new Map()
  calls.forEach((call, index) => {
    const name = callName(call)
    if (name !== 'read_file' && !MUTATION_TOOL_NAMES.has(name)) return
    const result = callResult(call)
    if (result?.ok !== true || !callSucceeded(call, result) || isDryRunCall(call, result)
      || isUnappliedMutation(call, result) || result.error || result.timedOut || result.systemFailure) return
    const sha256 = typeof result.sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(result.sha256)
      ? result.sha256.toLowerCase() : null
    if (name === 'read_file') {
      const target = absolutePath(result.absolutePath || result.path)
      if (target && sha256) readbacks.set(target.key, { index, sha256 })
      return
    }
    const paths = Array.isArray(result.changedAbsolutePaths)
      ? result.changedAbsolutePaths.map(path => absolutePath(path)?.key).filter(Boolean)
      : [...resultPaths(result).keys()]
    for (const path of paths) mutations.set(path, { index, sha256 })
  })

  return (key) => {
    const publication = publications.findLast(({ from, to, recursive }) =>
      [from, to].some(path => path && (key === path.key || (recursive && pathContainsKey(path.key, key)))))
    if (!publication) return true
    const mutation = mutations.get(key)
    const latest = mutation?.index > publication.index ? mutation : publication
    const read = readbacks.get(key)
    return read?.index > latest.index && (!latest.sha256 || read.sha256 === latest.sha256)
  }
}

function artifactIdsFromResult(result = {}, paths = new Map()) {
  const idsByPath = new Map([...paths.keys()].map((key) => [key, new Set()]))
  const addIds = (keys, values) => {
    const ids = (Array.isArray(values) ? values : [values])
      .map((value) => String(value || '').trim())
      .filter(Boolean)
    for (const key of keys) {
      const target = idsByPath.get(key)
      if (!target) continue
      for (const id of ids) target.add(id)
    }
  }
  const onlyKey = paths.size === 1 ? paths.keys().next().value : ''
  const topLevelIds = [
    result.artifactId,
    ...(Array.isArray(result.artifactIds) ? result.artifactIds : []),
  ]
  if (onlyKey) addIds([onlyKey], topLevelIds)

  const artifacts = [
    ...(Array.isArray(result.artifacts) ? result.artifacts : []),
    ...(result.artifact && typeof result.artifact === 'object' ? [result.artifact] : []),
  ]
  for (const artifact of artifacts) {
    if (!artifact || typeof artifact !== 'object') continue
    const ids = [artifact.id, artifact.artifactId]
    const artifactPathKeys = [
      artifact.path,
      artifact.fullPath,
      artifact.sourcePath,
      artifact.outputPath,
      artifact.localPath,
    ].map((value) => absolutePath(value)?.key).filter((key) => key && idsByPath.has(key))
    if (artifactPathKeys.length > 0) addIds(artifactPathKeys, ids)
    else if (onlyKey) addIds([onlyKey], ids)
  }
  return new Map([...idsByPath].map(([key, ids]) => [key, [...ids]]))
}

function mutationEvidence(toolCalls = []) {
  const mutations = new Map()
  const calls = Array.isArray(toolCalls) ? toolCalls : []
  calls.forEach((call, index) => {
    const name = callName(call)
    const result = callResult(call)
    if (!MUTATION_TOOL_NAMES.has(name) || !result || !callSucceeded(call, result)) return
    const args = callArguments(call)
    if (['apply_patch', 'patch_file'].includes(name)
      && (args.dry_run === true || result.dry_run === true || result.dryRun === true)) return
    const content = name === 'write_file' && typeof args.content === 'string' ? args.content : null
    const paths = resultPaths(result)
    const artifactIdsByPath = artifactIdsFromResult(result, paths)
    for (const [key, path] of paths) {
      mutations.set(key, {
        content,
        index,
        path,
        toolCallId: callId(call),
        relatedArtifactIds: artifactIdsByPath.get(key) || [],
      })
    }
  })
  return mutations
}

export function toolCallChangeStats(call = {}, { workspacePath = '' } = {}) {
  const name = callName(call)
  const result = callResult(call)
  if (!MUTATION_TOOL_NAMES.has(name) || !result || !callSucceeded(call, result)) return null
  if (isDryRunCall(call, result)) return null
  const changes = validChangeStats(result, workspacePathResolver(workspacePath))
  if (changes.length === 0) return null
  let additions = 0
  let deletions = 0
  for (const change of changes) {
    additions += change.additions
    deletions += change.deletions
  }
  if (!Number.isSafeInteger(additions) || !Number.isSafeInteger(deletions)) return null
  return { additions, deletions }
}

/**
 * Aggregate only executor-reported line counts. The same persisted tool call
 * can be restored more than once, so stable call ids are counted once. Calls
 * without ids remain distinct because identical inputs can be real separate
 * edits. No counts are inferred from changed paths, file bodies, or prose.
 */
function mutationChangeStats(toolCalls = []) {
  const uniqueCalls = new Map()
  const calls = Array.isArray(toolCalls) ? toolCalls : []
  calls.forEach((call, index) => {
    const name = callName(call)
    const result = callResult(call)
    if (!MUTATION_TOOL_NAMES.has(name) || !result || !callSucceeded(call, result)) return
    const args = callArguments(call)
    if (args.dry_run === true
      || args.dryRun === true
      || result.dry_run === true
      || result.dryRun === true) return
    const changes = validChangeStats(result)
    if (changes.length === 0) return
    const id = callId(call)
    uniqueCalls.set(id ? `id:${id}` : `index:${index}`, changes)
  })

  const statsByPath = new Map()
  for (const changes of uniqueCalls.values()) {
    for (const change of changes) {
      const current = statsByPath.get(change.key) || { additions: 0, deletions: 0 }
      const additions = current.additions + change.additions
      const deletions = current.deletions + change.deletions
      if (!Number.isSafeInteger(additions) || !Number.isSafeInteger(deletions)) continue
      statsByPath.set(change.key, { additions, deletions })
    }
  }
  return statsByPath
}

function fileHref(path) {
  const key = normalizeVerifiedLocalFilePath(path)
  return `/__local-file-reference__/${encodeURIComponent(key)}`
}

function verifiedFileHref({ id, turnId }) {
  const safeId = String(id || '').trim()
  const safeTurnId = String(turnId || '').trim()
  if (!safeId || !safeTurnId) return ''
  return `/api/local-files/verified/${encodeURIComponent(safeId)}?turnId=${encodeURIComponent(safeTurnId)}`
}

function retainedFileHref({ id, turnId }) {
  const safeId = String(id || '').trim()
  const safeTurnId = String(turnId || '').trim()
  if (!safeId || !safeTurnId) return ''
  return `/api/local-files/retained/${encodeURIComponent(safeId)}?turnId=${encodeURIComponent(safeTurnId)}`
}

function referencedFileHref({ id, turnId }) {
  const safeId = String(id || '').trim()
  const safeTurnId = String(turnId || '').trim()
  if (!safeId || !safeTurnId) return ''
  return `/api/local-files/referenced/${encodeURIComponent(safeId)}?turnId=${encodeURIComponent(safeTurnId)}`
}

function basename(path) {
  return String(path || '').split(/[\\/]/u).filter(Boolean).at(-1) || 'file'
}

function previewForFile({ content, filename, path }) {
  const type = normalizeArtifactReferenceType({ filename })
  if (['html', 'html_multi', 'mermaid', 'chart', 'svg', 'react'].includes(type)) {
    const preview = buildArtifactPreview({
      content,
      meta: {
        artifactType: type,
        artifactTitle: filename.replace(/\.[^.]+$/u, ''),
      },
    })
    if (preview) return { ...preview, filename, path }
  }
  const extension = String(filename.split('.').at(-1) || '').toUpperCase()
  return {
    type: 'text',
    title: filename,
    label: extension || 'FILE',
    filename,
    path,
    summary: `${String(content || '').length} characters`,
    previewable: true,
  }
}

function completeReadContent(result) {
  if (typeof result?.content !== 'string') return null
  const offset = Math.max(0, Number(result.offset) || 0)
  const returnedLines = Math.max(0, Number(result.returnedLines) || result.content.split('\n').length)
  const totalLines = Math.max(returnedLines, Number(result.totalLines) || returnedLines)
  return offset === 0 && returnedLines >= totalLines ? result.content : null
}

/**
 * A retained receipt represents the same file as a verified receipt when
 * either its opaque receipt id or canonical absolute path matches. Verified
 * state always wins: a retained link must not survive as a second, stale link
 * after verification upgrades the file in place.
 *
 * This accepts both persisted receipts and their UI reference projections.
 */
export function removeVerifiedLocalFilesFromRetained(
  retainedLocalFiles,
  verifiedLocalFiles,
) {
  if (!Array.isArray(retainedLocalFiles) || retainedLocalFiles.length === 0) {
    return retainedLocalFiles
  }
  if (!Array.isArray(verifiedLocalFiles) || verifiedLocalFiles.length === 0) {
    return retainedLocalFiles
  }

  const verifiedIds = new Set()
  const verifiedPaths = new Set()
  for (const file of verifiedLocalFiles) {
    const id = String(file?.id || '').trim()
    const path = normalizeVerifiedLocalFilePath(file?.path ?? file?.fullPath)
    if (id) verifiedIds.add(id)
    if (path) verifiedPaths.add(path)
  }
  if (verifiedIds.size === 0 && verifiedPaths.size === 0) return retainedLocalFiles

  return retainedLocalFiles.filter((file) => {
    const id = String(file?.id || '').trim()
    const path = normalizeVerifiedLocalFilePath(file?.path ?? file?.fullPath)
    return !(id && verifiedIds.has(id)) && !(path && verifiedPaths.has(path))
  })
}

function resolveManagedHtmlPreviewUrl({
  type,
  retained,
  referenced,
  relatedArtifactIds,
  serverArtifacts,
  deliveryArtifactIds,
}) {
  if (type !== 'html' || retained || referenced || relatedArtifactIds.length === 0) return ''
  const artifacts = Array.isArray(serverArtifacts) ? serverArtifacts : []
  if (artifacts.length === 0) return ''
  const allowedIds = Array.isArray(deliveryArtifactIds)
    ? new Set(deliveryArtifactIds.map((id) => String(id || '').trim()).filter(Boolean))
    : null
  const byId = new Map(artifacts
    .filter((artifact) => artifact?.id && typeof artifact?.url === 'string')
    .map((artifact) => [String(artifact.id).trim(), artifact]))
  for (const id of relatedArtifactIds) {
    if (allowedIds && !allowedIds.has(id)) continue
    const artifact = byId.get(id)
    const artifactUrl = String(artifact?.url || '').trim()
    if (/^\/api\/artifacts\/[^/?#]+$/i.test(artifactUrl)) return artifactUrl
  }
  return ''
}

function referencesFromReceipts(receipts, {
  changeStats = new Map(),
  deliveryArtifactIds = null,
  kind = 'verified',
  messageId = '',
  mutations = new Map(),
  serverArtifacts = [],
  toolCalls = [],
  turnId = '',
} = {}) {
  const references = []
  const seen = new Set()
  const retained = kind === 'retained'
  const referenced = kind === 'referenced'
  const currentReceipt = hasCurrentFileReceipt(toolCalls)
  for (const receipt of Array.isArray(receipts) ? receipts : []) {
    const id = String(receipt?.id || '').trim()
    const path = String(receipt?.path || '').trim()
    const filename = String(receipt?.filename || basename(path)).trim()
    const key = normalizeVerifiedLocalFilePath(path)
    const url = retained
      ? retainedFileHref({ id, turnId })
      : referenced
        ? referencedFileHref({ id, turnId })
        : verifiedFileHref({ id, turnId })
    if (!id || !key || !filename || !url || seen.has(id) || !currentReceipt(key)) continue
    seen.add(id)
    const type = normalizeArtifactReferenceType({ filename })
    const identity = `${buildArtifactReferenceIdentity({ filename, messageId, type })}:${key}`
    const mutation = mutations.get(key)
    const stats = changeStats.get(key)
    // The persisted receipt may already name the managed snapshots this local
    // file superseded; an inline link to one of those URLs should still open
    // the verified local file rather than being blocked as unselected.
    const relatedArtifactIds = [...new Set([
      ...(Array.isArray(mutation?.relatedArtifactIds) ? mutation.relatedArtifactIds : []),
      ...(Array.isArray(receipt?.relatedArtifactIds) ? receipt.relatedArtifactIds : []),
    ].map((value) => String(value || '').trim()).filter(Boolean))]
    const kindFlags = retained
      ? { retainedLocalFile: true, verificationPending: true }
      : referenced
        ? { referencedLocalFile: true }
        : { verifiedLocalFile: true }
    const managedPreviewUrl = resolveManagedHtmlPreviewUrl({
      type,
      retained,
      referenced,
      relatedArtifactIds,
      serverArtifacts,
      deliveryArtifactIds,
    })
    references.push({
      id: `local-file:${id}`,
      identity,
      filename,
      title: filename,
      type,
      path,
      fullPath: path,
      url,
      ...(managedPreviewUrl ? { managedPreviewUrl } : {}),
      ...kindFlags,
      ...(mutation?.toolCallId ? { toolCallId: mutation.toolCallId } : {}),
      ...(relatedArtifactIds.length > 0 ? { relatedArtifactIds } : {}),
      ...(stats ? { changeStats: { ...stats } } : {}),
      previewArtifact: {
        messageId: String(messageId || ''),
        artifactIdentity: identity,
        content: '',
        preview: null,
        ...(retained ? { retainedLocalFile: true, verificationPending: true } : {}),
        ...(referenced ? { referencedLocalFile: true } : {}),
        directFile: {
          id,
          filename,
          title: filename,
          type,
          url,
          ...(managedPreviewUrl ? { managedPreviewUrl } : {}),
          path,
          ...(retained ? { retainedLocalFile: true, verificationPending: true } : {}),
          ...(referenced ? { referencedLocalFile: true } : {}),
          ...(Number.isFinite(Number(receipt?.size))
            ? { size: Math.max(0, Number(receipt.size)), summary: `${Math.max(0, Number(receipt.size))} bytes` }
            : {}),
        },
      },
    })
  }
  return references
}

/**
 * Build clickable references only for local files that this completed turn
 * both mutated successfully and read back afterwards. The absolute path comes
 * from trusted tool results, never from assistant prose.
 */
export function buildVerifiedLocalFileReferences({
  toolCalls = [],
  verifiedLocalFiles,
  serverArtifacts = [],
  deliveryArtifactIds = null,
  messageId = '',
  turnId = '',
} = {}) {
  const calls = Array.isArray(toolCalls) ? toolCalls : []
  const mutations = mutationEvidence(calls)
  const changeStats = mutationChangeStats(calls)
  if (Array.isArray(verifiedLocalFiles)) {
    return referencesFromReceipts(verifiedLocalFiles, {
      changeStats,
      deliveryArtifactIds,
      messageId,
      mutations,
      serverArtifacts,
      toolCalls: calls,
      turnId,
    })
  }

  const reads = new Map()
  calls.forEach((call, index) => {
    if (callName(call) !== 'read_file') return
    const result = callResult(call)
    if (!result || !callSucceeded(call, result)) return
    for (const [key, path] of resultPaths(result)) {
      const mutation = mutations.get(key)
      if (!mutation || index <= mutation.index) continue
      reads.set(key, {
        content: completeReadContent(result),
        index,
        path,
      })
    }
  })

  const references = []
  const currentReceipt = hasCurrentFileReceipt(calls)
  for (const [key, mutation] of mutations) {
    const read = reads.get(key)
    if (!read || !currentReceipt(key)) continue
    // The readback is the authoritative final state. A write tool may normalize
    // or otherwise alter its input before persisting it.
    const content = read.content ?? mutation.content
    if (typeof content !== 'string') continue
    const path = read.path || mutation.path
    const filename = basename(path)
    const type = normalizeArtifactReferenceType({ filename })
    // Include the verified absolute path so two same-named files from
    // different directories never reuse the same workbench tab.
    const identity = `${buildArtifactReferenceIdentity({ filename, messageId, type })}:${key}`
    const preview = previewForFile({ content, filename, path })
    const stats = changeStats.get(key)
    references.push({
      id: `local-file:${key}`,
      identity,
      filename,
      title: filename,
      type,
      path,
      fullPath: path,
      url: fileHref(path),
      verifiedLocalFile: true,
      ...(mutation.toolCallId ? { toolCallId: mutation.toolCallId } : {}),
      ...(mutation.relatedArtifactIds.length > 0
        ? { relatedArtifactIds: mutation.relatedArtifactIds }
        : {}),
      ...(stats ? { changeStats: { ...stats } } : {}),
      previewArtifact: {
        messageId: String(messageId || ''),
        artifactIdentity: identity,
        content,
        preview,
      },
    })
  }
  return references
}

/**
 * Build clickable references for files whose mutation succeeded but whose
 * independent readback/project verification did not finish. Only persisted,
 * server-authorized receipts qualify; raw tool output is not enough to create
 * a retained-file link in the browser.
 */
export function buildRetainedLocalFileReferences({
  toolCalls = [],
  retainedLocalFiles,
  messageId = '',
  turnId = '',
} = {}) {
  if (!Array.isArray(retainedLocalFiles)) return []
  const calls = Array.isArray(toolCalls) ? toolCalls : []
  return referencesFromReceipts(retainedLocalFiles, {
    changeStats: mutationChangeStats(calls),
    kind: 'retained',
    messageId,
    mutations: mutationEvidence(calls),
    toolCalls: calls,
    turnId,
  })
}

/**
 * Build clickable inline-link references for authorized local files that a turn
 * inspected or discovered via read-only tools without mutating them. These
 * receipts are used strictly for inline hyperlinks — never as delivery cards or
 * mutation-verification evidence.
 */
export function buildReferencedLocalFileReferences({
  referencedLocalFiles,
  messageId = '',
  toolCalls = [],
  turnId = '',
} = {}) {
  if (!Array.isArray(referencedLocalFiles)) return []
  return referencesFromReceipts(referencedLocalFiles, {
    kind: 'referenced',
    messageId,
    toolCalls,
    turnId,
  })
}

/**
 * A local mutation can also publish a managed artifact snapshot. When the
 * successful tool result explicitly associates both with the same path, keep
 * the verified local file: it reflects later in-place edits while the snapshot
 * is immutable. Unrelated and merely same-named files remain separate.
 */
export function mergeArtifactReferences({
  serverReferences = [],
  verifiedLocalFileReferences = [],
  retainedLocalFileReferences = [],
} = {}) {
  const verifiedReferences = Array.isArray(verifiedLocalFileReferences)
    ? verifiedLocalFileReferences
    : []
  const retainedReferences = removeVerifiedLocalFilesFromRetained(
    Array.isArray(retainedLocalFileReferences) ? retainedLocalFileReferences : [],
    verifiedReferences,
  )
  const localReferences = [
    ...verifiedReferences,
    ...retainedReferences,
  ]
  const supersededArtifactIds = new Set(localReferences.flatMap((reference) => (
    Array.isArray(reference?.relatedArtifactIds) ? reference.relatedArtifactIds : []
  )).map((id) => String(id || '').trim()).filter(Boolean))
  const retainedServerReferences = (Array.isArray(serverReferences) ? serverReferences : [])
    .filter((reference) => !supersededArtifactIds.has(String(reference?.id || '').trim()))
  return [...retainedServerReferences, ...localReferences]
}

export function verifiedLocalFileOpenPayload(reference) {
  return reference?.verifiedLocalFile === true ? reference.previewArtifact || null : null
}

export function retainedLocalFileOpenPayload(reference) {
  return reference?.retainedLocalFile === true && reference?.verificationPending === true
    ? reference.previewArtifact || null
    : null
}

export function referencedLocalFileOpenPayload(reference) {
  return reference?.referencedLocalFile === true ? reference.previewArtifact || null : null
}

export function localFileOpenPayload(reference) {
  return verifiedLocalFileOpenPayload(reference)
    || retainedLocalFileOpenPayload(reference)
    || referencedLocalFileOpenPayload(reference)
}

/** The path as a reader thinks of it: relative to the project they are in. */
