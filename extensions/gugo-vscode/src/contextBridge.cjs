'use strict'

const fs = require('node:fs')
const path = require('node:path')

const MAX_DIAGNOSTICS = 40
const MAX_PICKED_FILES = 10
const MAX_FILE_SNIPPET_CHARS = 8_000
const SEVERITY_LABELS = Object.freeze({
  0: 'error',
  1: 'warning',
  2: 'info',
  3: 'hint',
})

function severityName(value) {
  if (typeof value === 'string') return value.toLowerCase()
  return SEVERITY_LABELS[Number(value)] || 'warning'
}

function collectWorkspaceDiagnostics(vscodeApi, { maxItems = MAX_DIAGNOSTICS, includeWarnings = true } = {}) {
  const raw = typeof vscodeApi?.languages?.getDiagnostics === 'function'
    ? vscodeApi.languages.getDiagnostics()
    : []
  const activePath = String(vscodeApi?.window?.activeTextEditor?.document?.uri?.fsPath || '')
  const maxSeverity = includeWarnings ? 1 : 0
  const items = []
  for (const pair of Array.isArray(raw) ? raw : []) {
    if (!Array.isArray(pair) || pair.length < 2) continue
    const [uri, diagnostics] = pair
    const filePath = String(uri?.fsPath || uri?.path || uri || '').trim()
    if (!filePath) continue
    for (const diag of Array.isArray(diagnostics) ? diagnostics : []) {
      const severityNum = Number(diag?.severity ?? 0)
      if (Number.isFinite(severityNum) && severityNum > maxSeverity) continue
      const start = diag?.range?.start || {}
      const code = typeof diag?.code === 'object' && diag.code !== null ? diag.code.value : diag?.code
      items.push({
        filePath,
        line: Number(start.line ?? 0) + 1,
        column: Number(start.character ?? 0) + 1,
        severity: severityName(diag?.severity ?? 0),
        severityRank: Number.isFinite(severityNum) ? severityNum : 1,
        source: String(diag?.source || '').trim(),
        code: code != null ? String(code) : '',
        message: String(diag?.message || '').trim(),
      })
    }
  }
  items.sort((left, right) => {
    const leftActive = left.filePath === activePath ? 0 : 1
    const rightActive = right.filePath === activePath ? 0 : 1
    if (leftActive !== rightActive) return leftActive - rightActive
    if (left.severityRank !== right.severityRank) return left.severityRank - right.severityRank
    if (left.filePath !== right.filePath) return left.filePath.localeCompare(right.filePath)
    return left.line - right.line
  })
  return items.slice(0, maxItems)
}

function formatDiagnosticsBlock(diagnostics = []) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return ''
  const lines = diagnostics.map((item) => {
    const meta = [item.severity.toUpperCase(), item.source, item.code].filter(Boolean).join(' ')
    return `- ${item.filePath}:${item.line}:${item.column} [${meta}] ${item.message}`
  })
  return ['[VS Code Diagnostics]', ...lines].join('\n')
}

function buildDiagnosticsFixPrompt(vscodeApi, { includeWarnings = true } = {}) {
  const diagnostics = collectWorkspaceDiagnostics(vscodeApi, { includeWarnings })
  if (diagnostics.length === 0) return null
  return {
    intentMode: 'execute',
    diagnostics,
    prompt: [
      `Fix the following ${diagnostics.length} live VS Code workspace diagnostic(s) and verify the build/tests pass:`,
      '',
      formatDiagnosticsBlock(diagnostics),
    ].join('\n'),
  }
}

async function readContextFile(vscodeApi, uri, maxChars = MAX_FILE_SNIPPET_CHARS) {
  const filePath = String(uri?.fsPath || uri?.path || uri || '').trim()
  if (!filePath) return null
  let content = ''
  let languageId = ''
  try {
    if (typeof vscodeApi?.workspace?.openTextDocument === 'function') {
      const doc = await vscodeApi.workspace.openTextDocument(uri)
      content = typeof doc?.getText === 'function' ? doc.getText() : ''
      languageId = String(doc?.languageId || '')
    } else {
      content = fs.readFileSync(filePath, 'utf8')
    }
  } catch {
    try { content = fs.readFileSync(filePath, 'utf8') } catch { content = '' }
  }
  return {
    filePath,
    label: path.basename(filePath) || filePath,
    languageId,
    content: String(content || '').slice(0, maxChars),
  }
}

async function pickWorkspaceContextFiles(vscodeApi, { workspaceRoot = '', maxFiles = MAX_PICKED_FILES } = {}) {
  if (typeof vscodeApi?.workspace?.findFiles !== 'function' || typeof vscodeApi?.window?.showQuickPick !== 'function') {
    return []
  }
  const uris = await vscodeApi.workspace.findFiles('**/*', '**/{node_modules,.git,dist,build,.next}/**', 200)
  const items = (Array.isArray(uris) ? uris : []).map((uri) => {
    const fsPath = String(uri?.fsPath || uri?.path || uri || '')
    const rel = workspaceRoot && fsPath.startsWith(workspaceRoot)
      ? fsPath.slice(workspaceRoot.length).replace(/^[\\/]+/u, '')
      : path.basename(fsPath)
    return {
      label: path.basename(fsPath) || fsPath,
      description: rel,
      uri,
    }
  })
  if (items.length === 0) return []
  const picked = await vscodeApi.window.showQuickPick(items, {
    canPickMany: true,
    placeHolder: 'Select workspace files to attach to Gugo context',
  })
  if (!Array.isArray(picked) || picked.length === 0) return []
  const resolved = []
  for (const item of picked.slice(0, maxFiles)) {
    const file = await readContextFile(vscodeApi, item.uri)
    if (file) resolved.push(file)
  }
  return resolved
}

function formatAttachedContextPrompt(prompt, { attachedFiles = [], diagnostics = [] } = {}) {
  const sections = []
  if (Array.isArray(attachedFiles) && attachedFiles.length > 0) {
    sections.push('[Attached Workspace Context Files]')
    for (const file of attachedFiles.slice(0, MAX_PICKED_FILES)) {
      sections.push(`File: ${file.filePath}\n\`\`\`${file.languageId || ''}\n${file.content || ''}\n\`\`\``)
    }
  }
  const diagBlock = formatDiagnosticsBlock(diagnostics)
  if (diagBlock) sections.push(diagBlock)
  if (sections.length === 0) return String(prompt || '').trim()
  return `${sections.join('\n\n')}\n\n[User Request]\n${String(prompt || '').trim()}`
}

module.exports = {
  buildDiagnosticsFixPrompt,
  collectWorkspaceDiagnostics,
  formatAttachedContextPrompt,
  formatDiagnosticsBlock,
  pickWorkspaceContextFiles,
}
