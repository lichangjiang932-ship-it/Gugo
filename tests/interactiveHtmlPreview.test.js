import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-interactive-'))
const workspaceRoot = path.join(directory, 'project')
const entry = path.join(workspaceRoot, '测试 page.html')
fs.mkdirSync(workspaceRoot)
fs.writeFileSync(entry, '<title>Interaction</title><input id="name"><button id="go">Run</button><output></output><script type="module" src="./main.js"></script>')
fs.writeFileSync(path.join(workspaceRoot, 'main.js'), `
  import { label } from './label.js'
  document.querySelector('#go').onclick = () => {
    document.querySelector('output').textContent = label + document.querySelector('#name').value
  }
`)
fs.writeFileSync(path.join(workspaceRoot, 'label.js'), "export const label = 'Confirmed: '")
fs.writeFileSync(path.join(workspaceRoot, 'private.txt'), 'not declared')
fs.writeFileSync(path.join(directory, 'outside.html'), 'outside')
process.env.APP_DATA_DIR = directory
process.env.APP_DB_PATH = path.join(directory, 'test.db')
process.env.ARTIFACT_DIR = path.join(directory, 'artifacts')
process.env.WORKSPACE_FS_ENABLED = '0'
process.env.BROWSER_HEADLESS = '1'
// Chromium checks both Windows profile folders before enabling its test port.
if (process.platform === 'win32' && process.env.YMA_TEST_DATA_ROOT) {
  for (const folder of ['Local', 'Roaming']) {
    fs.mkdirSync(path.join(process.env.USERPROFILE, 'AppData', folder), { recursive: true })
  }
}

const { closeDb, createUser, setUserToolPermission } = await import('../server/db.js')
const { grantLocalPath, revokeLocalPath, withTurnProjectDirectory } = await import('../server/services/localFileAccessService.js')
const { openInteractiveHtml } = await import('../server/services/interactiveHtmlPreview.js')
const { executePreviewTool } = await import('../server/services/previewTools.js')
const { listPendingPageFacts, requestPageFacts, resolvePageFacts } = await import('../server/services/previewPageFacts.js')
const { closeBrowserSession, _browserInternals } = await import('../server/adapters/browserAutomation.js')
const { stopAllPreviewServers } = await import('../server/services/previewServerStore.js')
const userId = 'html-test'
createUser({ id: userId, email: 'interactive@example.test' })
const grant = () => grantLocalPath({ userId, rootPath: workspaceRoot, accessMode: 'read_only' })
const scope = { userId, workspaceRoot }

