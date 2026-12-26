import { verifiedLocalFileIdentity } from '../../../lib/verifiedLocalFileIdentity.js'

function normalizeDirectFileType(file, filename) {
  const extension = String(filename.split('.').pop() || '').toLowerCase()
  const rawType = String(file?.type || extension || 'file').toLowerCase()
  return rawType.includes('/') ? (extension || rawType.split('/').pop()) : rawType
}

function fallbackArtifactName(artifact) {
  return String(
    artifact?.preview?.filename
      || artifact?.preview?.title
      || artifact?.directFile?.filename
      || artifact?.directFile?.title
      || 'artifact',
  )
}

function stableIdentityText(value) {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return `[${value.map(stableIdentityText).join(',')}]`
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableIdentityText(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function stableIdentityDigest(value) {
  const text = stableIdentityText(value)
  let first = 2166136261
  let second = 5381
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    first ^= code
    first = Math.imul(first, 16777619)
    second = Math.imul(second, 33) ^ code
  }
  return `${text.length.toString(36)}-${(first >>> 0).toString(36)}-${(second >>> 0).toString(36)}`
}

function firstStableValue(...values) {
  return values.find((value) => value !== undefined && value !== null && String(value).trim() !== '')
}

function isLocalReceiptDirectFile(file) {
  if (file?.verifiedLocalFile === true || file?.retainedLocalFile === true || file?.referencedLocalFile === true) return true
  const url = String(firstStableValue(file?.url, file?.downloadUrl, file?.uri) || '').trim()
  if (!url) return false
  try {
    return /^\/api\/local-files\/(?:verified|retained|referenced)\//.test(
      new URL(url, 'http://local.invalid').pathname,
    )
  } catch {
    return false
  }
}

function localReceiptPathIdentity(artifact, file) {
  if (!isLocalReceiptDirectFile(file)) return ''
  return verifiedLocalFileIdentity(file, artifact)
}

export function previewArtifactTabId(artifact) {
  const file = artifact?.directFile
  if (file) {
    const localPathIdentity = localReceiptPathIdentity(artifact, file)
    if (localPathIdentity) return `file:local-${localPathIdentity}`
    const fileIdentity = firstStableValue(
      file.id,
      file.uri,
      file.path,
      file.fullPath,
      file.sourcePath,
      file.downloadUrl,
      file.url,
    )
    if (fileIdentity !== undefined) return `file:${String(fileIdentity).trim()}`
    return `file:fallback:${stableIdentityDigest({
      messageId: artifact?.messageId || '',
      type: file.type || artifact?.preview?.type || 'file',
      filename: fallbackArtifactName(artifact),
      path: firstStableValue(file.path, file.fullPath, file.sourcePath, artifact?.path) || '',
      source: firstStableValue(file.source, artifact?.source) || '',
      content: firstStableValue(file.content, artifact?.content) || '',
    })}`
  }

  const artifactIdentity = String(artifact?.artifactIdentity || '').trim()
  if (artifactIdentity) return `artifact:${artifactIdentity}`

  const preview = artifact?.preview
  return `preview:${stableIdentityDigest({
    messageId: artifact?.messageId || '',
    type: preview?.type || 'file',
    filename: fallbackArtifactName(artifact),
    path: firstStableValue(preview?.path, artifact?.path) || '',
    source: firstStableValue(preview?.source, artifact?.source) || '',
    content: firstStableValue(artifact?.content, preview?.content) || '',
  })}`
}

function scopedTabId(id, scopeKey) {
  return scopeKey ? JSON.stringify([scopeKey, id]) : id
}

/** The existing preview registry now owns every right-workspace resource.
 * Never reuse a file or tool from a different backend, owner, session or root. */
export function workspaceScopeKey({ ownerScope, sessionId, draftVersion, workspacePath }) {
  return JSON.stringify([ownerScope || '', sessionId || ['draft', draftVersion || 0], workspacePath || ''])
}

export function readScopedWorkspaceTabs(state, scopeKey) {
  const tabs = (state.previewTabs || []).filter(tab => tab.scopeKey === scopeKey)
  const activeId = state.previewScopeActiveIds?.[scopeKey]
  return { tabs, activeId: tabs.some(tab => tab.id === activeId) ? activeId : tabs.at(-1)?.id || '' }
}

