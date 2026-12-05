'use strict'

const crypto = require('node:crypto')
const { createGugoIdeClient } = require('./gugoClient.cjs')
const { createGugoDiffProvider, GUGO_DIFF_SCHEME } = require('./diffProvider.cjs')
const {
  buildDiagnosticsFixPrompt,
  collectWorkspaceDiagnostics,
  formatAttachedContextPrompt,
  pickWorkspaceContextFiles,
} = require('./contextBridge.cjs')
const { buildWebviewHtml } = require('./webviewHtml.cjs')

const FILE_EDIT_TOOLS = new Set(['write_file', 'edit_file', 'patch_file', 'apply_patch', 'multi_edit'])

function loadVscodeModule() {
  return require('vscode')
}

function activeWorkspacePath(vscodeApi) {
  const folders = vscodeApi.workspace?.workspaceFolders
  return Array.isArray(folders) && folders.length > 0 ? String(folders[0]?.uri?.fsPath || '') : ''
}

function buildEditorContextPrompt(vscodeApi, { mode = 'explain' } = {}) {
  const editor = vscodeApi.window?.activeTextEditor
  if (!editor) return null
  const document = editor.document
  const filePath = String(document?.uri?.fsPath || document?.fileName || '')
  const languageId = String(document?.languageId || '')
  if (mode === 'reviewFile') {
    const content = typeof document?.getText === 'function' ? document.getText() : ''
    const snippet = content.slice(0, 16_000)
    return {
      intentMode: 'answer',
      prompt: [
        `Review this ${languageId || 'source'} file (${filePath}) for bugs, edge cases, and security issues without modifying files:`,
        '```' + languageId,
        snippet,
        '```',
      ].join('\n'),
    }
  }
  const selection = editor.selection
  const selectedText = typeof document?.getText === 'function' ? document.getText(selection) : ''
  if (!selectedText.trim()) return null
  const startLine = Number(selection?.start?.line ?? 0) + 1
  const endLine = Number(selection?.end?.line ?? 0) + 1
  const directive = mode === 'fix'
    ? `Diagnose and fix issues in ${filePath} (lines ${startLine}-${endLine}), then verify the change:`
    : `Explain what this code in ${filePath} (lines ${startLine}-${endLine}) does (read-only analysis, do not modify files):`
  return {
    intentMode: mode === 'fix' ? 'execute' : 'answer',
    prompt: [directive, '```' + languageId, selectedText.slice(0, 12_000), '```'].join('\n'),
  }
}

function normalizeApprovalPayload(payload = {}) {
  const source = payload?.approval && typeof payload.approval === 'object' ? payload.approval : payload
  const approvalId = String(source?.id || source?.approvalId || '').trim()
  if (!approvalId) return null
  const toolName = String(source?.tool || source?.toolName || source?.name || 'tool').trim()
  const args = source?.args && typeof source.args === 'object' ? source.args : {}
  return {
    approvalId,
    toolName,
    args,
    risk: String(source?.risk || source?.riskLevel || 'write').trim(),
    summary: String(source?.summary || source?.reason || `${toolName} requires approval`).trim(),
    filePath: String(args.path || args.filePath || source?.path || '').trim(),
  }
}

