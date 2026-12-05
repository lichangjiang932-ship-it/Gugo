import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const EXT_ROOT = path.resolve(import.meta.dirname, '..', 'extensions', 'gugo-vscode')
const { activate } = require(path.join(EXT_ROOT, 'src', 'extension.cjs'))
const { createGugoIdeClient, normalizeServerUrl } = require(path.join(EXT_ROOT, 'src', 'gugoClient.cjs'))
const { buildWebviewHtml } = require(path.join(EXT_ROOT, 'src', 'webviewHtml.cjs'))

test('VS Code extension manifest declares valid views, commands, menus, keybindings, and existing entry files', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'gugo-vscode')
  assert.ok(fs.existsSync(path.join(EXT_ROOT, manifest.main)), 'extension main entry must exist')
  const iconPath = manifest.contributes.viewsContainers.activitybar[0].icon
  assert.ok(fs.existsSync(path.join(EXT_ROOT, iconPath)), 'activitybar SVG icon must exist')

  const commandIds = new Set(manifest.contributes.commands.map((c) => c.command))
  for (const required of [
    'gugo.openChat',
    'gugo.explainSelection',
    'gugo.fixSelection',
    'gugo.reviewActiveFile',
    'gugo.fixDiagnostics',
    'gugo.pickContextFiles',
    'gugo.viewLastDiff',
    'gugo.cancelTurn',
    'gugo.openWebWorkspace',
  ]) {
    assert.ok(commandIds.has(required), `missing command ${required}`)
  }
  for (const menu of manifest.contributes.menus['editor/context']) {
    assert.ok(commandIds.has(menu.command), `menu command ${menu.command} must be declared`)
  }
  for (const binding of manifest.contributes.keybindings) {
    assert.ok(commandIds.has(binding.command), `keybinding command ${binding.command} must be declared`)
  }
})

test('VS Code extension rejects unsafe server URLs and generates strict CSP-nonce webview HTML', () => {
  assert.throws(() => normalizeServerUrl('file:///etc/passwd'), { code: 'GUGO_VSCODE_URL_INVALID' })
  assert.throws(() => normalizeServerUrl('javascript:alert(1)'), { code: 'GUGO_VSCODE_URL_INVALID' })
  assert.throws(() => normalizeServerUrl('http://user:pass@127.0.0.1:5173'), { code: 'GUGO_VSCODE_URL_INVALID' })
  assert.equal(normalizeServerUrl('http://127.0.0.1:5173').toString(), 'http://127.0.0.1:5173/')

  const html = buildWebviewHtml({ serverUrl: 'http://127.0.0.1:5173', nonce: 'testnonce123' })
  assert.match(html, /default-src 'none'; style-src 'nonce-testnonce123'; script-src 'nonce-testnonce123';/u)
  assert.equal(html.includes('ymak_'), false)
})

