import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { DirectFileToolbar } from '../../src/pages/ChatSplit/preview/PreviewChrome.jsx'
import DirectFilePreview from '../../src/pages/ChatSplit/preview/DirectFilePreview.jsx'
import RightWorkbench from '../../src/pages/ChatSplit/RightWorkbench.jsx'
import WorkbenchFiles from '../../src/pages/ChatSplit/rightWorkbench/WorkbenchFiles.jsx'
import { collectArtifacts } from '../../src/pages/ChatSplit/rightWorkbench/rightWorkbenchArtifacts.js'
import { translateKey } from '../../src/i18n/translations.js'
import { AppProvider, useAppContext } from '../../src/store/AppContext.jsx'
import { setAuthToken } from '../../src/lib/accountClient.js'

// The artifact list takes its copy as a prop, and these assertions are about real
// labels, so it gets the real table in the language the components default to.
const realT = (key, values = {}) => translateKey(key, 'zh').replace(/\{(\w+)\}/g, (_, name) => values[name])

function setup() {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/chat' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  // React DOM was imported before JSDOM and uses its legacy input event shim.
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const element = document.getElementById('root')
  return { dom, element, root: createRoot(element) }
}

const t = (key, args = {}) => args.path ? `${key}: ${args.path}` : key

function PreviewFixture({ file }) {
  const [view, setView] = useState('preview')
  return <>
    <DirectFileToolbar file={file} filename={file.filename} type={file.type} url={file.url} view={view} setView={setView} t={t} />
    <DirectFilePreview file={file} url={file.url} view={view} t={t} />
  </>
}

function findButton(element, key) {
  return [...element.querySelectorAll('button')].find((button) => button.textContent.includes(key))
}

// The file menu lists its actions directly: default app, containing folder,
// copy path. There is no "Open with" step in between.
function openFileMenu(element) {
  element.querySelector('[data-testid="preview-open-menu"]').closest('details').open = true
}

function openOpenMethodSubmenu(element) {
  openFileMenu(element)
  assert.equal(element.querySelector('[data-testid="preview-open-method"]'), null, 'no nested Open with list')
}