test.after(async () => {
  // Edge's profile services can outlive a killed parent and lock the test
  // files. Let the browser flush them and acknowledge shutdown before cleanup.
  const session = _browserInternals.currentSession(userId)
  try {
    if (session) {
      assert.equal(path.dirname(session.profileDir), path.join(directory, 'browser-profiles'))
      const exited = once(session.child, 'exit', { signal: AbortSignal.timeout(45_000) })
      await session.client.request('Browser.close')
      session.client.close()
      await exited
    }
  } finally {
    closeBrowserSession(userId)
    await stopAllPreviewServers()
    closeDb()
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
})

test('static preview limits paths and rechecks live grants and tool permissions', async () => {
  const permission = grant()
  const open = url => openInteractiveHtml({ ...scope, url })
  for (const url of ['../outside.html', 'file://remote/share/index.html', '//remote/share/index.html', 'javascript:alert(1)//a.html']) {
    await assert.rejects(open(url))
  }
  assert.equal(await open('https://example.org/foo.html'), null)
  const preview = await open(pathToFileURL(entry).href + '?demo=1#test')
  try {
    assert.match(preview.url, /^http:\/\/127\.0\.0\.1:\d+\//)
    assert.match(preview.url, /\?demo=1#test$/)
    const response = await fetch(preview.url)
    assert.match(response.headers.get('content-security-policy'), /sandbox allow-scripts/)
    assert.match(await response.text(), /Interaction/)
    assert.equal((await fetch(new URL('label.js', preview.url))).status, 200)
    assert.equal((await fetch(new URL('private.txt', preview.url))).status, 403)
    assert.equal((await fetch(new URL('/main.js', preview.url))).status, 403)
    assert.equal((await fetch(preview.url, { method: 'POST' })).status, 403)
    setUserToolPermission({ userId, toolName: 'read_file', enabled: false })
    assert.equal((await fetch(preview.url)).status, 403)
    setUserToolPermission({ userId, toolName: 'read_file', enabled: true })
    assert.ok(revokeLocalPath({ userId, id: permission.id }))
    assert.equal((await fetch(preview.url)).status, 403)
  } finally {
    preview.close()
  }
  await assert.rejects(fetch(preview.url))
})

test('preview panel opens a local file without launch.json and releases it on stop', async () => {
  grant()
  let loaded
  const requestFacts = async ({ ops }) => {
    loaded = ops[0].url
    assert.match(await (await fetch(loaded)).text(), /Interaction/)
    return { ok: true, results: [{ kind: 'navigate', ok: true }] }
  }
  const result = await executePreviewTool('preview_navigate', { url: entry }, { ...scope, requestFacts })
  assert.equal(result.ok, true, result.error)
  await executePreviewTool('preview_stop_server', {}, scope)
  await assert.rejects(fetch(loaded))
})

async function pendingNavigation(options = {}) {
  const context = { ...scope, ...options }
  let notify
  const queued = new Promise(resolve => { notify = resolve })
  const result = executePreviewTool('preview_navigate', { url: entry }, {
    ...context,
    requestFacts(request) {
      const pending = requestPageFacts(request)
      notify(listPendingPageFacts(context).at(-1))
      return pending
    },
  })
  const request = await Promise.race([queued, result])
  assert.ok(request?.id, request?.error)
  return {
    url: request.ops[0].url,
    result,
    respond(ok = true) {
      const results = [{ kind: 'navigate', ok }]
      return resolvePageFacts({ ...context, id: request.id, result: { results } }).matched
    },
  }
}

test('stopping a pending navigation revokes the URL and discards a late reply', async () => {
  grant()
  const pending = await pendingNavigation()
  assert.equal((await fetch(pending.url)).status, 200)
  const other = requestPageFacts({ ...scope, ops: [{ kind: 'console' }] })
  const consoleRequest = listPendingPageFacts(scope).find(request => request.ops[0].kind === 'console')
  await executePreviewTool('preview_stop_server', {}, scope)
  assert.equal(resolvePageFacts({ ...scope, id: consoleRequest.id, result: { results: [] } }).matched, true)
  assert.equal((await other).ok, true)
  assert.equal(pending.respond(), false)
  assert.equal((await pending.result).code, 'PREVIEW_ABORTED')
  await assert.rejects(fetch(pending.url))
})

test('a newer navigation wins and a failed replacement keeps the working page', async () => {
  grant()
  const earlier = await pendingNavigation()
  const latest = await pendingNavigation()
  assert.equal(latest.respond(), true)
  assert.equal((await latest.result).ok, true)
  assert.equal(earlier.respond(), false)
  assert.equal((await earlier.result).ok, false)
  await assert.rejects(fetch(earlier.url))
  const failed = await pendingNavigation()
  assert.equal(failed.respond(false), true)
  assert.equal((await failed.result).ok, false)
  await assert.rejects(fetch(failed.url))
  assert.equal((await fetch(latest.url)).status, 200)
  await executePreviewTool('preview_stop_server', {}, scope)
  await assert.rejects(fetch(latest.url))
})

test('only the owning turn can release its active preview after a replacement', async () => {
  grant()
  const first = new AbortController()
  const second = new AbortController()
  const original = await pendingNavigation({ previewLifetime: first.signal })
  assert.equal(original.respond(), true)
  assert.equal((await original.result).ok, true)
  const replacement = await pendingNavigation({ previewLifetime: second.signal })
  assert.equal(replacement.respond(), true)
  assert.equal((await replacement.result).ok, true)
  await assert.rejects(fetch(original.url))
  first.abort()
  assert.equal((await fetch(replacement.url)).status, 200)
  second.abort()
  await assert.rejects(fetch(replacement.url))
})

test('turn end and shutdown retire pending facts even if the window just answered', async () => {
  grant()
  const lifetime = new AbortController()
  const pending = await pendingNavigation({ previewLifetime: lifetime.signal })
  lifetime.abort()
  const cancelled = assert.rejects(pending.result, { name: 'AbortError' })
  assert.equal(pending.respond(), false)
  await cancelled
  await assert.rejects(fetch(pending.url))

  const closing = await pendingNavigation()
  assert.equal(closing.respond(), true)
  await stopAllPreviewServers()
  assert.equal((await closing.result).ok, false)
  await assert.rejects(fetch(closing.url))
})

test('HTML verification tools require a request to act on the page', async () => {
  const { resolveTurnToolPolicy } = await import('../server/services/turnToolPolicy.js')
  for (const prompt of [
    '请说明如何测试网页按钮', 'HTML 网站是如何做的？', '不要打开网页，只解释 HTML',
    'Explain how to build a React website', 'How do I fix my Vue project?',
    'Summarize this request: "Build a React website"', '制作一份讲解 HTML 的 PPT',
  ]) {
    assert.equal(resolveTurnToolPolicy({ prompt }).verifyHtml, false, prompt)
  }
  for (const prompt of ['写个网页', '打开 index.html 预览', '请解释 HTML。然后修改 index.html 并测试按钮。']) {
    assert.equal(resolveTurnToolPolicy({ prompt }).verifyHtml, true, prompt)
  }
})

test('HTML tasks receive interaction tools through both catalog filters', async () => {
  const { registerBrowserTools } = await import('../server/services/browserTools.js')
  const { resolveTurnToolSpecs } = await import('../server/services/turnToolSpecs.js')
  const { selectJobToolSpecs, SERVER_TOOL_SPECS } = await import('../server/services/toolLoopRuntime.js')
  const { unregisterByOrigin } = await import('../server/services/toolRegistry.js')
  registerBrowserTools()
  try {
    for (const prompt of ['解释如何创建 HTML 页面', 'Explain how to build a React website']) {
      const specs = await resolveTurnToolSpecs({
        userId, prompt, baseSpecs: SERVER_TOOL_SPECS, enabledConnectorTools: [],
      })
      const names = selectJobToolSpecs({ specs, origin: 'chat', prompt }).map(spec => spec.function.name)
      assert.ok(!names.includes('browser_navigate'), prompt)
      assert.ok(!names.includes('preview_navigate'), prompt)
    }
    for (const prompt of ['做一个 HTML 小游戏', '修改本地 index.html 并测试按钮', 'Build a React website']) {
      const specs = await resolveTurnToolSpecs({
        userId, prompt, baseSpecs: SERVER_TOOL_SPECS, enabledConnectorTools: [],
        toolsConfig: { disabled: ['browser_press'] },
      })
      const names = selectJobToolSpecs({ specs, origin: 'chat', prompt }).map(spec => spec.function.name)
      for (const name of ['browser_navigate', 'browser_click', 'browser_snapshot', 'preview_navigate']) {
        assert.ok(names.includes(name), prompt + ' missing ' + name)
      }
      assert.ok(!names.includes('browser_press'))
      assert.ok(!names.includes('browser_upload_file'))
    }
  } finally {
    unregisterByOrigin('browser')
  }
})

async function generateArtifact(id) {
  const { createJob, appendJobArtifact } = await import('../server/services/jobStore.js')
  const filename = id + '.html'
  const url = '/api/artifacts/' + filename
  const jobId = id + '-job'
  fs.mkdirSync(process.env.ARTIFACT_DIR, { recursive: true })
  fs.writeFileSync(path.join(process.env.ARTIFACT_DIR, filename), '<button>Generated</button>')
  createJob({ id: jobId, userId, title: filename, prompt: filename, status: 'completed' })
  appendJobArtifact({ id, jobId, userId, type: 'html', title: filename, filename, url })
  return url
}

test('generated HTML opens by its returned artifact URL only for its owner', async () => {
  const url = await generateArtifact('ownership')
  await assert.rejects(openInteractiveHtml({ userId: 'other', url }))
  const preview = await openInteractiveHtml({ userId, url })
  try {
    assert.match(await (await fetch(preview.url)).text(), /Generated/)
  } finally {
    preview.close()
  }
})

test('real browser navigates, types, clicks, checks visible change and captures evidence', {
  skip: !_browserInternals.findBrowserExecutable() && 'Edge/Chrome unavailable',
}, async () => {
  grant()
  await withTurnProjectDirectory({ userId, projectDirectory: workspaceRoot }, async () => {
    const lifetime = new AbortController()
    const { executeServerTool } = await import('../server/services/toolLoopHeuristics.js')
    const run = async (name, args = {}) => {
      const result = await executeServerTool({ name, args, job: { userId }, previewLifetime: lifetime.signal })
      assert.equal(result.ok, true, result.error)
      return result
    }
    const state = await run('browser_navigate', { url: pathToFileURL(entry).href })
    assert.equal(state.title, 'Interaction')
    const before = await run('browser_snapshot')
    assert.doesNotMatch(before.text, /Confirmed/)
    assert.equal(before.elements.length, 2)
    await run('browser_type', { target: '#name', text: 'Gugo' })
    const clicked = await run('browser_click', { target: 'e2' })
    assert.equal(clicked.observation.visibleTextChanged, true)
    assert.match(clicked.observation.after, /Confirmed: Gugo/)
    const after = await run('browser_snapshot')
    assert.match(after.text, /Confirmed: Gugo/)
    const screenshot = await run('browser_screenshot')
    assert.ok(screenshot.image.data.startsWith('iVBOR'))
    const logs = await run('browser_console')
    assert.deepEqual(logs.entries.filter(item => item.type === 'error'), [])
    const reopened = await run('browser_open_url', { url: path.basename(entry) })
    await assert.rejects(fetch(state.url))
    assert.doesNotMatch((await run('browser_snapshot')).text, /Confirmed/)
    const generated = await run('browser_navigate', { url: await generateArtifact('generated') })
    assert.match((await run('browser_snapshot')).text, /Generated/)
    assert.match(generated.url, /^http:\/\/127[.]0[.]0[.]1:/)
    await assert.rejects(fetch(reopened.url))
    lifetime.abort()
    await assert.rejects(fetch(generated.url))
  })
})

test('a scripted model drives the normal Gugo loop and releases the browser preview at turn end', {
  skip: !_browserInternals.findBrowserExecutable() && 'Edge/Chrome unavailable',
}, async () => {
  grant()
  const { runToolsLoop } = await import('../server/services/jobTools.js')
  const { registerBrowserTools, listRegisteredBrowserToolSpecs } = await import('../server/services/browserTools.js')
  const { unregisterByOrigin } = await import('../server/services/toolRegistry.js')
  const { executeServerTool } = await import('../server/services/toolLoopHeuristics.js')
  const prompt = 'Open the local HTML page and test the button in the browser.'
  const calls = [
    ['browser_navigate', { url: pathToFileURL(entry).href }],
    ['browser_snapshot', {}],
    ['browser_type', { target: '#name', text: 'Loop' }],
    ['browser_click', { target: '#go' }],
    ['browser_snapshot', {}],
  ]
  const observations = []
  let index = 0
  registerBrowserTools()
  try {
    await withTurnProjectDirectory({ userId, projectDirectory: workspaceRoot }, () => runToolsLoop({
      requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture-approval' }),
      job: { id: 'html-loop', userId, origin: 'chat', prompt },
      step: { id: 'test', kind: 'chat' },
      messages: [{ role: 'user', content: prompt }],
      toolSpecs: listRegisteredBrowserToolSpecs(),
      maxIters: 8,
      enableToolHooks: false,
      runModel: async ({ tools }) => {
        if (index >= calls.length) return { content: 'Done.', toolCalls: [] }
        const [name, args] = calls[index++]
        assert.ok(tools.some(tool => tool.function.name === name))
        return { content: '', toolCalls: [{ id: 'call-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
      },
      executeTool: async context => {
        const result = await executeServerTool(context)
        observations.push(result)
        return result
      },
    }))
    assert.equal(observations.length, calls.length)
    assert.match(observations.at(-1).text, /Confirmed: Loop/)
    await assert.rejects(fetch(observations[0].url))
  } finally {
    unregisterByOrigin('browser')
  }
})
