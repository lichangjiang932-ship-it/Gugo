'use strict'

const crypto = require('node:crypto')
const { createGugoIdeClient } = require('./gugoClient.cjs')
const { buildWebviewHtml } = require('./webviewHtml.cjs')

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

function createGugoController(vscodeApi, { fetchImpl = globalThis.fetch } = {}) {
  const sessionId = `vscode-${crypto.randomUUID()}`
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

  function postToView(message) {
    webviewView?.webview?.postMessage?.(message)
  }

  async function cancelActiveTurn() {
    if (!activeRun) return { cancelled: false }
    const { client, turnId, controller } = activeRun
    controller.abort()
    try {
      await client.cancelTurn({ sessionId, turnId })
    } catch {
      // Best-effort cancellation when server has already settled the turn.
    }
    postToView({ type: 'status', text: 'Turn cancelled.' })
    return { cancelled: true, turnId }
  }

  async function runPrompt(content, { intentMode = 'auto' } = {}) {
    const trimmed = String(content || '').trim()
    if (!trimmed) return null
    if (activeRun) await cancelActiveTurn()
    const config = readConfig()
    const client = createGugoIdeClient({
      serverUrl: config.serverUrl,
      accessToken: config.accessToken,
      fetchImpl,
    })
    const workspacePath = config.includeWorkspacePath ? activeWorkspacePath(vscodeApi) : ''
    const controller = new AbortController()
    postToView({ type: 'userMessage', text: trimmed })
    let turnId = null
    try {
      const started = await client.startTurn({
        sessionId,
        content: trimmed,
        workspacePath,
        intentMode,
      }, { signal: controller.signal })
      turnId = started.turnId
      activeRun = { client, turnId, controller }
      const terminal = await client.streamTurn({
        sessionId,
        turnId,
        signal: controller.signal,
        onEvent(event) {
          if (event?.type === 'assistant.delta') {
            const delta = event?.payload?.delta ?? event?.payload?.text ?? ''
            if (delta) postToView({ type: 'assistantDelta', delta: String(delta) })
          } else if (event?.type === 'tool.started') {
            postToView({ type: 'status', text: `Running tool: ${event?.payload?.name || 'tool'}` })
          }
        },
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
          void runPrompt(message.content)
        } else if (message?.type === 'cancelTurn') {
          void cancelActiveTurn()
        } else if (message?.type === 'openWebWorkspace') {
          void vscodeApi.commands.executeCommand('gugo.openWebWorkspace')
        }
      })
    },
  }

  return {
    sessionId,
    provider,
    readConfig,
    runPrompt,
    cancelActiveTurn,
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
    vscodeApi.commands.registerCommand('gugo.openChat', () => vscodeApi.commands.executeCommand('gugo.chatView.focus')),
    vscodeApi.commands.registerCommand('gugo.explainSelection', () => controller.runEditorCommand('explain')),
    vscodeApi.commands.registerCommand('gugo.fixSelection', () => controller.runEditorCommand('fix')),
    vscodeApi.commands.registerCommand('gugo.reviewActiveFile', () => controller.runEditorCommand('reviewFile')),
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