test('direct files open in reading view with a path, a source toggle and an "Open with" list only when it can work', async () => {
  const { dom, element, root } = setup()
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('# Readable report\n\nContent')
  const file = { filename: 'report.md', path: 'C:\\Workspace\\reports\\report.md', type: 'md', url: '/api/artifacts/report.md' }
  try {
    await act(async () => root.render(<PreviewFixture file={file} />))
    assert.equal(element.querySelector('h1').textContent, 'Readable report')
    assert.equal(element.querySelector('[data-testid="preview-file-path"]').getAttribute('title'), file.path)
    const open = element.querySelector('[data-testid="preview-open-menu"]')
    assert.equal(open.tagName, 'SUMMARY')
    // The chip is the file itself: its icon and name, not a generic "Open".
    assert.match(open.textContent, /^report\.md$/)
    assert.doesNotMatch(open.closest('details').textContent, /chatPreview.openPreview/, 'no redundant "preview here" entry')
    // The menu names the file it acts on before listing the actions, so a reader
    // who has several previews open can tell which one this is.
    const menuTitle = element.querySelector('[data-testid="preview-open-menu-title"]')
    assert.ok(menuTitle, 'the menu carries the filename')
    assert.equal(menuTitle.getAttribute('title'), 'report.md')
    assert.match(menuTitle.textContent, /report\.md/)
    assert.doesNotMatch(open.textContent, /download|saveAs/)
    assert.equal(element.querySelector('a[download="report.md"]'), null, 'the menu no longer carries its own download action')
    // A browser tab cannot start a program, so the menu explains instead of
    // offering an "Open with" list whose entries could never work.
    assert.equal(element.querySelector('[data-testid="preview-open-method"]'), null)
    assert.match(open.closest('details').textContent, /chatPreview.nativeOpenHint/)
    assert.equal(findButton(element, 'chatPreview.openDefaultApp'), undefined)
    await act(async () => findButton(element, 'chatPreview.source').click())
    assert.equal(element.querySelector('h1'), null)
    assert.match(element.querySelector('pre').textContent, /^# Readable report/)
    assert.equal(findButton(element, 'chatPreview.source').getAttribute('aria-pressed'), 'true')
    await act(async () => findButton(element, 'chatPreview.preview').click())
    assert.equal(element.querySelector('h1').textContent, 'Readable report')
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = oldFetch
    dom.window.close()
  }
})

test('HTML source is escaped text and source failures show actionable permission state', async () => {
  const { dom, element, root } = setup()
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('<script>window.BAD=true</script><img src="remote">')
  try {
    await act(async () => root.render(<DirectFilePreview view="source" file={{ filename: 'index.html' }} url="/api/artifacts/index.html" t={t} />))
    assert.equal(element.querySelector('iframe, script, img'), null)
    assert.match(element.querySelector('pre').textContent, /<script>/)
    assert.equal(dom.window.BAD, undefined)
    globalThis.fetch = async () => new Response('', { status: 403 })
    await act(async () => root.render(<DirectFilePreview view="source" file={{ filename: 'denied.md' }} url="/api/artifacts/denied.md" t={t} />))
    assert.equal(element.querySelector('[role="status"]').dataset.errorCode, 'SOURCE_PREVIEW_DENIED')
    assert.match(element.textContent, /chatPreview.sourceDenied/)
    assert.ok(findButton(element, 'chatPreview.retryPreview'))
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = oldFetch
    dom.window.close()
  }
})

test('switching source files aborts the previous request and never shows a late old response', async () => {
  const { dom, element, root } = setup()
  const oldFetch = globalThis.fetch
  let resolveOld
  let oldSignal
  globalThis.fetch = async (url, options) => {
    if (url.includes('old.md')) {
      oldSignal = options.signal
      return new Promise((resolve) => { resolveOld = resolve })
    }
    return new Response('new source')
  }
  try {
    await act(async () => root.render(<DirectFilePreview view="source" file={{ filename: 'old.md' }} url="/old.md" t={t} />))
    await act(async () => root.render(<DirectFilePreview view="source" file={{ filename: 'new.md' }} url="/new.md" t={t} />))
    assert.equal(oldSignal.aborted, true)
    await act(async () => resolveOld(new Response('stale source')))
    assert.equal(element.querySelector('pre').textContent, 'new source')
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = oldFetch
    dom.window.close()
  }
})

test('desktop menu sends only a server reference, preserves denied state and hides unavailable editor actions', async () => {
  const { dom, element, root } = setup()
  const calls = []
  dom.window.localStorage.setItem('your-model-atelier:auth-token', 'synthetic-token')
  dom.window.gugoDesktop = { isDesktop: true, fileAction: async (payload) => {
    calls.push(payload)
    return { ok: false, error: { code: 'PATH_NOT_AUTHORIZED' } }
  } }
  const file = { filename: 'report.pdf', type: 'pdf', path: 'C:\\untrusted-ui-path\\report.pdf', url: '/api/local-files/verified/receipt?turnId=turn' }
  try {
    await act(async () => root.render(<DirectFileToolbar file={file} filename={file.filename} type="pdf" url={file.url} t={t} />))
    openOpenMethodSubmenu(element)
    await act(async () => findButton(element, 'chatPreview.openDefaultApp').click())
    assert.deepEqual(calls, [{ action: 'open', reference: { kind: 'verified', fileId: 'receipt', turnId: 'turn' }, authToken: 'synthetic-token' }])
    assert.match(element.querySelector('[role="alert"]').textContent, /chatPreview.fileActionDenied/)
    assert.doesNotMatch(element.textContent, /VS Code|Cursor|Terminal/)
    const other = { ...file, url: 'https://outside.invalid/report.pdf' }
    await act(async () => root.render(<DirectFileToolbar file={other} filename={other.filename} type="pdf" url={other.url} t={t} />))
    assert.equal(element.querySelector('[data-testid="preview-open-default-app"]'), null, 'an unreferenced file gets no local actions')
    assert.equal(findButton(element, 'chatPreview.openDefaultApp'), undefined)
    assert.equal(element.querySelector('[role="alert"]'), null)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('desktop file menu distinguishes canceled Open from an actual Reveal request and closes with Escape', async () => {
  const { dom, element, root } = setup()
  const actions = []
  dom.window.gugoDesktop = { isDesktop: true, fileAction: async ({ action }) => {
    actions.push(action)
    return { ok: true, canceled: action === 'open', action }
  } }
  const file = { filename: 'report.pdf', type: 'pdf', url: '/api/artifacts/report.pdf' }
  let outerEscape = 0
  const onKey = (event) => { if (event.key === 'Escape') outerEscape += 1 }
  document.addEventListener('keydown', onKey)
  try {
    await act(async () => root.render(<DirectFileToolbar file={file} filename={file.filename} type="pdf" url={file.url} t={t} />))
    openOpenMethodSubmenu(element)
    await act(async () => findButton(element, 'chatPreview.openDefaultApp').click())
    assert.equal(element.querySelector('[role="status"]'), null, 'cancel must not claim the file was opened')
    openOpenMethodSubmenu(element)
    await act(async () => findButton(element, 'chatPreview.revealFile').click())
    assert.match(element.querySelector('[role="status"]').textContent, /chatPreview.fileRevealRequested/)
    assert.deepEqual(actions, ['open', 'reveal'])
    const details = element.querySelector('details')
    details.open = true
    await act(async () => details.querySelector('summary').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    assert.equal(details.open, false)
    assert.equal(outerEscape, 0)
  } finally {
    document.removeEventListener('keydown', onKey)
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('workbench separates source attachments and preserves legacy verified read snapshots', async () => {
  const { dom, element, root } = setup()
  const opened = []
  const localPath = 'C:\\Workspace\\legacy.md'
  const source = '# Legacy snapshot'
  try {
    // The artifact list is no longer a workbench tab — the tool rail carries only
    // chat, browser and terminal — so the list itself is rendered here. What it
    // must keep proving is unchanged: outputs and source attachments stay separate,
    // a legacy read snapshot is marked rather than offered as a download, and
    // opening it yields the recorded source.
    const messages = [{ id: 'legacy', role: 'assistant', meta: { toolCalls: [
      { id: 'write-legacy', name: 'write_file', args: { path: localPath, content: source }, result: { ok: true, path: localPath } },
      { id: 'read-legacy', name: 'read_file', result: { ok: true, path: localPath, content: source, returnedLines: 1, totalLines: 1 } },
    ] } }]
    const attachments = [{ id: 'source-pdf', name: 'input.pdf', mimeType: 'application/pdf', downloadUrl: '/api/attachments/source-pdf/content' }]
    await act(async () => root.render(<WorkbenchFiles
      artifacts={collectArtifacts(messages, attachments)}
      onOpenArtifact={(artifact) => opened.push(artifact)}
      t={realT} />))
    const outputs = element.querySelector('[data-testid="workbench-outputs"]')
    const sources = element.querySelector('[data-testid="workbench-sources"]')
    assert.match(outputs.textContent, /legacy\.md/)
    assert.match(outputs.textContent, /历史读取快照/)
    assert.match(sources.textContent, /input\.pdf/)
    assert.equal(outputs.querySelector('a[download]'), null, 'snapshot markers are not actual download routes')
    await act(async () => outputs.querySelector('[data-testid="workbench-file-open"]').click())
    assert.equal(opened[0].content, source)
    assert.equal(opened[0].preview.path, localPath)
    assert.equal(opened[0].directFile, undefined)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('workspace folders load only on disclosure, filter loaded paths, and open the exact selected file', async (context) => {
  const { dom, element, root } = setup()
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  dom.window.localStorage.setItem('your-model-atelier:auth-token', 'fixture-token')
  const calls = []
  const workspace = 'D:\\work'
  const file = (name) => ({ name, type: 'file' })
  const dir = (name) => ({ name, type: 'directory' })
  const listings = new Map([
    [workspace, [file('root10.md'), dir('src'), file('root2.md'), dir('tests'), { name: 'shortcut', type: 'symlink' }]],
    [`${workspace}\\src`, [file('same.md'), dir('nested')]],
    [`${workspace}\\tests`, [file('same.md'), dir('nested')]],
    [`${workspace}\\src\\nested`, [file('only-src.md')]],
  ])
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    const { path, limit } = JSON.parse(options.body)
    calls.push({ url, path, limit, auth: options.headers.Authorization })
    return String(url).endsWith('/list')
      ? Response.json({ ok: true, entries: listings.get(path) })
      : Response.json({ ok: true, content: 'the exact file', totalLines: 1 })
  })
  await act(async () => root.render(<WorkbenchFiles artifacts={[]} workspacePath={workspace} t={realT} />))
  const toggle = element.querySelector('[data-testid="workbench-files-toggle"]')
  const row = (path) => [...element.querySelectorAll('button')].find(button => button.title === path)
  assert.deepEqual(calls, [])
  toggle.focus()
  await act(async () => toggle.click())
  const input = element.querySelector('[data-testid="diff-file-list"] input')
  assert.ok(document.activeElement === input, 'drawer focuses the filter')
  assert.deepEqual(calls, [{ url: '/api/tools/fs/list', path: workspace, limit: 500, auth: 'Bearer fixture-token' }])
  assert.deepEqual([...element.querySelectorAll('[data-testid="diff-file-list-row"]')].map(button => button.title), ['root2.md', 'root10.md'])
  assert.equal(row('shortcut'), undefined)
  assert.equal(row('src').getAttribute('aria-expanded'), 'false')
  await act(async () => row('src').click())
  assert.equal(row('src').getAttribute('aria-expanded'), 'true')
  assert.equal(row('src/nested').getAttribute('aria-expanded'), 'false')
  await act(async () => row('tests').click())
  assert.deepEqual(calls.slice(1).map(call => call.path), [`${workspace}\\src`, `${workspace}\\tests`])
  await act(async () => row('src/nested').click())
  assert.ok(row('src/nested/only-src.md'))
  assert.equal(row('tests/nested').getAttribute('aria-expanded'), 'false')

  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, 'tests/same')
    input.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, inputType: 'insertText' }))
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    input.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'e', bubbles: true }))
  })
  assert.equal(Boolean(row('src/same.md')), false)
  assert.ok(row('tests/same.md'))
  assert.equal(calls.length, 4, 'search does not fetch unexpanded subtrees')
  await act(async () => row('tests/same.md').click())
  assert.equal(calls.at(-1).path, `${workspace}\\tests\\same.md`)
  assert.match(element.querySelector('[data-testid="workbench-file-content"]').textContent, /the exact file/)
  assert.ok(document.activeElement === toggle, 'selecting a file returns focus to the drawer toggle')

  await act(async () => toggle.click())
  assert.equal(row('tests').getAttribute('aria-expanded'), 'false')
  await act(async () => row('tests').click())
  assert.equal(row('tests/same.md').getAttribute('aria-current'), 'true')
  await act(async () => toggle.click())
  await act(async () => element.querySelector('[data-testid="workbench-back-to-results"]').click())
  assert.equal(element.querySelector('[data-testid="workbench-file-content"]'), null)
})