test('VS Code extension streams live SSE turns, attaches workspace/selection context, and cancels turns', async (t) => {
  const requests = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const body = rawBody ? JSON.parse(rawBody) : null
      requests.push({ method: req.method, path: url.pathname, auth: req.headers.authorization || '', body })
      if (req.method === 'GET' && url.pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/turns/run') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ turn: { id: 'turn-vscode-1', sessionId: body.sessionId } }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/turns/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const emit = (type, payload, sequence) => {
          res.write(`event: turn_event\ndata: ${JSON.stringify({ v: 1, type: 'turn.event', event: { type, payload, sequence } })}\n\n`)
        }
        emit('tool.started', { name: 'read_file' }, 0)
        emit('assistant.delta', { delta: 'Fixed ' }, 1)
        emit('assistant.delta', { delta: 'cleanly.' }, 2)
        emit('turn.completed', { text: 'Fixed cleanly.' }, 3)
        res.end()
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/turns/turn-vscode-1/cancel') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, turn: { id: 'turn-vscode-1', status: 'cancelled' } }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()
  const serverUrl = `http://127.0.0.1:${port}`

  const registeredCommands = new Map()
  const webviewMessages = []
  let registeredProvider = null
  const executed = []
  const openedExternal = []
  const vscodeApi = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: '/workspace/demo-repo' } }],
      getConfiguration: () => ({
        get(key, fallback) {
          if (key === 'serverUrl') return serverUrl
          if (key === 'accessToken') return 'ymak_test_token'
          if (key === 'includeWorkspacePath') return true
          return fallback
        },
      }),
    },
    window: {
      activeTextEditor: {
        document: {
          uri: { fsPath: '/workspace/demo-repo/src/app.js' },
          languageId: 'javascript',
          getText: () => 'export const broken = () => null',
        },
        selection: { start: { line: 9 }, end: { line: 11 } },
      },
      registerWebviewViewProvider(id, provider) {
        registeredProvider = { id, provider }
        return { dispose() {} }
      },
      showInformationMessage() {},
    },
    commands: {
      registerCommand(name, handler) {
        registeredCommands.set(name, handler)
        return { dispose() {} }
      },
      async executeCommand(name) {
        executed.push(name)
      },
    },
    env: {
      async openExternal(uri) { openedExternal.push(uri) },
    },
    Uri: { parse: (value) => value },
  }

  const context = { subscriptions: [] }
  activate(context, { vscodeApi })
  assert.equal(registeredProvider.id, 'gugo.chatView')
  assert.equal(context.subscriptions.length, 10)

  // Mount the webview provider
  const view = {
    webview: {
      options: null,
      html: '',
      postMessage(msg) { webviewMessages.push(msg) },
      onDidReceiveMessage() {},
    },
  }
  registeredProvider.provider.resolveWebviewView(view)
  assert.equal(view.webview.options.enableScripts, true)
  assert.match(view.webview.html, /Content-Security-Policy/u)

  // Run fixSelection editor command end-to-end against real HTTP+SSE mock server
  const run = await registeredCommands.get('gugo.fixSelection')()
  assert.equal(run.turnId, 'turn-vscode-1')
  assert.equal(run.terminal.type, 'turn.completed')
  assert.ok(executed.includes('gugo.chatView.focus'))

  const runReq = requests.find((r) => r.path === '/api/turns/run')
  assert.equal(runReq.auth, 'Bearer ymak_test_token')
  assert.equal(runReq.body.workspacePath, '/workspace/demo-repo')
  assert.equal(runReq.body.intentMode, 'execute')
  assert.match(runReq.body.content, /\/workspace\/demo-repo\/src\/app\.js \(lines 10-12\)/u)
  assert.match(runReq.body.content, /export const broken/u)

  const deltas = webviewMessages.filter((m) => m.type === 'assistantDelta').map((m) => m.delta).join('')
  assert.equal(deltas, 'Fixed cleanly.')
  assert.ok(webviewMessages.some((m) => m.type === 'status' && m.text.includes('read_file')))
  assert.ok(webviewMessages.some((m) => m.type === 'turnFinished' && m.terminalType === 'turn.completed'))

  // Verify openWebWorkspace and client health/cancel endpoints
  await registeredCommands.get('gugo.openWebWorkspace')()
  assert.deepEqual(openedExternal, [serverUrl])

  const client = createGugoIdeClient({ serverUrl, accessToken: 'ymak_test_token' })
  assert.deepEqual(await client.health(), { ok: true })
  const cancelled = await client.cancelTurn({ sessionId: run.sessionId, turnId: 'turn-vscode-1' })
  assert.equal(cancelled.ok, true)
})

