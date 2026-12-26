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

function ConversationWithPlan({ todos, streaming = true }) {
  const planMessages = [{
    ...messages[0],
    meta: { streaming, toolCalls: [{
      id: 'manage-plan',
      name: 'manage_todos',
      status: 'success',
      arguments: '{}',
      result: JSON.stringify({ ok: true, todos }),
      textOffset: 0,
    }] },
  }]
  return <>
    <ChatSessionHeaderBar activeSession={{ title: 'Example', todos }} t={t} />
    <ChatPrimaryView messages={planMessages} isGenerating={streaming} viewTab="chat" t={t} />
  </>
}

test('confirmed live todos remain in the conversation without the old duplicate header or floating checklist', async (testContext) => {
  const dom = setupDom()
  const mount = document.getElementById('root')
  const root = createRoot(mount)
  testContext.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const todos = [
    { id: 'read', content: 'Read the spec', status: 'completed' },
    { id: 'build', content: 'Build the page', activeForm: 'Building the page', status: 'in_progress' },
  ]
  dom.window.localStorage.setItem('yma:chat:plan-visible', '1')
  await act(async () => root.render(<ConversationWithPlan todos={todos} />))
  const transcript = mount.querySelector('.chat-messages-shell')
  assert.match(transcript.textContent, /Working on the request/)
  const assertSinglePlan = () => {
    assert.equal(mount.querySelector('[data-testid="header-plan-toggle"], [data-testid="header-plan-progress"], [data-testid="header-plan-ring"], [data-testid="plan-card"]'), null)
    assert.equal(transcript.querySelectorAll('[data-testid="work-note"]').length, 1)
  }
  assertSinglePlan()
  const toggle = transcript.querySelector('[data-testid="work-note"] .work-fold')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  await act(async () => toggle.click())
  const statuses = () => [...transcript.querySelectorAll('.work-plan-detail ol li')].map(row => row.dataset.status)
  assert.match(transcript.querySelector('.work-plan-detail').textContent, /Read the spec/)
  assert.match(transcript.querySelector('.work-plan-detail').textContent, /Build the page/)
  assert.deepEqual(statuses(), ['completed', 'in_progress'])
  await act(async () => root.render(<ConversationWithPlan todos={todos.map(todo => ({ ...todo, status: 'completed' }))} streaming={false} />))
  assertSinglePlan()
  assert.deepEqual(statuses(), ['completed', 'completed'])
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