function createGugoController(vscodeApi, { fetchImpl = globalThis.fetch } = {}) {
  const sessionId = `vscode-${crypto.randomUUID()}`
  const diffProvider = createGugoDiffProvider(vscodeApi)
  const attachedFiles = new Map()
  const pendingApprovals = new Map()
  let webviewView = null
  let activeRun = null

  function readConfig() {
    const cfg = vscodeApi.workspace?.getConfiguration?.('gugo')
    return {
      serverUrl: String(cfg?.get?.('serverUrl', 'http://127.0.0.1:5173') || 'http://127.0.0.1:5173'),
      accessToken: String(cfg?.get?.('accessToken', '') || ''),
      includeWorkspacePath: cfg?.get?.('includeWorkspacePath', true) !== false,
    }
  }

  function buildClient() {
    const config = readConfig()
    return {
      config,
      client: createGugoIdeClient({
        serverUrl: config.serverUrl,
        accessToken: config.accessToken,
        fetchImpl,
      }),
    }
  }

  function postToView(message) {
    webviewView?.webview?.postMessage?.(message)
  }

  function publishContextFiles() {
    postToView({
      type: 'contextFilesUpdated',
      files: [...attachedFiles.values()].map((file) => ({
        filePath: file.filePath,
        label: file.label,
      })),
    })
  }

  async function pickContextFiles() {
    const picked = await pickWorkspaceContextFiles(vscodeApi, {
      workspaceRoot: activeWorkspacePath(vscodeApi),
    })
    for (const file of picked) attachedFiles.set(file.filePath, file)
    publishContextFiles()
    return [...attachedFiles.values()]
  }

  function removeContextFile(filePath) {
    const removed = attachedFiles.delete(String(filePath || ''))
    if (removed) publishContextFiles()
    return removed
  }

  async function decideApproval(approvalId, decision, { remember = false } = {}) {
    const { client } = buildClient()
    const result = await client.decideApproval({ approvalId, decision, remember })
    pendingApprovals.delete(String(approvalId || ''))
    postToView({ type: 'approvalResolved', approvalId, decision })
    return result
  }

  async function cancelActiveTurn() {
    if (!activeRun) return { cancelled: false }
    const { client, turnId, controller } = activeRun
    controller.abort()
    try {
      await client.cancelTurn({ sessionId, turnId })
    } catch { /* best effort */ }
    postToView({ type: 'status', text: 'Turn cancelled.' })
    return { cancelled: true, turnId }
  }

  function handleStreamEvent(event) {
    const type = String(event?.type || '')
    const payload = event?.payload || {}
    if (type === 'assistant.delta') {
      const delta = payload.delta ?? payload.text ?? ''
      if (delta) postToView({ type: 'assistantDelta', delta: String(delta) })
      return
    }
    if (type === 'tool.started') {
      postToView({ type: 'status', text: `Running tool: ${payload.name || 'tool'}` })
      return
    }
    if (type === 'approval.required' || type === 'tool.approval_required' || type === 'approval.pending') {
      const approval = normalizeApprovalPayload(payload)
      if (!approval) return
      let diffId = null
      if (FILE_EDIT_TOOLS.has(approval.toolName) && approval.filePath) {
        const captured = diffProvider.captureEdit({
          diffId: `approval-${approval.approvalId}`,
          filePath: approval.filePath,
          toolName: approval.toolName,
          args: approval.args,
          beforeContent: typeof payload.beforeContent === 'string' ? payload.beforeContent : null,
          afterContent: typeof payload.afterContent === 'string' ? payload.afterContent : null,
          title: `Pending Edit · ${approval.filePath}`,
        })
        diffId = captured?.id || null
      }
      const entry = { ...approval, diffId }
      pendingApprovals.set(approval.approvalId, entry)
      postToView({ type: 'approvalRequired', approval: entry })
      return
    }
    if (type === 'approval.resolved') {
      const approvalId = String(payload.approvalId || payload.id || '').trim()
      if (approvalId) {
        pendingApprovals.delete(approvalId)
        postToView({ type: 'approvalResolved', approvalId, decision: payload.decision || 'resolved' })
      }
      return
    }
    if (type === 'tool.result' || type === 'tool.completed') {
      const toolName = String(payload.name || payload.tool || '').trim()
      const filePath = String(payload.path || payload.filePath || payload.result?.path || '').trim()
      if (FILE_EDIT_TOOLS.has(toolName) && filePath) {
        const diffId = `edit-${String(payload.toolCallId || event?.sequence || Date.now())}`
        const captured = diffProvider.captureEdit({
          diffId,
          filePath,
          toolName,
          args: payload.args || {},
          beforeContent: typeof payload.beforeContent === 'string' ? payload.beforeContent : null,
          afterContent: typeof payload.afterContent === 'string' ? payload.afterContent : null,
        })
        if (captured) {
          postToView({ type: 'fileEdited', diffId: captured.id, filePath: captured.filePath, title: captured.title })
        }
      }
    }
  }

  async function runPrompt(content, { intentMode = 'auto', includeDiagnostics = false } = {}) {
    const trimmed = String(content || '').trim()
    if (!trimmed) return null
    if (activeRun) await cancelActiveTurn()
    const { config, client } = buildClient()
    const workspacePath = config.includeWorkspacePath ? activeWorkspacePath(vscodeApi) : ''
    const diagnostics = includeDiagnostics ? collectWorkspaceDiagnostics(vscodeApi) : []
    const enrichedPrompt = formatAttachedContextPrompt(trimmed, {
      attachedFiles: [...attachedFiles.values()],
      diagnostics,
    })
    const controller = new AbortController()
    postToView({ type: 'userMessage', text: trimmed })
    let turnId = null
    try {
      const started = await client.startTurn({
        sessionId,
        content: enrichedPrompt,
        workspacePath,
        intentMode,
      }, { signal: controller.signal })
      turnId = started.turnId
      activeRun = { client, turnId, controller }
      const terminal = await client.streamTurn({
        sessionId,
        turnId,
        signal: controller.signal,
        onEvent: handleStreamEvent,
      })
      postToView({ type: 'turnFinished', terminalType: terminal?.type || 'turn.completed' })
      return { sessionId, turnId, terminal }
    } catch (error) {
      postToView({ type: 'turnFinished', error: error?.message || String(error) })
      return { sessionId, turnId, error }
    } finally {
      if (activeRun?.turnId === turnId) activeRun = null
    }
  }

  const provider = {
    resolveWebviewView(view) {
      webviewView = view
      const config = readConfig()
      view.webview.options = { enableScripts: true }
      view.webview.html = buildWebviewHtml({ serverUrl: config.serverUrl })
      view.webview.onDidReceiveMessage((message) => {
        if (message?.type === 'sendPrompt') {
          void runPrompt(message.content, { includeDiagnostics: message.includeDiagnostics === true })
        } else if (message?.type === 'cancelTurn') {
          void cancelActiveTurn()
        } else if (message?.type === 'openWebWorkspace') {
          void vscodeApi.commands.executeCommand('gugo.openWebWorkspace')
        } else if (message?.type === 'pickContextFiles') {
          void pickContextFiles()
        } else if (message?.type === 'removeContextFile') {
          removeContextFile(message.filePath)
        } else if (message?.type === 'fixDiagnostics') {
          void vscodeApi.commands.executeCommand('gugo.fixDiagnostics')
        } else if (message?.type === 'openDiff') {
          void diffProvider.openDiff(message.diffId)
        } else if (message?.type === 'decideApproval') {
          void decideApproval(message.approvalId, message.decision, { remember: message.remember === true })
            .catch((err) => postToView({ type: 'status', text: `Approval error: ${err?.message || err}` }))
        }
      })
      publishContextFiles()
    },
  }

  return {
    sessionId,
    provider,
    diffProvider,
    readConfig,
    runPrompt,
    cancelActiveTurn,
    pickContextFiles,
    removeContextFile,
    decideApproval,
    async runFixDiagnostics() {
      const built = buildDiagnosticsFixPrompt(vscodeApi)
      if (!built) {
        vscodeApi.window?.showInformationMessage?.('No workspace errors or warnings found in VS Code Problems.')
        return null
      }
      await vscodeApi.commands?.executeCommand?.('gugo.chatView.focus')
      return runPrompt(built.prompt, { intentMode: built.intentMode })
    },
    async runEditorCommand(mode) {
      const built = buildEditorContextPrompt(vscodeApi, { mode })
      if (!built) {
        vscodeApi.window?.showInformationMessage?.('Select code or open a file before invoking Gugo.')
        return null
      }
      await vscodeApi.commands?.executeCommand?.('gugo.chatView.focus')
      return runPrompt(built.prompt, { intentMode: built.intentMode })
    },
  }
}