test('workspace requests cannot repopulate a collapsed branch or leak into a new session at the same path', async (context) => {
  const { dom, element, root } = setup()
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const pending = []
  context.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, '/api/tools/fs/list')
    const { path } = JSON.parse(options.body)
    if (path === '/work') return Promise.resolve(Response.json({ entries: [{ name: 'src', type: 'directory' }] }))
    return new Promise(resolve => pending.push({ path, resolve, signal: options.signal }))
  })
  const render = async (sessionId) => act(async () => root.render(<RightWorkbench activeTab="files" sessionId={sessionId} selectedWorkspacePath="/work" />))
  const toggle = () => element.querySelector('[data-testid="workbench-files-toggle"]')
  const folder = () => element.querySelector('button[title="src"]')
  const reply = (request, name) => request.resolve(Response.json({ entries: [{ name, type: 'file' }] }))
  await render('one')
  await act(async () => toggle().click())
  await act(async () => folder().click())
  await act(async () => folder().click())
  assert.equal(pending[0].signal.aborted, true)
  await act(async () => folder().click())
  await act(async () => reply(pending[0], 'collapsed.txt'))
  assert.equal(element.querySelector('button[title="src/collapsed.txt"]'), null)
  await render('two')
  assert.equal(pending[1].signal.aborted, true)
  assert.equal(element.querySelector('[data-testid="diff-file-list"]'), null)
  await act(async () => toggle().click())
  await act(async () => folder().click())
  await act(async () => reply(pending[2], 'fresh.txt'))
  await act(async () => reply(pending[1], 'late.txt'))
  assert.ok(element.querySelector('button[title="src/fresh.txt"]'))
  assert.equal(element.querySelector('button[title="src/late.txt"]'), null)
})

