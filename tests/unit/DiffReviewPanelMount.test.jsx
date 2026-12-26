import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import DiffReviewPanel from '../../src/pages/ChatSplit/rightWorkbench/diffReview/DiffReviewPanel.jsx'
import DiffViewerPane from '../../src/pages/ChatSplit/rightWorkbench/diffReview/DiffViewerPane.jsx'
import { buildFileDiff } from '../../src/lib/diffRows.js'
import { diffTextFromEdits } from '../../src/lib/sessionChangesFeed.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/chat' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.MouseEvent = dom.window.MouseEvent
  globalThis.CustomEvent = dom.window.CustomEvent
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

const t = (key, vars = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => String(vars[name] ?? ''))

test('unified session review shows both sides of a replacement and no phantom trailing line', async context => {
  const dom = setupDom()
  const container = dom.window.document.getElementById('root')
  const root = createRoot(container)
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  const diff = buildFileDiff(diffTextFromEdits([{ removed: ['first'], added: ['second'] }]))
  for (const highlightWords of [true, false]) {
    await act(async () => root.render(<DiffViewerPane file={{ path: 'sample.txt' }} diff={diff} t={t} view={{ highlightWords }} />))
    const removed = [...container.querySelectorAll('.diff-row-removed')].map(item => item.textContent).join('')
    assert.match(removed, /−first/u)
    assert.match(container.querySelector('.diff-row-added')?.textContent || '', /second/u)
    assert.equal(container.querySelectorAll('[data-kind="context"]').length, 0)
    assert.equal(container.querySelectorAll('[data-testid="diff-comment-add"]').length, 1)
  }
})

test('the panel mounts and switching every comparison target keeps rendering', async (t2) => {
  const dom = setupDom()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ files: [{ path: 'src/a.js', status: 'M', additions: 1, deletions: 0 }] }) })
  const root = createRoot(dom.window.document.getElementById('root'))
  t2.after(async () => {
    globalThis.fetch = originalFetch
    await act(async () => root.unmount())
    dom.window.close()
  })

  await act(async () => {
    root.render(<DiffReviewPanel onClose={() => {}} panelExpanded t={t} workspacePath="/w" />)
  })
  const panel = dom.window.document.querySelector('[data-testid="diff-review-panel"]')
  assert.ok(panel, 'the panel renders')
  assert.equal(panel.getAttribute('data-target-mode'), 'uncommitted')

  // A dependency array is evaluated while rendering, so this is the exact path
  // that used to throw before the panel could mount: switch to every target.
  await act(async () => { dom.window.document.querySelector('[data-testid="diff-more"]').click() })
  for (const mode of ['all', 'branch', 'uncommitted', 'session']) {
    const select = dom.window.document.querySelector('[data-testid="diff-target-select"]')
    const option = select.querySelector(`[data-testid="diff-target-${mode}"]`)
    assert.ok(option && !option.disabled, `${mode} is offered`)
    await act(async () => { select.value = mode; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    assert.equal(
      dom.window.document.querySelector('[data-testid="diff-review-panel"]').getAttribute('data-target-mode'),
      mode,
    )
  }
  // Session mode reads the conversation feed, which starts empty: the honest
  // empty state, not a crash. It used to live in the file column; with that
  // column gone it is the viewer's own, which is where a reader with nothing
  // selected is looking anyway.
  assert.ok(dom.window.document.querySelector('[data-testid="diff-empty"]'), 'session mode shows its empty state')
})

test('a comparison request is handled once; draft lock/unlock never replays a stale or rejected command', async context => {
  const dom = setupDom()
  // React's input-event polyfill is selected before this test installs a DOM.
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => ({
    ok: true,
    json: async () => String(url).endsWith('/diff')
      ? { diff: '@@ -1 +1 @@\n-before\n+after\n' }
      : { files: [{ path: 'src/a.js', status: 'M', additions: 1, deletions: 1 }] },
  })
  const doc = dom.window.document
  const root = createRoot(doc.getElementById('root'))
  context.after(async () => {
    globalThis.fetch = originalFetch
    await act(async () => root.unmount())
    dom.window.close()
  })
  const handled = []
  const render = async request => {
    await act(async () => root.render(<DiffReviewPanel initialTargetMode="uncommitted" managedTargetRequests
      targetRequest={request} onTargetRequestHandled={(id, accepted) => handled.push([id, accepted])}
      panelExpanded t={t} workspacePath="/w" />))
  }
  const mode = () => doc.querySelector('[data-testid="diff-review-panel"]').getAttribute('data-target-mode')
  await render({ mode: 'all', request: 'first' })
  assert.equal(mode(), 'all')
  assert.deepEqual(handled, [['first', true]])
  await act(async () => { doc.querySelector('[data-testid="diff-more"]').click() })
  await act(async () => {
    const select = doc.querySelector('[data-testid="diff-target-select"]')
    select.value = 'branch'
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  assert.equal(mode(), 'branch')
  assert.ok(doc.querySelector('[data-testid="diff-comment-add"]'), 'the comparison has a commentable change')
  await act(async () => { doc.querySelector('[data-testid="diff-comment-add"]').click() })
  assert.equal(mode(), 'branch')
  await render({ mode: 'session', request: 'locked' })
  assert.deepEqual(handled, [['first', true], ['locked', false]])
  assert.equal(mode(), 'branch')
  await act(async () => { doc.querySelector('[data-testid="diff-comment-cancel"]').click() })
  assert.equal(mode(), 'branch')
  assert.deepEqual(handled, [['first', true], ['locked', false]])
  await render({ mode: 'session', request: 'new' })
  assert.equal(mode(), 'session')
  assert.deepEqual(handled, [['first', true], ['locked', false], ['new', true]])
})
