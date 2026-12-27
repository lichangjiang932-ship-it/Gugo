import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import WorkbenchFiles from '../../src/pages/ChatSplit/rightWorkbench/WorkbenchFiles.jsx'
import { translateKey } from '../../src/i18n/translations.js'

const t = (key, values = {}) => translateKey(key, 'zh').replace(/\{(\w+)\}/g, (_, name) => values[name])
const workspacePath = 'D:\\project'
const nestedPath = workspacePath + '\\nested'
const directory = { name: 'nested', type: 'directory' }
const outside = { id: 'outside', path: 'D:\\project-other\\other.xlsx', filename: 'other.xlsx', type: 'xlsx',
  verifiedLocalFile: true, sourceTurnId: 'turn-other', size: 11, url: '/api/artifacts/other.xlsx' }
const output = { id: 'local-file:receipt-1', path: nestedPath + '\\new.xlsx', filename: 'new.xlsx', type: 'xlsx',
  verifiedLocalFile: true, sourceTurnId: 'turn-1', size: 42, url: '/api/local-files/verified/receipt-1?turnId=turn-1' }

function setup(context) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/chat' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const element = document.getElementById('root')
  const root = createRoot(element)
  const onOpenArtifact = () => {}
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const render = artifacts => act(async () => root.render(<WorkbenchFiles artifacts={artifacts}
    workspacePath={workspacePath} onOpenArtifact={onOpenArtifact} t={t} />))
  return { element, render, dom }
}

function nodeFor(element, name) {
  return [...element.querySelectorAll('[data-testid="diff-file-list-row"]')].find(node => node.title === name)
}

test('open project tree refreshes after a verified output and manual refresh without collapsing folders or losing focus', async context => {
  const { element, render } = setup(context)
  const requests = []
  let rootFiles = []
  let nestedFiles = [{ name: 'old.txt', type: 'file' }]
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/tools/fs/list')
    const path = JSON.parse(options.body).path
    requests.push(path)
    if (path === workspacePath) return Response.json({ entries: [directory, ...rootFiles] })
    assert.equal(path, nestedPath)
    return Response.json({ entries: nestedFiles })
  })
  await render([])
  await act(async () => element.querySelector('[data-testid="workbench-files-toggle"]').click())
  const folder = element.querySelector('button[aria-label="nested"]')
  await act(async () => folder.click())
  assert.ok(nodeFor(element, 'nested/old.txt'))
  folder.focus()
  assert.deepEqual(requests, [workspacePath, nestedPath])

  // Pending / foreign artifacts are not valid reasons to flood the project tree.
  await render([{ ...output, verifiedLocalFile: false }, outside])
  assert.deepEqual(requests, [workspacePath, nestedPath])
  nestedFiles = [...nestedFiles, { name: 'new.xlsx', type: 'file' }]
  await render([output, outside])
  assert.equal(folder.getAttribute('aria-expanded'), 'true')
  assert.ok(nodeFor(element, 'nested/new.xlsx'))
  assert.equal(document.activeElement, folder)
  assert.deepEqual(requests, [workspacePath, nestedPath, workspacePath, nestedPath])

  await render([{ ...output }, { ...outside }])
  assert.equal(requests.length, 4, 'a referentially new render does not refresh again')
  rootFiles = [{ name: 'outside-editor.docx', type: 'file' }]
  const refresh = element.querySelector('[data-testid="workspace-tree-refresh"]')
  refresh.focus()
  await act(async () => refresh.click())
  assert.ok(nodeFor(element, 'outside-editor.docx'))
  assert.ok(nodeFor(element, 'nested/new.xlsx'))
  assert.equal(document.activeElement, refresh)
  assert.deepEqual(requests, [workspacePath, nestedPath, workspacePath, nestedPath, workspacePath, nestedPath])
})

