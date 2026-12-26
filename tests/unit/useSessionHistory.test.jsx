import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import useSessionHistory from '../../src/pages/ChatSplit/chatMessages/useSessionHistory.js'

test('useSessionHistory stays inert without an AppProvider and never dispatches while inactive', async (context) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  let latest = null
  function Probe({ sessionId, needFull }) {
    latest = useSessionHistory({ sessionId, needFull })
    return <output>{JSON.stringify({ remaining: latest.remaining, loaded: latest.load() })}</output>
  }
  const root = createRoot(document.getElementById('root'))
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  await act(async () => root.render(<Probe sessionId="session-1" needFull />))
  assert.deepEqual(JSON.parse(document.querySelector('output').textContent), { remaining: 0, loaded: false })
  assert.equal(latest.load(false), false)
  assert.equal(latest.load(true), false)
  assert.equal(latest.remaining, 0)

  await act(async () => root.render(<Probe sessionId="session-1" needFull={false} />))
  assert.equal(latest.load(), false)
  assert.equal(latest.remaining, 0)
})
