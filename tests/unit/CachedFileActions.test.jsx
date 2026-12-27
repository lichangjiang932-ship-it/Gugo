import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import FileActions from '../../src/pages/ChatSplit/preview/FileActions.jsx'
import UnsupportedFilePreview from '../../src/pages/ChatSplit/preview/UnsupportedFilePreview.jsx'
import { translateKey } from '../../src/i18n/translations.js'

const file = { filename: 'file.pdf', path: 'D:\\project\\file.pdf', type: 'pdf',
  url: '/api/local-files/verified/receipt?turnId=turn' }
const t = key => translateKey(key, 'zh')

function setup(context) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/chat' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const element = document.getElementById('root')
  const root = createRoot(element)
  const calls = []
  dom.window.localStorage.setItem('your-model-atelier:auth-token', 'synthetic-token')
  dom.window.gugoDesktop = { isDesktop: true, fileAction: async payload => {
    calls.push(payload)
    return { ok: false, error: { code: 'DESKTOP_FILE_ORIGINAL_MISSING_CACHED' } }
  } }
  context.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  return { element, root, calls }
}

test('missing native reveal explains recovery copy and offers explicit authorized download', async context => {
  const { element, root, calls } = setup(context)
  await act(async () => root.render(<FileActions file={file} t={t} />))
  element.querySelector('details').open = true
  await act(async () => element.querySelector('[data-testid="preview-open-reveal"]').click())
  assert.deepEqual(calls, [{ action: 'reveal', reference: { kind: 'verified', fileId: 'receipt', turnId: 'turn' }, authToken: 'synthetic-token' }])
  const alert = element.querySelector('[role="alert"]')
  assert.ok(alert)
  assert.ok(alert.textContent.includes(t('chatPreview.originalMissingCached')))
  assert.equal(alert.textContent.includes(t('chatPreview.fileRevealRequested')), false)
  const link = alert.querySelector('[data-testid="preview-download-cached"]')
  assert.equal(link.download, file.filename)
  assert.equal(link.getAttribute('href'), file.url + '&token=synthetic-token')
  assert.equal(link.textContent, t('chatPreview.downloadCachedCopy'))
  assert.equal(element.querySelector('[role="status"]'), null)
})

test('unsupported-file native action also offers cache recovery instead of claiming success', async context => {
  const { element, root, calls } = setup(context)
  await act(async () => root.render(<UnsupportedFilePreview file={file} url={file.url} t={t} />))
  await act(async () => element.querySelector('[data-testid="unsupported-open-default-app"]').click())
  assert.equal(calls[0].action, 'open')
  const alert = element.querySelector('[role="alert"]')
  assert.ok(alert.textContent.includes(t('chatPreview.originalMissingCached')))
  assert.equal(alert.querySelector('[data-testid="unsupported-download-cached"]').download, file.filename)
  assert.equal(element.querySelector('[role="status"]'), null)
})
