import assert from 'node:assert/strict'
import test from 'node:test'
import { act, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { buildLocalSessionSearchResults } from '../../src/lib/localSessionSearchIndex.js'
import { DEFAULT_MESSAGE_WINDOW_SIZE } from '../../src/lib/messageWindow.js'
import useChatMessageViewport from '../../src/pages/ChatSplit/chatMessages/useChatMessageViewport.js'
import useSessionMutationDispatch from '../../src/store/useSessionMutationDispatch.js'
import { setupDom } from './helpers/messageRowActivityTestUtils.js'

function SessionLifecycle({ state }) {
  useSessionMutationDispatch({ state, stateRef: useRef(state) })
  return null
}

test('switch and background deletion invalidate both indexes while callers retain the original objects', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  let reads = 0
  const content = [{ get text() { reads++; return 'needle' } }]
  const session = { id: 'a', messages: [{ id: 'one', content }] }
  const other = { id: 'b', messages: [] }
  const render = (activeSessionId, sessions) => act(async () => root.render(
    <SessionLifecycle state={{ activeSessionId, sessions }} />,
  ))
  const search = () => assert.equal(buildLocalSessionSearchResults([session], 'needle').length, 1)
  try {
    await render('a', [session, other])
    search()
    search()
    assert.equal(reads, 1)
    await render('b', [session, other])
    search()
    assert.equal(reads, 2)
    await render('b', [other])
    search()
    assert.equal(reads, 3)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

function HistoryViewport({ onRequest }) {
  const size = DEFAULT_MESSAGE_WINDOW_SIZE
  const [messages, setMessages] = useState(() => Array.from({ length: size }, (_, i) => ({ id: 'm' + (size + i) })))
  const viewport = useChatMessageViewport({ messages, loadHistory: async () => {
    onRequest()
    const earlier = Array.from({ length: size }, (_, i) => ({ id: 'm' + i }))
    setMessages([...earlier, ...messages])
    return true
  } })
  const { bindContainer, loadEarlierMessages, visibleMessages, hiddenCount } = viewport
  return <div ref={bindContainer}>
    <button type="button" onClick={loadEarlierMessages}>Earlier</button>
    {visibleMessages.map((message, i) => (
      <div key={message.id} data-chat-message-index={hiddenCount + i}>{message.id}</div>
    ))}
  </div>
}

test('earlier click reveals the preceding page and uses the local window before requesting again', async () => {
  const dom = setupDom()
  const root = createRoot(document.getElementById('root'))
  let requests = 0
  const click = () => act(async () => document.querySelector('button').click())
  const rows = () => document.querySelectorAll('[data-chat-message-index]')
  try {
    await act(async () => root.render(<HistoryViewport onRequest={() => { requests++ }} />))
    await click()
    assert.equal(rows().length, DEFAULT_MESSAGE_WINDOW_SIZE)
    assert.equal(rows()[0].textContent, 'm' + DEFAULT_MESSAGE_WINDOW_SIZE / 2)
    await click()
    assert.equal(rows()[0].textContent, 'm0')
    assert.equal(requests, 1)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
