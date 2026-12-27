import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { MAX_PREVIEW_HTML_BYTES } from '../../shared/previewLimits.js'

test('an oversized HTML preview is refused without issuing a session and preserves the original link', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/chat' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { createRoot } = await import('react-dom/client')
  const { InteractiveHtmlFilePreview } = await import('../../src/pages/ChatSplit/preview/HtmlFilePreview.jsx')
  const rootElement = document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const t = key => key
  let calls = []
  try {
    globalThis.fetch = async (...args) => {
      calls.push(args)
      throw new Error('Unexpected preview session request')
    }
    const workspaceUrl = '/api/local-files/workspace-file/test-file'
    const file = { filename: 'large.html', size: MAX_PREVIEW_HTML_BYTES + 1, workspaceFile: true }
    await act(async () => root.render(<InteractiveHtmlFilePreview file={file} t={t} url={workspaceUrl} />))
    assert.equal(calls.length, 0)
    assert.ok(rootElement.querySelector('[data-testid="unsupported-file-preview"]'))
    assert.match(rootElement.textContent, /chatPreview\.htmlTooLarge/)
    assert.equal(rootElement.querySelector('iframe'), null)
    assert.equal(rootElement.querySelector('a')?.getAttribute('href'), workspaceUrl)

    // The file may grow after the caller reads metadata. The host response must
    // trigger the same safe fallback for each preview session kind.
    for (const [url, code] of [
      [workspaceUrl, 'LOCAL_HTML_PREVIEW_ENTRY_TOO_LARGE'],
      ['/api/artifacts/generated.html', 'ARTIFACT_HTML_PREVIEW_TOO_LARGE'],
    ]) {
      calls = []
      globalThis.fetch = async (input, options) => {
        calls.push([input, options?.method])
        return new Response(JSON.stringify({ error: { code, message: 'HTML exceeds limit' } }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      await act(async () => root.render(<InteractiveHtmlFilePreview key={url} file={{ filename: 'grew.html', size: 1 }} t={t} url={url} />))
      assert.equal(calls.length, 1)
      assert.equal(calls[0][1], 'POST')
      assert.ok(rootElement.querySelector('[data-testid="unsupported-file-preview"]'))
      assert.match(rootElement.textContent, /chatPreview\.htmlTooLarge/)
      assert.equal(rootElement.querySelector('iframe'), null)
      assert.equal(rootElement.querySelector('a')?.getAttribute('href'), url)
    }
  } finally {
    globalThis.fetch = originalFetch
    await act(async () => root.unmount())
    dom.window.close()
  }
})
