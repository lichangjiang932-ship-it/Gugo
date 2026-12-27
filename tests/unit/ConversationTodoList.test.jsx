import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import ChatPrimaryView from '../../src/pages/ChatSplit/chatSplitView/ChatPrimaryView.jsx'
import ChatSessionHeaderBar from '../../src/pages/ChatSplit/chatSplitView/ChatSessionHeaderBar.jsx'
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
  return <>
    <ChatSessionHeaderBar activeSession={{ todos }} t={t} />
    <ChatPrimaryView messages={messages} todos={todos} isGenerating viewTab="chat" t={t} />
  </>
}

test('live todos do not add a header toggle or a checklist below the reply', async (testContext) => {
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

  assert.equal(mount.querySelector('[data-testid="header-plan-toggle"]'), null)
  await act(async () => root.render(<ConversationWithPlan todos={todos.map(todo => ({ ...todo, status: 'completed' }))} />))
  assert.equal(mount.querySelector('[data-testid="header-plan-progress"]'), null)
  assert.equal(mount.querySelector('[data-testid="plan-card"]'), null)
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
