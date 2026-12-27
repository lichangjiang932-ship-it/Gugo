import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { DshPluginCatalogSettings } from '../../src/components/settings/DshPluginCatalogSettings.jsx'

test('native DSH catalog loads only on action, paginates and searches without plugin install or icon requests', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(document.getElementById('root'))
  const originalFetch = globalThis.fetch
  const calls = []
  const catalogCalls = () => calls.filter(call => call.parsed.pathname === '/api/plugins/dsh/catalog')
  const labels = {
    'settings.dshCatalogLanguage': 'en', 'settings.dshCatalogBrowse': 'Browse catalog',
    'settings.dshCatalogBrowseOnly': 'Browse only', 'settings.dshCatalogNext': 'Next page',
    'settings.dshCatalogStaticRecognized': 'Static recognition',
    'settings.dshCatalogPrevious': 'Previous page', 'settings.dshCatalogCategory': 'Category',
  }
  const t = key => labels[key] || key
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(String(url), 'http://localhost')
    calls.push({ parsed, init })
    if (parsed.pathname === '/api/plugins/dsh/compatibility') return new Response(JSON.stringify({
      ok: true, schemaVersion: 1, entries: [{ name: '@xmanrui/dsh-im', version: '5.16.1', stage: 'static-recognized' }],
      fixture: { name: '@gugo/dsh-fixture', version: '1.0.0', stage: 'tool-verified', state: 'disabled', toolName: 'dsh_fixture', scope: 'runtime-session' },
    }))
    const page = Number(parsed.searchParams.get('page'))
    const data = {
      ok: true, compatibility: 'browse-only', page, pageCount: 2, total: 25, skipped: 0,
      categories: [{ id: 'im', title: { en: 'Messaging', zh: '消息' } }],
      plugins: [{
        name: '@xmanrui/dsh-im', title: { en: '<img src=evil>', zh: '消息' },
        description: { en: 'Messaging bridge', zh: '消息桥' }, version: page === 1 ? '5.16.1' : '5.16.2',
        category: 'im', compatibility: 'browse-only', sourceUrl: page === 1 ? 'https://github.com/xmanrui/dsh-im' : 'javascript:evil()',
        icon: 'https://evil.invalid/beacon',
      }],
    }
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })
  }
  try {
    await act(async () => root.render(<DshPluginCatalogSettings t={t} />))
    assert.equal(catalogCalls().length, 0)
    assert.equal(calls.length, 1, 'only local compatibility status requested on mount')
    await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent === 'Browse catalog').click())
    assert.equal(catalogCalls().length, 1)
    assert.equal(catalogCalls()[0].parsed.pathname, '/api/plugins/dsh/catalog')
    assert.equal(document.querySelectorAll('img').length, 0)
    assert.equal(document.querySelector('[data-testid="dsh-catalog-plugin"] h3').textContent, '<img src=evil>')
    assert.ok(document.querySelector('a[href="https://github.com/xmanrui/dsh-im"]'))
    assert.match(document.body.textContent, /Static recognition/)
    await act(async () => document.querySelector('[aria-label="Next page"]').click())
    assert.equal(catalogCalls()[1].parsed.searchParams.get('page'), '2')
    assert.match(document.body.textContent, /Browse only/, 'newer version must not inherit old compatibility evidence')
    assert.equal(document.querySelector('a[href]'), null)
    const category = document.querySelector('select[aria-label="Category"]')
    await act(async () => { category.value = 'im'; category.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    assert.equal(catalogCalls()[2].parsed.searchParams.get('category'), 'im')
    assert.equal(catalogCalls()[2].parsed.searchParams.get('page'), '1')
    assert.ok(calls.every(({ init }) => !init.method || init.method === 'GET'))
    assert.equal(document.querySelectorAll('[data-testid="dsh-catalog-plugin"] button').length, 0, 'directory cannot start package actions')
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})
