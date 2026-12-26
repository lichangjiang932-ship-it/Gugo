import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import WorkbenchEntry from '../../src/pages/ChatSplit/rightWorkbench/WorkbenchEntry.jsx'
import { HashRouter } from '../../src/lib/router.jsx'
import { readDockState } from '../../src/pages/ChatSplit/dock/dockStore.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/chat',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

const t = (key) => key

test('the launcher lists the three requested entry cards, search and accurate shortcuts', async () => {
  setupDom()
  const root = createRoot(document.getElementById('root'))
  const picked = []
  await act(async () => {
    root.render(<HashRouter><WorkbenchEntry onTabChange={(tool) => picked.push(tool)} t={t} /></HashRouter>)
  })
  const rows = [...document.querySelectorAll('[data-testid="workbench-entry-row"]')]
  assert.deepEqual(rows.map((row) => row.dataset.tool), ['browser', 'terminal', 'files'])
  // Each row shows its own shortcut, from the same definitions the key handler uses.
  const chips = [...document.querySelectorAll('[data-testid="workbench-entry-shortcut"]')]
    .map((chip) => chip.textContent)
  assert.equal(chips.length, 3)
  assert.match(chips[2], /Alt\+F$/u)
  assert.match(chips[0], /T$/u)
  assert.ok(document.querySelector('[data-testid="workbench-search-input"]'))
  // One click on a row picks that tool.
  await act(async () => {
    rows[0].dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await act(async () => rows[2].click())
  assert.deepEqual(picked, ['browser', 'files'])
  assert.equal(readDockState().panel, '', 'the dock is not asked for a tool any more')
  assert.equal(document.querySelector('[data-testid="workbench-entry-git"]'), null)
  assert.equal(document.querySelectorAll('[data-testid="workbench-entry-row"]').length, 3)
  assert.equal(window.location.hash, '#/')
  await act(async () => root.unmount())
})

test('Enter navigates or searches the web while local names, paths and unsafe URLs stay local', async context => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  const opened = []
  const searches = []
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body)
    if (url.endsWith('workspace-search')) {
      searches.push(body.query)
      const items = body.query === 'unknown.xyz' ? [{ kind: 'file', name: body.query, path: 'D:/project/unknown.xyz' }] : []
      return Response.json({ ok: true, items })
    }
    assert.equal(url, '/api/local-files/workspace-open')
    return Response.json({ ok: true, file: { id: 'workspace-' + 'b'.repeat(64), workspaceFile: true,
      path: body.path, filename: 'unknown.xyz', url: '/api/local-files/workspace-file/' + 'c'.repeat(32) } })
  })
  await act(async () => root.render(<WorkbenchEntry workspacePath="D:/project" t={t}
    onTabChange={(tab, options) => opened.push([tab, options.url])}
    onOpenArtifact={artifact => opened.push(['file', artifact.directFile.filename])} />))
  const input = document.querySelector('input')
  const submit = async value => {
    const props = Object.keys(input).find(key => key.startsWith('__reactProps$'))
    await act(async () => input[props].onChange({ target: { value } }))
    await act(async () => document.querySelector('button[type="submit"]').click())
  }
  await submit('what is a web browser')
  await submit('localhost:9123/app')
  await submit('example.co.uk')
  await submit('unknown.xyz')
  await submit('file:///D:/project/my%20report.pdf')
  await submit('D:\\project\\private.txt')
  await submit('javascript:alert(1)')
  assert.equal(document.querySelector('button[type="submit"]').disabled, true)
  assert.deepEqual(opened, [
    ['browser', 'https://www.bing.com/search?q=what%20is%20a%20web%20browser'],
    ['browser', 'http://localhost:9123/app'],
    ['browser', 'https://example.co.uk/'],
    ['file', 'unknown.xyz'],
  ])
  assert.ok(searches.includes('D:/project/my report.pdf'))
  assert.ok(searches.includes('D:\\project\\private.txt'))
})

test('recent rows show distinct safe locations and keep each file identity', async context => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  const opened = []
  const first = { id: 'one', filename: 'report.md', path: 'd:\\PROJECT\\first\\report.md' }
  const second = { id: 'two', filename: 'report.md', path: 'D:/project/second/report.md', relativePath: 'second/report.md' }
  const outside = { id: 'outside', filename: 'note.md', path: 'D:/project-other/note.md' }
  const deep = { id: 'deep', filename: 'note.md', path: 'D:/project/folder-with-long-name/nested/last/note.md' }
  const rootFile = { id: 'root', filename: 'README.md', path: 'D:/project/README.md' }
  const remote = { id: 'remote', filename: 'remote.md', path: 'https://example.invalid/file?token=hidden' }
  const tab = file => ({ id: 'tab-' + file.id, kind: 'artifact',
    artifact: { directFile: file }, preview: { type: 'markdown', filename: file.filename } })
  await act(async () => root.render(<WorkbenchEntry workspacePath="D:/project" t={t}
    resourceTabs={[tab(first), tab(second)]} artifacts={[first, outside, rootFile, remote]}
    onActivateResource={id => opened.push(id)} onOpenArtifact={artifact => opened.push(artifact.directFile.id)} />))

  const recent = [...document.querySelectorAll('[data-testid="workbench-recent-file"]')]
  const recommended = [...document.querySelectorAll('[data-testid="workbench-recommended-file"]')]
  const location = row => row.querySelector('[data-testid="workbench-recent-location"]')?.textContent
  assert.deepEqual(recent.map(location), ['second', 'first'])
  assert.deepEqual(recent.map(row => row.getAttribute('aria-label')), ['report.md · second', 'report.md · first'])
  assert.equal(recommended.length, 3, 'an already opened artifact is not repeated')
  assert.deepEqual(recommended.map(location), ['…/project-other', 'workbench.workspaceRoot', undefined])
  assert.equal(recommended[2].title, 'remote.md')
  assert.ok(!recommended[2].outerHTML.includes('token=hidden'))
  await act(async () => { recent[0].click(); recent[1].click(); recommended[0].click() })
  assert.deepEqual(opened, ['tab-two', 'tab-one', 'outside'])

  await act(async () => root.render(<WorkbenchEntry workspacePath="D:/project" t={t} artifacts={[deep]} />))
  const deepRow = document.querySelector('[data-testid="workbench-recommended-file"]')
  assert.equal(location(deepRow), 'folder-with-long-name/nested/last')
  assert.equal(deepRow.querySelector('.workbench-location-tail').textContent, 'last')
  assert.equal(deepRow.querySelector('[data-testid="workbench-recent-location"]').title, 'folder-with-long-name/nested/last')
})
