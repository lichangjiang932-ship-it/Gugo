import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { SettingsPluginsPanel } from '../../src/components/settings/SettingsPluginsPanel.jsx'
import { DshPluginCatalogSettings } from '../../src/components/settings/DshPluginCatalogSettings.jsx'
import { listDshPluginCompatibilityApi, dshFixtureActionApi } from '../../src/lib/pluginClient.js'
import translations from '../../src/i18n/domains/settings.js'

const t = key => translations.en[key.replace('settings.', '')] || key
function snapshot(state = 'disabled', entries = []) {
  return {
    ok: true, schemaVersion: 1, entries,
    fixture: { name: '@gugo/dsh-fixture', version: '1.0.0', stage: 'tool-verified', state, toolName: 'dsh_fixture_echo', scope: 'runtime-session' },
  }
}
function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
function setup() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(document.getElementById('root'))
  return { dom, root }
}
async function click(selector) {
  const button = document.querySelector(selector)
  assert.ok(button, selector)
  await act(async () => button.click())
}

test('native plugins settings fixture uses fixed local actions and never installs catalog items', async () => {
  const { dom, root } = setup()
  const originalFetch = globalThis.fetch
  const calls = []
  let fixtureState = 'disabled'
  let failNextAction = false
  const evidence = [
    { name: 'static-fixture', version: '1.0.0', stage: 'static-recognized' },
    { name: 'tool-fixture', version: '1.0.0', stage: 'tool-verified' },
    { name: 'full-fixture', version: '1.0.0', stage: 'integrated' },
    { name: 'new-version', version: '1.0.0', stage: 'integrated' },
  ]
  const catalog = {
    ok: true, compatibility: 'browse-only', page: 1, pageCount: 1, total: 4, skipped: 0, categories: [],
    plugins: evidence.map(entry => ({ name: entry.name, version: entry.name === 'new-version' ? '2.0.0' : entry.version, title: { en: entry.name }, description: {}, category: 'other', compatibility: 'browse-only' })),
  }
  globalThis.fetch = async (url, init = {}) => {
    const pathname = new URL(String(url), 'http://localhost').pathname
    calls.push({ pathname, init })
    if (pathname === '/api/plugins/dsh/compatibility') return response(snapshot(fixtureState, evidence))
    if (pathname === '/api/plugins/dsh/catalog') return response(catalog)
    if (pathname === '/api/plugins/runtime') return response({ ok: true, schemaVersion: 8, plugins: [] })
    if (pathname === '/api/plugins/packages') return response({ ok: true, schemaVersion: 1, store: { schemaVersion: 1, revision: 'sha256-' + 'a'.repeat(64), packages: [] } })
    if (pathname === '/api/plugins/dsh/fixture/enable' || pathname === '/api/plugins/dsh/fixture/uninstall') {
      assert.equal(init.method, 'POST')
      assert.equal(init.body, undefined)
      fixtureState = pathname.endsWith('/enable') ? 'enabled' : 'disabled'
      if (failNextAction) {
        failNextAction = false
        return response({ ok: false, error: { code: 'FIXTURE_FAILURE', message: 'private upstream reason' } }, 503)
      }
      return response(snapshot(fixtureState, evidence))
    }
    throw new Error(`unexpected path: ${pathname}`)
  }
  try {
    await act(async () => root.render(<SettingsPluginsPanel navigate={() => {}} t={t} />))
    assert.equal(calls.filter(call => call.pathname === '/api/plugins/dsh/catalog').length, 0, 'public catalog must not load on mount')
    const fixture = document.querySelector('[data-testid="dsh-compatibility-fixture"]')
    assert.match(fixture.textContent, /disabled by default after restart/i)
    assert.match(fixture.textContent, /dsh_fixture_echo/)
    assert.match(fixture.querySelector('[data-testid="dsh-fixture-state"]').textContent, /Disabled/)
    const beforeRuntimeReads = calls.filter(call => call.pathname === '/api/plugins/runtime').length
    await click('[data-testid="dsh-fixture-enable"]')
    assert.match(fixture.querySelector('[data-testid="dsh-fixture-state"]').textContent, /Enabled for this run/)
    assert.ok(calls.filter(call => call.pathname === '/api/plugins/runtime').length > beforeRuntimeReads)
    await click('[data-testid="dsh-fixture-uninstall"]')
    assert.match(fixture.querySelector('[data-testid="dsh-fixture-state"]').textContent, /Disabled/)

    const browse = [...document.querySelectorAll('button')].find(button => button.textContent === 'Browse catalog')
    await act(async () => browse.click())
    const rows = [...document.querySelectorAll('[data-testid="dsh-catalog-plugin"]')]
    assert.equal(rows.length, 4)
    assert.match(rows[0].textContent, /Static recognition · runtime unverified/)
    assert.match(rows[1].textContent, /Tool verified · not full integration/)
    assert.match(rows[2].textContent, /Integrated · catalog read-only/)
    assert.match(rows[3].textContent, /Browse only · unverified/)
    assert.ok(rows.every(row => !row.querySelector('button')))

    failNextAction = true
    await click('[data-testid="dsh-fixture-enable"]')
    assert.match(fixture.querySelector('[role="alert"]').textContent, /outcome is unknown/)
    assert.doesNotMatch(fixture.textContent, /private upstream reason/)
    assert.equal(fixture.querySelector('[data-testid="dsh-fixture-state"]'), null)
    assert.equal(fixture.querySelector('[data-testid="dsh-fixture-enable"]'), null)
    assert.equal(fixture.querySelector('[data-testid="dsh-fixture-uninstall"]'), null)
    const posts = calls.filter(call => call.init.method === 'POST').length
    await click('[data-testid="dsh-fixture-refresh"]')
    assert.match(fixture.querySelector('[data-testid="dsh-fixture-state"]').textContent, /Enabled for this run/)
    assert.equal(calls.filter(call => call.init.method === 'POST').length, posts, 'refresh must never replay uncertain action')
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('malformed or ambiguous compatibility snapshots fail closed and arbitrary action paths cannot be requested', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  const duplicate = { name: 'same', version: '1.0.0', stage: 'integrated' }
  globalThis.fetch = async () => { calls++; return response(snapshot('enabled', [duplicate, duplicate])) }
  try {
    await assert.rejects(listDshPluginCompatibilityApi(), /Duplicate/)
    await assert.rejects(dshFixtureActionApi('install'), /Invalid/)
    assert.equal(calls, 1)
    globalThis.fetch = async () => response({ ...snapshot('enabled'), fixture: { ...snapshot().fixture, scope: 'global' } })
    await assert.rejects(listDshPluginCompatibilityApi(), /Invalid/)
  } finally { globalThis.fetch = originalFetch }
})


test('fixture mutation has a synchronous click guard and its delayed result cannot refresh an unmounted view', async () => {
  const { dom, root } = setup()
  const originalFetch = globalThis.fetch
  let settle
  let posts = 0
  let runtimeRefreshes = 0
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === '/api/plugins/dsh/compatibility') return response(snapshot())
    assert.equal(String(url), '/api/plugins/dsh/fixture/enable')
    assert.equal(init.method, 'POST')
    posts++
    return new Promise(resolve => { settle = resolve })
  }
  let unmounted = false
  try {
    await act(async () => root.render(<DshPluginCatalogSettings t={t} onRuntimeChanged={() => runtimeRefreshes++} />))
    const selector = '[data-testid="dsh-fixture-enable"]'
    const button = document.querySelector(selector)
    await act(async () => { button.click(); button.click() })
    assert.equal(posts, 1, 'double click must not send two requests')
    assert.equal(document.querySelector(selector).disabled, true)
    assert.equal(document.querySelector('[data-testid="dsh-fixture-refresh"]').disabled, true)
    await act(async () => root.unmount())
    unmounted = true
    await act(async () => { settle(response(snapshot('enabled'))) })
    assert.equal(runtimeRefreshes, 0, 'unmounted view must not refresh its former parent')
    assert.equal(posts, 1)
  } finally {
    if (!unmounted) await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})