test('VS Code extension supports inline vscode.diff, live diagnostics, multi-file context picking, and sidebar approvals', async (t) => {
  const requests = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const body = rawBody ? JSON.parse(rawBody) : null
      requests.push({ method: req.method, path: url.pathname, body })
      if (req.method === 'POST' && url.pathname === '/api/turns/run') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ turn: { id: 'turn-ide-2', sessionId: body.sessionId } }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/turns/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const emit = (type, payload, sequence) => {
          res.write(`event: turn_event\ndata: ${JSON.stringify({ v: 1, type: 'turn.event', event: { type, payload, sequence } })}\n\n`)
        }
        emit('approval.required', {
          approvalId: 'appr-42',
          toolName: 'edit_file',
          summary: 'Update src/math.js',
          beforeContent: 'export const add = (a, b) => a - b\n',
          args: { path: '/workspace/demo/src/math.js', old_string: 'a - b', new_string: 'a + b' },
        }, 0)
        emit('tool.result', {
          toolCallId: 'tc-1',
          name: 'edit_file',
          path: '/workspace/demo/src/math.js',
          beforeContent: 'export const add = (a, b) => a - b\n',
          afterContent: 'export const add = (a, b) => a + b\n',
        }, 1)
        emit('turn.completed', { text: 'Patched src/math.js.' }, 2)
        res.end()
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/approvals/appr-42/decide') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, id: 'appr-42', decision: body.decision }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/approvals') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ approvals: [{ id: 'appr-42', status: 'pending' }] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()
  const serverUrl = `http://127.0.0.1:${port}`

  const registeredCommands = new Map()
  const executedCommands = []
  const webviewMessages = []
  let registeredDiffProvider = null
  let registeredViewProvider = null
  let onMessageHandler = null

  const vscodeApi = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: '/workspace/demo' } }],
      getConfiguration: () => ({
        get(key, fallback) {
          if (key === 'serverUrl') return serverUrl
          if (key === 'includeWorkspacePath') return true
          return fallback
        },
      }),
      registerTextDocumentContentProvider(scheme, provider) {
        registeredDiffProvider = { scheme, provider }
        return { dispose() {} }
      },
      async findFiles() {
        return [{ fsPath: '/workspace/demo/src/math.js' }, { fsPath: '/workspace/demo/src/index.js' }]
      },
      async openTextDocument(uri) {
        return {
          languageId: 'javascript',
          getText: () => (uri.fsPath.endsWith('math.js')
            ? 'export const add = (a, b) => a - b'
            : 'import { add } from "./math.js"'),
        }
      },
    },
    languages: {
      getDiagnostics() {
        return [
          [
            { fsPath: '/workspace/demo/src/math.js' },
            [{ severity: 0, range: { start: { line: 0, character: 28 } }, source: 'ts', code: 'TS2322', message: 'Wrong operator' }],
          ],
        ]
      },
    },
    window: {
      activeTextEditor: { document: { uri: { fsPath: '/workspace/demo/src/math.js' } } },
      registerWebviewViewProvider(id, provider) {
        registeredViewProvider = { id, provider }
        return { dispose() {} }
      },
      async showQuickPick(items) {
        return items.slice(0, 2)
      },
      showInformationMessage() {},
    },
    commands: {
      registerCommand(name, handler) {
        registeredCommands.set(name, handler)
        return { dispose() {} }
      },
      async executeCommand(name, ...args) {
        executedCommands.push({ name, args })
      },
    },
    env: { async openExternal() {} },
    Uri: { parse: (value) => ({ scheme: value.split(':')[0], path: value.slice(value.indexOf(':') + 1), toString: () => value }) },
  }

  const context = { subscriptions: [] }
  const { controller } = activate(context, { vscodeApi })
  assert.equal(registeredDiffProvider.scheme, 'gugo-diff')
  assert.equal(context.subscriptions.length, 11)

  registeredViewProvider.provider.resolveWebviewView({
    webview: {
      options: null,
      html: '',
      postMessage(msg) { webviewMessages.push(msg) },
      onDidReceiveMessage(handler) { onMessageHandler = handler },
    },
  })

  // 1. Multi-file context picker attaches chips and feeds snippets into subsequent prompts
  const picked = await registeredCommands.get('gugo.pickContextFiles')()
  assert.equal(picked.length, 2)
  assert.ok(webviewMessages.some((m) => m.type === 'contextFilesUpdated' && m.files.length === 2))

  // 2. Live diagnostics command runs with diagnostics + attached files and receives approval + diff events
  const diagRun = await registeredCommands.get('gugo.fixDiagnostics')()
  assert.equal(diagRun.turnId, 'turn-ide-2')
  const turnBody = requests.find((r) => r.path === '/api/turns/run').body
  assert.match(turnBody.content, /\[Attached Workspace Context Files\]/u)
  assert.match(turnBody.content, /src\/math\.js/u)
  assert.match(turnBody.content, /\[VS Code Diagnostics\]/u)
  assert.match(turnBody.content, /TS2322/u)

  // 3. Approval card + pending diff + completed diff rendered and inspectable via vscode.diff
  const approvalMsg = webviewMessages.find((m) => m.type === 'approvalRequired')
  assert.ok(approvalMsg)
  assert.equal(approvalMsg.approval.approvalId, 'appr-42')
  assert.ok(approvalMsg.approval.diffId)
  const diffRecord = controller.diffProvider.getDiff(approvalMsg.approval.diffId)
  assert.equal(registeredDiffProvider.provider.provideTextDocumentContent(diffRecord.leftUri), 'export const add = (a, b) => a - b\n')
  assert.equal(registeredDiffProvider.provider.provideTextDocumentContent(diffRecord.rightUri), 'export const add = (a, b) => a + b\n')

  await registeredCommands.get('gugo.viewLastDiff')()
  const diffCall = executedCommands.find((c) => c.name === 'vscode.diff')
  assert.ok(diffCall, 'gugo.viewLastDiff must invoke native vscode.diff')

  // 4. Sidebar approval decision roundtrips cleanly to POST /api/approvals/:id/decide
  await controller.decideApproval('appr-42', 'approve', { remember: true })
  const decideReq = requests.find((r) => r.path === '/api/approvals/appr-42/decide')
  assert.deepEqual(decideReq.body, { decision: 'approve', remember: true })
  assert.ok(webviewMessages.some((m) => m.type === 'approvalResolved' && m.approvalId === 'appr-42'))

  // Also verify webview message handler triggers removeContextFile cleanly
  onMessageHandler({ type: 'removeContextFile', filePath: '/workspace/demo/src/index.js' })
  assert.equal(webviewMessages.at(-1).type, 'contextFilesUpdated')
  assert.equal(webviewMessages.at(-1).files.length, 1)

  const client = createGugoIdeClient({ serverUrl })
  const listed = await client.listApprovals()
  assert.equal(listed.approvals.length, 1)
})
