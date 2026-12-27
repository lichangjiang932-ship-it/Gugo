import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import {
  createDshPluginCatalogService, DSH_CATALOG_MAX_BYTES, DSH_CATALOG_MAX_ENTRIES,
  DSH_CATALOG_SOURCE, parseDshPluginCatalog, queryDshPluginCatalog,
} from '../server/services/dshPluginCatalogService.js'
import { handleDshPluginCatalogRequest } from '../server/routes/dshPluginCatalogRoutes.js'
import { handlePluginRequest } from '../server/routes/pluginRoutes.js'
import { bootstrapAuth } from '../server/adapters/authAccount.js'

const item = (index, extra = {}) => ({
  name: 'dsh-plugin-' + index, title: { en: 'Plugin ' + index, zh: '中文插件 ' + index },
  description: { en: 'Example feature', zh: '消息功能' }, metadata: { category: index % 2 ? 'im' : 'tools' },
  versions: [{ version: '1.0.0', source: { type: 'npm' } }, { version: '2.0.0', engines: { dsh: '^0.2.2' } }],
  repository: { url: 'https://github.com/example/repo-' + index }, ...extra,
})
const fixture = (count = 60) => ({
  format: 1,
  metadata: { categories: { im: { title: { en: 'IM', zh: '消息' } }, tools: { title: 'Tools' } } },
  plugins: Array.from({ length: count }, (_, index) => item(index)),
})
const response = raw => new Response(JSON.stringify(raw), { headers: { 'content-type': 'application/json; charset=utf-8' } })

test('format 1 projection keeps searchable bilingual metadata, version, category and bounded pagination', () => {
  const catalog = parseDshPluginCatalog(fixture())
  assert.equal(catalog.plugins.length, 60)
  assert.equal(catalog.plugins[0].version, '2.0.0')
  assert.equal(catalog.plugins[0].dshRange, '^0.2.2')
  const page = queryDshPluginCatalog(catalog, { query: '消息功能', category: 'im', page: 2 })
  assert.equal(page.total, 30)
  assert.equal(page.plugins.length, 6)
  assert.equal(page.pageCount, 2)
  assert.equal(page.plugins[0].name, 'dsh-plugin-49')
  assert.equal(page.compatibility, 'browse-only')
  assert.equal(queryDshPluginCatalog(catalog, { query: 'dsh-plugin-5' }).total, 11)
  assert.throws(() => queryDshPluginCatalog(catalog, { page: 0 }), { code: 'DSH_CATALOG_QUERY_INVALID' })
})

test('hostile catalog metadata cannot expose executable specs, external icons or unsafe links', () => {
  const badUrls = ['javascript:alert(1)', 'http://github.com/example/repo', 'https://user@github.com/example/repo',
    'https://127.0.0.1/admin', 'https://github.com.evil.invalid/example/repo', 'https://github.com/example/repo?token=abc']
  const raw = fixture(0)
  raw.plugins = badUrls.map((url, index) => item(index, {
    repository: { url }, icon: 'https://example.invalid/beacon', homepage: 'javascript:alert(1)',
    title: '<img src=evil>\u202E', installTarget: 'npm:evil', versions: [{ version: '1.0.0', source: { type: 'git', url: 'file:///evil' } }],
  }))
  raw.plugins.push(item(0), item(100, { name: '../../escape' }))
  const catalog = parseDshPluginCatalog(raw)
  assert.equal(catalog.skipped, 2)
  for (const plugin of catalog.plugins) {
    assert.equal(plugin.sourceUrl, 'https://www.npmjs.com/package/' + plugin.name)
    assert.equal(plugin.title.en, '<img src=evil>')
    assert.equal(Object.hasOwn(plugin, 'icon'), false)
    assert.equal(Object.hasOwn(plugin, 'installTarget'), false)
    assert.equal(Object.hasOwn(plugin, 'versions'), false)
    assert.equal(plugin.compatibility, 'browse-only')
  }
  assert.throws(() => parseDshPluginCatalog({ format: 2, plugins: [] }), { code: 'DSH_CATALOG_FORMAT_INVALID' })
  assert.throws(() => parseDshPluginCatalog({ format: 1, plugins: Array(DSH_CATALOG_MAX_ENTRIES + 1).fill({}) }), { code: 'DSH_CATALOG_TOO_LARGE' })
})