test('changing backend or owner drops workspace listings even when session and path are unchanged', async (context) => {
  const { dom, element, root } = setup()
  setAuthToken('same-fixture-token')
  context.after(async () => { await act(async () => root.unmount()); setAuthToken(''); dom.window.close() })
  const source = (backendInstanceId) => ({ version: 1, backendInstanceId, workspaceScope: { key: 'work', path: '/work' } })
  const pending = []
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/tools/fs/list') return new Promise(resolve => pending.push({ resolve, signal: options.signal }))
    if (url === '/api/auth/bootstrap') return Response.json({ mode: 'multi_user', authenticated: true, user: { id: 'owner-one' } })
    return Response.json({ ok: true, sessions: [], source: source('backend-one') })
  })
  let dispatch
  const captureDispatch = (value) => { dispatch = value }
  function Fixture({ onDispatch }) {
    const { dispatch } = useAppContext()
    useEffect(() => onDispatch(dispatch), [dispatch, onDispatch])
    return <WorkbenchFiles artifacts={[]} sessionId="same-session" workspacePath="/work" t={realT} />
  }
  const toggle = () => element.querySelector('[data-testid="workbench-files-toggle"]')
  const drawer = () => element.querySelector('[data-testid="diff-file-list"]')
  await act(async () => root.render(<AppProvider><Fixture onDispatch={captureDispatch} /></AppProvider>))
  await act(async () => toggle().click())
  await act(async () => dispatch({ type: 'RECONCILE_SERVER_SESSION_CATALOG', payload: { sessions: [], source: source('backend-two') } }))
  assert.equal(pending[0].signal.aborted, true)
  assert.equal(drawer(), null)
  await act(async () => toggle().click())
  await act(async () => pending[0].resolve(Response.json({ entries: [{ name: 'old-owner.md', type: 'file' }] })))
  assert.doesNotMatch(drawer().textContent, /old-owner/)
  await act(async () => pending[1].resolve(Response.json({ entries: [{ name: 'ready.md', type: 'file' }] })))
  assert.match(drawer().textContent, /ready\.md/)
  await act(async () => dispatch({ type: 'LOGIN', payload: { id: 'owner-two' } }))
  assert.equal(drawer(), null)
  await act(async () => toggle().click())
  assert.doesNotMatch(drawer().textContent, /ready\.md/)
  await act(async () => pending[2].resolve(Response.json({ ok: false, error: { message: 'fixture scope denied' } }, { status: 403 })))
  assert.equal(drawer().querySelector('[role="alert"]').textContent, 'fixture scope denied')
  assert.equal(drawer().querySelector('[data-testid="diff-file-list-row"]'), null)
})