function activate(context, { vscodeApi = loadVscodeModule(), fetchImpl = globalThis.fetch } = {}) {
  const controller = createGugoController(vscodeApi, { fetchImpl })
  const disposables = [
    vscodeApi.window.registerWebviewViewProvider('gugo.chatView', controller.provider),
    ...(typeof vscodeApi.workspace?.registerTextDocumentContentProvider === 'function'
      ? [vscodeApi.workspace.registerTextDocumentContentProvider(GUGO_DIFF_SCHEME, controller.diffProvider)]
      : []),
    vscodeApi.commands.registerCommand('gugo.openChat', () => vscodeApi.commands.executeCommand('gugo.chatView.focus')),
    vscodeApi.commands.registerCommand('gugo.explainSelection', () => controller.runEditorCommand('explain')),
    vscodeApi.commands.registerCommand('gugo.fixSelection', () => controller.runEditorCommand('fix')),
    vscodeApi.commands.registerCommand('gugo.reviewActiveFile', () => controller.runEditorCommand('reviewFile')),
    vscodeApi.commands.registerCommand('gugo.fixDiagnostics', () => controller.runFixDiagnostics()),
    vscodeApi.commands.registerCommand('gugo.pickContextFiles', () => controller.pickContextFiles()),
    vscodeApi.commands.registerCommand('gugo.viewLastDiff', () => controller.diffProvider.openDiff()),
    vscodeApi.commands.registerCommand('gugo.cancelTurn', () => controller.cancelActiveTurn()),
    vscodeApi.commands.registerCommand('gugo.openWebWorkspace', () => {
      const { serverUrl } = controller.readConfig()
      return vscodeApi.env.openExternal(vscodeApi.Uri.parse(serverUrl))
    }),
  ]
  if (Array.isArray(context?.subscriptions)) context.subscriptions.push(...disposables)
  return { controller, disposables }
}

function deactivate() {}

module.exports = {
  activate,
  buildEditorContextPrompt,
  createGugoController,
  deactivate,
}