test('manual refresh supersedes stale tree reads and refreshes unchanged workspace search terms', async context => {
  const { element, render } = setup(context)
  let oldRead
  let oldSignal
  let listCount = 0
  let searchCount = 0
  context.mock.method(globalThis, 'fetch', (url, options) => {
    if (url === '/api/tools/fs/list') {
      listCount++
      if (listCount === 1) {
        oldSignal = options.signal
        return new Promise(resolve => { oldRead = resolve })
      }
      return Promise.resolve(Response.json({ entries: [{ name: 'fresh.xlsx', type: 'file' }] }))
    }
    assert.equal(url, '/api/local-files/workspace-search')
    assert.deepEqual(JSON.parse(options.body), { workspacePath, query: 'xlsx', limit: 50 })
    searchCount++
    const items = searchCount === 1 ? [] : [{ kind: 'file', name: 'fresh.xlsx',
      relativePath: 'fresh.xlsx', path: workspacePath + '\\fresh.xlsx' }]
    return Promise.resolve(Response.json({ ok: true, items }))
  })
  await render([])
  await act(async () => element.querySelector('[data-testid="workbench-files-toggle"]').click())
  const refresh = element.querySelector('[data-testid="workspace-tree-refresh"]')
  await act(async () => refresh.click())
  assert.equal(oldSignal.aborted, true)
  assert.ok(nodeFor(element, 'fresh.xlsx'))
  await act(async () => oldRead(Response.json({ entries: [{ name: 'stale.docx', type: 'file' }] })))
  assert.equal(nodeFor(element, 'stale.docx'), undefined)

  const input = element.querySelector('[data-testid="diff-file-list"] input')
  input.focus()
  await act(async () => {
    const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'))
    input[propsKey].onChange({ target: { value: 'xlsx' } })
  })
  assert.equal(searchCount, 1)
  assert.equal(nodeFor(element, 'fresh.xlsx'), undefined)
  await render([output])
  assert.equal(searchCount, 2, 'completion refreshes results for the exact same search term')
  assert.ok(nodeFor(element, 'fresh.xlsx'))
  assert.equal(document.activeElement, input)
})

test('a failed or truncated parent listing preserves expansion intent without trusting stale descendants', async context => {
  const { element, render } = setup(context)
  let phase = 'initial'
  let staleResolve
  let staleSignal
  context.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url, '/api/tools/fs/list')
    const path = JSON.parse(options.body).path
    if (path === workspacePath) {
      if (phase === 'denied') return Promise.resolve(Response.json({ error: 'denied' }, { status: 403 }))
      if (phase === 'truncated') return Promise.resolve(Response.json({ entries: [], truncated: true }))
      return Promise.resolve(Response.json({ entries: [directory] }))
    }
    assert.equal(path, nestedPath)
    if (phase === 'denied') {
      staleSignal = options.signal
      return new Promise(resolve => { staleResolve = resolve })
    }
    return Promise.resolve(Response.json({ entries: [{ name: phase + '.txt', type: 'file' }] }))
  })
  await render([])
  await act(async () => element.querySelector('[data-testid="workbench-files-toggle"]').click())
  await act(async () => element.querySelector('button[aria-label="nested"]').click())
  assert.ok(nodeFor(element, 'nested/initial.txt'))

  const refresh = element.querySelector('[data-testid="workspace-tree-refresh"]')
  phase = 'denied'
  await act(async () => refresh.click())
  assert.equal(staleSignal.aborted, true)
  assert.equal(nodeFor(element, 'nested/initial.txt'), undefined)
  await act(async () => staleResolve(Response.json({ entries: [{ name: 'stale.txt', type: 'file' }] })))
  assert.equal(nodeFor(element, 'nested/stale.txt'), undefined)

  phase = 'reauthorized'
  await act(async () => refresh.click())
  assert.equal(element.querySelector('button[aria-label="nested"]').getAttribute('aria-expanded'), 'true')
  assert.ok(nodeFor(element, 'nested/reauthorized.txt'))
  assert.equal(nodeFor(element, 'nested/stale.txt'), undefined)

  phase = 'truncated'
  await act(async () => refresh.click())
  assert.equal(element.querySelector('button[aria-label="nested"]'), null)
  phase = 'complete'
  await act(async () => refresh.click())
  assert.equal(element.querySelector('button[aria-label="nested"]').getAttribute('aria-expanded'), 'true')
  assert.ok(nodeFor(element, 'nested/complete.txt'))
})
