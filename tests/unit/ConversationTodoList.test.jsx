import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'

import ChatPrimaryView from '../../src/pages/ChatSplit/chatSplitView/ChatPrimaryView.jsx'
import ChatSessionHeaderBar from '../../src/pages/ChatSplit/chatSplitView/ChatSessionHeaderBar.jsx'
import PlanCard from '../../src/pages/ChatSplit/chatSplitView/PlanCard.jsx'
import { translateKey } from '../../src/i18n/translations.js'

const t = (key, values = {}) => translateKey(key, 'en').replace(/\{(\w+)\}/g, (_, name) => values[name])

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/chat',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

const messages = [{ id: 'reply', role: 'assistant', content: 'Working on the request.', meta: { streaming: true } }]

function ConversationWithPlan({ todos }) {
  const [open, setOpen] = useState(false)
  return <>
    <ChatSessionHeaderBar todos={todos} planVisible={open} onOpenPlan={() => setOpen(true)} onClosePlan={() => setOpen(false)} t={t} />
    <ChatPrimaryView messages={messages} todos={todos} isGenerating viewTab="chat" t={t} />
    {open && <PlanCard todos={todos} onClose={() => setOpen(false)} t={t} />}
  </>
}

test('live todos update the header and its plan, without a second checklist below the reply', async (testContext) => {
  const dom = setupDom()
  const mount = document.getElementById('root')
  const root = createRoot(mount)
  testContext.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const todos = [
    { id: 'read', content: 'Read the spec', status: 'completed' },
    { id: 'build', content: 'Build the page', activeForm: 'Building the page', status: 'in_progress' },
  ]
  await act(async () => root.render(<ConversationWithPlan todos={todos} />))
  const transcript = mount.querySelector('.chat-messages-shell')
  assert.match(transcript.textContent, /Working on the request/)
  assert.doesNotMatch(transcript.textContent, /Read the spec|Building the page/)
  assert.equal(transcript.querySelector('[data-testid="conversation-todos"]'), null)

  const toggle = mount.querySelector('[data-testid="header-plan-toggle"]')
  const progress = () => mount.querySelector('[data-testid="header-plan-progress"]').textContent
  assert.equal(progress(), '1/2')
  await act(async () => toggle.click())
  const plan = mount.querySelector('[data-testid="plan-card"]')
  assert.match(plan.textContent, /Read the spec/)
  assert.match(plan.textContent, /Building the page/)

  await act(async () => root.render(<ConversationWithPlan todos={todos.map(todo => ({ ...todo, status: 'completed' }))} />))
  assert.equal(progress(), '2/2')
  assert.equal(plan.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '2')
  assert.deepEqual([...plan.querySelectorAll('[data-testid="workbench-plan-task"]')].map(row => row.dataset.status), ['completed', 'completed'])
  assert.equal(transcript.querySelector('[data-testid="conversation-todos"]'), null)
})

test('switching tabs reuses the transcript DOM but switching owners starts a new transcript', async (testContext) => {
  const dom = setupDom()
  const mount = document.getElementById('root')
  const root = createRoot(mount)
  testContext.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const render = async (viewTab, recoveryOwnerScope) => {
    await act(async () => root.render(<ChatPrimaryView messages={messages} viewTab={viewTab} recoveryOwnerScope={recoveryOwnerScope} t={t} />))
  }
  const ownerA = '["local","owner-a"]'
  await render('chat', ownerA)
  const original = mount.querySelector('.chat-messages-shell')
  assert.ok(original)
  await render('stats', ownerA)
  assert.ok(mount.querySelector('[data-testid="session-stats-view"]'))
  assert.equal(original.style.display, 'none')
  await render('chat', ownerA)
  assert.equal(mount.querySelector('.chat-messages-shell'), original)
  assert.notEqual(original.style.display, 'none')
  await render('chat', '["local","owner-b"]')
  assert.notEqual(mount.querySelector('.chat-messages-shell'), original)
  assert.equal(original.isConnected, false)
})