export function mergeScopedWorkspaceTabs(state, scopeKey, tabState) {
  const all = (state.previewTabs || []).filter(tab => tab.scopeKey !== scopeKey)
  const active = tabState.tabs.find(tab => tab.id === tabState.activeId)
  const activeIds = { ...state.previewScopeActiveIds }
  if (active) activeIds[scopeKey] = active.id
  else delete activeIds[scopeKey]
  return {
    ...state,
    previewTabs: [...all, ...tabState.tabs],
    previewScopeActiveIds: activeIds,
    previewActiveId: active?.id || '',
    previewArtifact: active?.artifact || null,
  }
}

export function upsertWorkbenchTool(state, tool, scopeKey, options = {}) {
  if (typeof tool !== 'string' || !tool) return state
  const id = scopedTabId('tool:' + tool, scopeKey)
  const existing = state.tabs.find(tab => tab.id === id)
  const tab = { ...existing, id, scopeKey, kind: 'tool', tool,
    ...(tool === 'diff' && options.mode && (!existing || !options.request) ? { mode: options.mode } : {}),
    ...(tool === 'diff' && options.mode && options.request ? { navigation: { mode: options.mode, request: options.request } } : {}),
    ...(tool === 'browser' && options.url ? { navigation: { url: options.url, request: options.request } } : {}),
  }
  return {
    tabs: existing ? state.tabs.map(item => item.id === id ? tab : item) : [...state.tabs, tab],
    activeId: id,
  }
}

export function consumeWorkbenchNavigation(state, tabId, request, accepted = true) {
  const tab = state.tabs.find(item => item.id === tabId)
  if (!tab?.navigation || tab.navigation.request !== request) return state
  const { navigation, ...rest } = tab
  const next = tab.tool === 'diff' && accepted && navigation.mode ? { ...rest, mode: navigation.mode } : rest
  return { ...state, tabs: state.tabs.map(item => item === tab ? next : item) }
}

export function createPreviewTab(artifact, scopeKey = '') {
  if (!artifact) return null
  const file = artifact.directFile
  if (file) {
    const filename = fallbackArtifactName(artifact)
    const type = normalizeDirectFileType(file, filename)
    return {
      id: scopedTabId(previewArtifactTabId(artifact), scopeKey),
      ...(scopeKey ? { scopeKey, kind: 'artifact' } : {}),
      artifact,
      preview: {
        type,
        filename,
        label: type.toUpperCase(),
        summary: file.summary || file.mimeType || '',
      },
    }
  }

  const preview = artifact.preview || {}
  return {
    id: scopedTabId(previewArtifactTabId(artifact), scopeKey),
    ...(scopeKey ? { scopeKey, kind: 'artifact' } : {}),
    artifact,
    preview: {
      type: preview.type || 'file',
      filename: fallbackArtifactName(artifact),
      label: preview.label || String(preview.type || 'file').toUpperCase(),
      summary: preview.summary || '',
    },
  }
}

export function createPreviewTabState(artifact) {
  const tab = createPreviewTab(artifact)
  return tab ? { tabs: [tab], activeId: tab.id } : { tabs: [], activeId: '' }
}

export function upsertPreviewTab(state, artifact, scopeKey = '') {
  const tab = createPreviewTab(artifact, scopeKey)
  if (!tab) return state
  const index = state.tabs.findIndex((item) => item.id === tab.id)
  if (index < 0) return { tabs: [...state.tabs, tab], activeId: tab.id }
  if (state.tabs[index].artifact === artifact && state.activeId === tab.id) return state
  const tabs = [...state.tabs]
  tabs[index] = tab
  return { tabs, activeId: tab.id }
}

export function activatePreviewTab(state, tabId) {
  if (state.activeId === tabId || !state.tabs.some((tab) => tab.id === tabId)) return state
  return { ...state, activeId: tabId }
}

export function removePreviewTab(state, tabId) {
  const index = state.tabs.findIndex((tab) => tab.id === tabId)
  if (index < 0) return state
  const tabs = state.tabs.filter((tab) => tab.id !== tabId)
  if (!tabs.length) return { tabs: [], activeId: '' }
  if (state.activeId !== tabId) return { tabs, activeId: state.activeId }
  const adjacent = tabs[Math.min(index, tabs.length - 1)]
  return { tabs, activeId: adjacent.id }
}
