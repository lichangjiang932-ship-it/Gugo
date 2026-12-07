import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import NewChatGlyph from '../../src/components/leftRail/NewChatGlyph.jsx'
import SessionList from '../../src/components/leftRail/SessionList.jsx'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

test('project and recent new-chat actions use the inline plus glyph and preserve their distinct targets', async context => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.getElementById('root')), projects = []
  let recent = 0
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  await act(async () => root.render(<SessionList sessions={[{ id: 's', title: 'Fixture', workspacePath: 'D:/fixture/project', createdAt: 1 }]} openMenuId={null} onMenuClose={() => {}} onNewInProject={path => projects.push(path)} onNewRecent={() => { recent += 1 }} t={key => key} />))
  const buttons = [...document.querySelectorAll('svg[data-new-chat-glyph=inline-plus]')].map(svg => svg.closest('button'))
  assert.equal(buttons.length, 2)
  for (const button of buttons) await act(async () => button.click())
  assert.equal(projects.length, 1)
  assert.equal(recent, 1)
})

test('new chat renders crisp Lucide compose and inline-plus variants with consistent stroke geometry', () => {
  for (const [variant, expectedGlyph, expectedClass] of [
    ['compose', 'compose', 'lucide-message-square-plus'],
    ['inline', 'inline-plus', 'lucide-plus'],
  ]) {
    const dom = new JSDOM(renderToStaticMarkup(<NewChatGlyph variant={variant} className="h-[17px] w-[17px]" />))
    const svg = dom.window.document.querySelector('svg')
    assert.equal(svg.getAttribute('data-new-chat-glyph'), expectedGlyph)
    assert.ok(svg.classList.contains(expectedClass))
    assert.equal(svg.getAttribute('viewBox'), '0 0 24 24')
    assert.equal(svg.getAttribute('stroke'), 'currentColor')
    assert.equal(svg.getAttribute('aria-hidden'), 'true')
    assert.equal(Boolean(svg.querySelector('circle')), false)
    assert.equal(Boolean(svg.querySelector('[class*=fill-accent]')), false)
    dom.window.close()
  }
})
