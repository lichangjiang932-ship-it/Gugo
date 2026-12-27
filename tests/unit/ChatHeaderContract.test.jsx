import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import Header from '../../src/pages/ChatSplit/chatSplitView/ChatSessionHeaderBar.jsx'
const t = key => key
function Harness({ todos }) {
  const [workbench, setWorkbench] = useState(false), [preview, setPreview] = useState(false)
  return <><Header activeSession={{ title: 'Actual title', todos }}
    workbenchOpen={workbench} onWorkbenchToggle={() => setWorkbench(value => !value)} previewOpen={preview} onOpenPreview={() => setPreview(value => !value)} t={t} />
    <output data-testid="state">{JSON.stringify({ workbench, preview })}</output></>
}
test('task updates leave the header focused on workbench and preview controls', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/#/chat' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root'))
  const todos = [{ id: 'a', content: 'Check behavior', status: 'pending' }]
  const state = () => JSON.parse(document.querySelector('[data-testid=state]').textContent)
  const click = async id => act(async () => document.querySelector(`[data-testid=${id}]`).click())
  try {
    await act(async () => root.render(<Harness todos={todos} />))
    assert.equal(document.querySelector('[data-testid=chat-session-title]').textContent, 'Actual title')
    assert.equal(document.querySelector('[data-testid=session-changes-toggle]'), null, 'session changes entry moved to Stats tab')
    assert.equal(document.querySelector('[data-testid=header-plan-toggle]'), null)
    await click('workbench-toggle')
    assert.deepEqual(state(), { workbench: true, preview: false })
    assert.equal(document.querySelector('[data-testid=workbench-toggle]').getAttribute('aria-expanded'), 'true')
    await click('chat-preview-toggle'); assert.equal(state().preview, true)
    await act(async () => root.render(<Harness todos={[{ ...todos[0], status: 'completed' }]} />))
    assert.equal(document.querySelector('[data-testid=header-plan-toggle]'), null)
    assert.deepEqual(state(), { workbench: true, preview: true })
  } finally { await act(async () => root.unmount()); dom.window.close() }
})

test('header hides empty conversation view tabs on a brand-new draft and restores them once messages exist', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/#/chat' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => root.render(<Header activeSession={null} hasMessages={false} viewTab="chat" onViewTabChange={() => {}} t={t} />))
    assert.equal(document.querySelector('[data-testid=chat-tab-conversation]'), null)
    assert.equal(document.querySelector('[data-testid=chat-tab-trace]'), null)
    assert.equal(document.querySelector('[data-testid=chat-tab-stats]'), null)

    await act(async () => root.render(<Header activeSession={{ title: 'Active' }} hasMessages viewTab="chat" onViewTabChange={() => {}} t={t} />))
    assert.ok(document.querySelector('[data-testid=chat-tab-conversation]'))
    assert.ok(document.querySelector('[data-testid=chat-tab-trace]'))
    assert.ok(document.querySelector('[data-testid=chat-tab-stats]'))
  } finally { await act(async () => root.unmount()); dom.window.close() }
})