test('workbench browser rejects local files and explains cross-origin embedding limits without claiming success', async () => {
  const { dom, element, root } = setup()
  try {
    await act(async () => root.render(<RightWorkbench activeTab="browser" onClose={() => {}} onTabChange={() => {}} />))
    const input = element.querySelector('input')
    const propsKey = Object.keys(input).find((key) => key.startsWith('__reactProps$'))
    const enter = async (value) => {
      await act(async () => input[propsKey].onChange({ target: { value } }))
      await act(async () => element.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })))
    }
    await enter('file:///C:/report.html')
    assert.equal(element.querySelector('iframe'), null)
    assert.match(element.querySelector('[role="alert"]').textContent, /本地文件路径/)
    await enter('https://example.invalid/report')
    const frame = element.querySelector('iframe')
    assert.equal(frame.getAttribute('src'), 'https://example.invalid/report')
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts allow-forms allow-popups')
    assert.match(element.textContent, /禁止嵌入/)
    assert.match(element.querySelector('a[target="_blank"]').rel, /noopener/)
    await act(async () => frame.dispatchEvent(new dom.window.Event('load')))
    assert.match(element.textContent, /并不表示加载成功/)
    await act(async () => frame.dispatchEvent(new dom.window.Event('error')))
    assert.match(element.querySelector('[role="alert"]').textContent, /未能在面板中打开/)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