test('service uses exactly one fixed no-redirect request, coalesces/cache searches, and respects pure-local', async () => {
  const calls = []
  let clock = 10
  const list = createDshPluginCatalogService({
    now: () => clock,
    outboundFetch: async (...args) => { calls.push(args); return response(fixture()) },
  })
  const [all, searched] = await Promise.all([list(), list({ query: '消息', category: 'im' })])
  assert.equal(all.total, 60)
  assert.equal(searched.total, 30)
  assert.equal(calls.length, 1)
  const [url, init, options] = calls[0]
  assert.equal(url, DSH_CATALOG_SOURCE)
  assert.equal(init.method, 'GET')
  assert.deepEqual(init.headers, { Accept: 'application/json' })
  assert.equal(init.credentials, 'omit')
  assert.equal(options.maxRedirects, 0)
  assert.equal(options.allowLocal, false)
  assert.equal(options.allowCrossOriginRedirects, false)
  await assert.rejects(list({ env: { GUGO_PURE_LOCAL_MODE: '1' } }), { code: 'DSH_CATALOG_OFFLINE_BLOCKED' })
  assert.equal(calls.length, 1)
  clock += 6 * 60_000
  await list()
  assert.equal(calls.length, 2)
})

test('declared and streamed oversize responses cancel; unexpected redirect or non-JSON fails closed', async () => {
  let declaredCancelled = false
  const declared = new Response(new ReadableStream({ cancel() { declaredCancelled = true } }), {
    headers: { 'content-type': 'application/json', 'content-length': String(DSH_CATALOG_MAX_BYTES + 1) },
  })
  await assert.rejects(createDshPluginCatalogService({ outboundFetch: async () => declared })(), { code: 'DSH_CATALOG_TOO_LARGE' })
  assert.equal(declaredCancelled, true)
  const megabyte = new Uint8Array(1024 * 1024)
  let streamCancelled = false
  const streamed = new Response(new ReadableStream({
    pull(controller) { controller.enqueue(megabyte) },
    cancel() { streamCancelled = true },
  }), { headers: { 'content-type': 'application/json' } })
  await assert.rejects(createDshPluginCatalogService({ outboundFetch: async () => streamed })(), { code: 'DSH_CATALOG_TOO_LARGE' })
  assert.equal(streamCancelled, true)
  const redirect = new Response('', { status: 302, headers: { location: 'http://127.0.0.1/admin' } })
  await assert.rejects(createDshPluginCatalogService({ outboundFetch: async () => redirect })(), { code: 'DSH_CATALOG_FETCH_FAILED' })
  const invalid = new Response('<script>evil</script>', { headers: { 'content-type': 'application/json' } })
  await assert.rejects(createDshPluginCatalogService({ outboundFetch: async () => invalid })(), { code: 'DSH_CATALOG_FORMAT_INVALID' })
})

test('catalog route is authenticated local-owner and rejects mutation, arbitrary URLs and malformed pages before fetching', async () => {
  const env = { AUTH_MODE: 'local' }
  const { token } = bootstrapAuth({ env })
  let calls = 0
  const handler = (req, res) => handleDshPluginCatalogRequest(req, res, {
    env, listCatalog: async ({ query, category, page }) => {
      calls++
      return queryDshPluginCatalog(parseDshPluginCatalog(fixture()), { query, category, page })
    },
  })
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/api/plugins/dsh/catalog'
  const headers = { Authorization: 'Bearer ' + token }
  try {
    assert.equal((await fetch(url)).status, 401)
    for (const suffix of ['?url=https://example.invalid', '?page=0', '?page=1101', '?q=a&q=b']) {
      assert.equal((await fetch(url + suffix, { headers })).status, 400, suffix)
    }
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 405)
    assert.equal(calls, 0)
    const result = await fetch(url + '?q=消息&category=im&page=2', { headers })
    assert.equal(result.status, 200)
    assert.equal((await result.json()).plugins.length, 6)
    assert.equal(calls, 1)
  } finally { await new Promise(resolve => server.close(resolve)) }

  // Ensure the exact path is intercepted in the real plugin routes and does
  // not fall through to public plugin listing, without touching the network.
  const real = http.createServer((req, res) => handlePluginRequest(req, res, { env }))
  await new Promise(resolve => real.listen(0, '127.0.0.1', resolve))
  try {
    const result = await fetch('http://127.0.0.1:' + real.address().port + '/api/plugins/dsh/catalog')
    assert.equal(result.status, 401)
    assert.equal((await result.json()).error.code, 'UNAUTHORIZED')
  } finally { await new Promise(resolve => real.close(resolve)) }
})
