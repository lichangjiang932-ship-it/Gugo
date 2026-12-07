import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'

import SessionList from '../../src/components/leftRail/SessionList.jsx'

test('SessionList inline rename keeps focus after closing the session menu and commits typed title', async (context) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const root = createRoot(document.getElementById('root'))
  context.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })

  const renamed = []
  function Harness() {
    const [openMenuId, setOpenMenuId] = useState(null)
    return (
      <SessionList
        sessions={[{ id: 's1', title: 'Old Title', createdAt: 1000 }]}
        activeSessionId="s1"
        openMenuId={openMenuId}
        onOpen={() => {}}
        onMenuOpen={(id) => setOpenMenuId(id)}
        onMenuToggle={(id) => setOpenMenuId((cur) => (cur === id ? null : id))}
        onMenuClose={() => setOpenMenuId(null)}
        onPinToggle={() => {}}
        onArchiveToggle={() => {}}
        onRename={(session, title) => renamed.push({ id: session.id, title })}
        onDelete={() => {}}
        t={(key) => key}
      />
    )
  }

  await act(async () => root.render(<Harness />))
  const trigger = document.querySelector('[aria-haspopup="menu"]')
  await act(async () => trigger.click())
  const menuItems = [...document.querySelectorAll('[role="menuitem"]')]
  const renameBtn = menuItems.find((btn) => btn.textContent.includes('nav.renameSession'))
  assert.ok(renameBtn, 'rename menu item must exist')
  await act(async () => renameBtn.click())

  const input = document.querySelector('[data-session-rename-input]')
  assert.ok(input, 'rename input must stay mounted after menu closes instead of immediately blurring')
  assert.equal(document.activeElement, input, 'rename input must retain focus rather than returning focus to menu trigger')
  assert.equal(renamed.length, 0)
})
