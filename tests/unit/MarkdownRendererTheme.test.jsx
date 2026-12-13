import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import MarkdownRenderer from '../../src/components/MarkdownRenderer.jsx'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: dom.window.navigator,
  })
  return dom
}

test('MarkdownRenderer emits highlighted tokens inside a semantic code-block shell', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)

  await act(async () => {
    root.render(
      <MarkdownRenderer>{'```js\nconst answer = "ready"\n```'}</MarkdownRenderer>,
    )
  })

  try {
    const shell = rootElement.querySelector('.chat-code-block')
    assert.ok(shell)
    assert.match(shell.className, /border-ink\/10/)
    assert.match(shell.className, /bg-paper-2\/70/)
    assert.doesNotMatch(shell.className, /(?:border|bg|text)-neutral-/)
    assert.ok(shell.querySelector('.chat-code-block-header'))
    assert.ok(shell.querySelector('pre.chat-code-scroll'))

    const highlighted = shell.querySelector('code.hljs.language-js')
    assert.ok(highlighted)
    assert.equal(highlighted.querySelector('.hljs-keyword')?.textContent, 'const')
    assert.equal(highlighted.querySelector('.hljs-string')?.textContent, '"ready"')
    assert.equal(shell.querySelectorAll('button').length, 1)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('streamed code stays readable without re-highlighting or remounting until completion', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const first = '```js\nconst first = "ready"\n'
  const next = first + 'const second = "done"\n```'
  const render = (text, streaming) => act(async () => root.render(
    <MarkdownRenderer streaming={streaming} artifactReferences={[]} onLinkClick={() => false}>{text}</MarkdownRenderer>,
  ))
  try {
    await render(first, true)
    const scroll = rootElement.querySelector('pre.chat-code-scroll')
    assert.ok(scroll)
    assert.match(scroll.textContent, /const first = "ready"/)
    scroll.scrollLeft = 47
    await render(next, true)
    const updated = rootElement.querySelector('pre.chat-code-scroll')
    assert.ok(updated === scroll, 'a streaming append should not remount the existing code block')
    assert.equal(updated.scrollLeft, 47)
    assert.equal(updated.querySelector('.hljs-keyword'), null, 'do not highlight the cumulative draft on each packet')
    assert.match(updated.textContent, /const second = "done"/)
    await render(next, false)
    const complete = rootElement.querySelector('pre.chat-code-scroll')
    assert.ok(complete === scroll, 'final highlighting should preserve the scroll container')
    assert.equal(complete.querySelectorAll('.hljs-keyword').length, 2)
    assert.equal(complete.querySelector('code').textContent, next.slice('```js\n'.length, -3))
    await render('```\nplain\n```', true)
    assert.equal(rootElement.querySelector('pre code').classList.contains('rounded-control'), false)
    const table = '|a|b|\n|---|---|\n|1|2|'
    await render(table, true)
    const firstCell = rootElement.querySelector('table td')
    assert.ok(firstCell)
    await render(`${table}\n|3|4|`, true)
    assert.equal(rootElement.querySelector('table td'), firstCell)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
