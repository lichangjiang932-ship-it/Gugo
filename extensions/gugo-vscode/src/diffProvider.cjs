'use strict'

const fs = require('node:fs')
const path = require('node:path')

const GUGO_DIFF_SCHEME = 'gugo-diff'
const MAX_STORED_DIFFS = 64
const MAX_DIFF_CONTENT_CHARS = 256_000

function safeReadFileText(filePath) {
  const target = String(filePath || '').trim()
  if (!target) return ''
  try {
    return fs.readFileSync(target, 'utf8').slice(0, MAX_DIFF_CONTENT_CHARS)
  } catch {
    return ''
  }
}

function applyProposedEdit(beforeText, toolName, args = {}) {
  const name = String(toolName || '').trim()
  if (name === 'write_file') {
    return typeof args.content === 'string' ? args.content : beforeText
  }
  if (name === 'edit_file') {
    const oldStr = typeof args.old_string === 'string'
      ? args.old_string
      : (typeof args.target === 'string' ? args.target : '')
    const newStr = typeof args.new_string === 'string'
      ? args.new_string
      : (typeof args.replacement === 'string' ? args.replacement : '')
    if (oldStr && beforeText.includes(oldStr)) {
      return args.replace_all === true
        ? beforeText.split(oldStr).join(newStr)
        : beforeText.replace(oldStr, newStr)
    }
    return newStr || beforeText
  }
  if (typeof args.afterContent === 'string') return args.afterContent
  if (typeof args.content === 'string') return args.content
  return beforeText
}

function buildDiffUri(vscodeApi, side, diffId, filePath) {
  const base = path.basename(String(filePath || 'file.txt')) || 'file.txt'
  const uriPath = `/${side}/${encodeURIComponent(diffId)}/${encodeURIComponent(base)}`
  if (typeof vscodeApi?.Uri?.parse === 'function') {
    return vscodeApi.Uri.parse(`${GUGO_DIFF_SCHEME}:${uriPath}`)
  }
  return { scheme: GUGO_DIFF_SCHEME, path: uriPath, toString: () => `${GUGO_DIFF_SCHEME}:${uriPath}` }
}

function createGugoDiffProvider(vscodeApi, { readFileFn = safeReadFileText } = {}) {
  const entries = new Map()
  const listeners = new Set()
  let lastDiffId = null

  function emitChange(uri) {
    for (const listener of listeners) {
      try { listener(uri) } catch { /* ignore listener errors */ }
    }
  }

  function evictOverflow() {
    while (entries.size > MAX_STORED_DIFFS) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  function captureEdit({
    diffId,
    filePath = '',
    toolName = '',
    args = {},
    beforeContent = null,
    afterContent = null,
    title = '',
  } = {}) {
    const id = String(diffId || '').trim()
    const targetPath = String(filePath || args?.path || args?.filePath || '').trim()
    if (!id || !targetPath) return null
    const before = typeof beforeContent === 'string'
      ? beforeContent.slice(0, MAX_DIFF_CONTENT_CHARS)
      : readFileFn(targetPath)
    const after = typeof afterContent === 'string'
      ? afterContent.slice(0, MAX_DIFF_CONTENT_CHARS)
      : applyProposedEdit(before, toolName, args).slice(0, MAX_DIFF_CONTENT_CHARS)
    const baseName = path.basename(targetPath) || targetPath
    const leftUri = buildDiffUri(vscodeApi, 'before', id, targetPath)
    const rightUri = buildDiffUri(vscodeApi, 'after', id, targetPath)
    const record = {
      id,
      filePath: targetPath,
      title: String(title || `Gugo Diff · ${baseName}`),
      before,
      after,
      leftUri,
      rightUri,
    }
    entries.set(id, record)
    lastDiffId = id
    evictOverflow()
    emitChange(leftUri)
    emitChange(rightUri)
    return record
  }

  return {
    scheme: GUGO_DIFF_SCHEME,
    onDidChange(listener) {
      if (typeof listener === 'function') listeners.add(listener)
      return { dispose() { listeners.delete(listener) } }
    },
    provideTextDocumentContent(uri) {
      const raw = typeof uri === 'string' ? uri : String(uri?.path || uri?.toString?.() || '')
      const normalized = raw.replace(new RegExp(`^${GUGO_DIFF_SCHEME}:`, 'u'), '')
      const match = normalized.match(/^\/(before|after)\/([^/]+)\//u)
      if (!match) return ''
      const side = match[1]
      const diffId = decodeURIComponent(match[2])
      const record = entries.get(diffId)
      if (!record) return ''
      return side === 'before' ? record.before : record.after
    },
    captureEdit,
    getDiff(diffId) {
      return entries.get(String(diffId || '').trim()) || null
    },
    getLastDiffId() {
      return lastDiffId
    },
    async openDiff(diffId = lastDiffId) {
      const record = entries.get(String(diffId || '').trim())
      if (!record) return false
      await vscodeApi.commands.executeCommand(
        'vscode.diff',
        record.leftUri,
        record.rightUri,
        record.title,
      )
      return true
    },
  }
}

module.exports = {
  GUGO_DIFF_SCHEME,
  applyProposedEdit,
  createGugoDiffProvider,
}
