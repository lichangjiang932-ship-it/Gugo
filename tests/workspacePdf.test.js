import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchWorkspacePdf, isInlinePdfUrl, WORKSPACE_PDF_MAX_BYTES, workspacePdfPageScale } from '../src/lib/workspacePdf.js'
import { setAuthToken } from '../src/lib/accountClient.js'

const endpoint = '/api/local-files/workspace-file/' + 'a'.repeat(32)

function useLocalHost(context) {
  const previous = globalThis.window
  globalThis.window = { location: { origin: 'http://localhost:5175' } }
  setAuthToken('owner-current-token')
  context.after(() => { setAuthToken(''); globalThis.window = previous })
}

test('workspace PDF fetch uses only scoped same-origin endpoint and current Authorization header', async context => {
  useLocalHost(context)
  const bytes = Uint8Array.from([37, 80, 68, 70])
  const result = await fetchWorkspacePdf({
    url: endpoint + '?token=stale-query-token',
    fetchImpl: async (url, options) => {
      assert.equal(url, endpoint + '?preview=1')
      assert.equal(options.headers.Authorization, 'Bearer owner-current-token')
      assert.equal(options.redirect, 'error')
      assert.equal(options.referrerPolicy, 'no-referrer')
      return new Response(bytes)
    },
  })
  assert.deepEqual(result, bytes)
  for (const url of ['https://example.invalid' + endpoint, '/api/other', endpoint + '/other']) {
    await assert.rejects(fetchWorkspacePdf({ url, fetchImpl: () => assert.fail('must not fetch') }),
      { code: 'WORKSPACE_FILE_DENIED' })
  }
})

test('workspace PDF fetch rejects denied response and owner change instead of delivering stale bytes', async context => {
  useLocalHost(context)
  await assert.rejects(fetchWorkspacePdf({ url: endpoint, fetchImpl: async () => new Response('', { status: 403 }) }),
    /403/u)
  await assert.rejects(fetchWorkspacePdf({
    url: endpoint, fetchImpl: async () => {
      setAuthToken('different-owner-token')
      return new Response('stale bytes')
    },
  }), { name: 'AbortError' })
})

test('workspace PDF byte cap rejects both declared and actual oversized responses', async context => {
  useLocalHost(context)
  await assert.rejects(fetchWorkspacePdf({
    url: endpoint, fetchImpl: async () => new Response('', { headers: { 'content-length': WORKSPACE_PDF_MAX_BYTES + 1 } }),
  }), { code: 'WORKSPACE_PDF_TOO_LARGE' })
  let cancelled = false
  const chunk = new Uint8Array(1024 * 1024)
  const body = new ReadableStream({ pull(controller) { controller.enqueue(chunk) }, cancel() { cancelled = true } })
  await assert.rejects(fetchWorkspacePdf({ url: endpoint, fetchImpl: async () => new Response(body) }),
    { code: 'WORKSPACE_PDF_TOO_LARGE' })
  assert.equal(cancelled, true)
})

test('workspace PDF responsive scale fits narrow/sidebar, widens, and preserves explicit zoom', () => {
  const page = { width: 612, height: 792 }
  const narrow = workspacePdfPageScale(page, 426, 'fit', 2)
  const wide = workspacePdfPageScale(page, 900, 'fit', 2)
  const zoomed = workspacePdfPageScale(page, 426, '150', 2)
  assert.equal(Math.round(narrow.width), 410)
  assert.ok(wide.width > narrow.width)
  assert.equal(Math.round(zoomed.width), 918)
  assert.equal(narrow.canvasWidth, Math.floor(narrow.width * 2))
})

test('huge PDF pages and high-DPI scaling cannot allocate unbounded canvases', () => {
  for (const page of [{ width: 100000, height: 100000 }, { width: 0.1, height: 3000000 }]) {
    const bounds = workspacePdfPageScale(page, 300, '200', 99)
    assert.ok(bounds.canvasWidth <= 8192 && bounds.canvasHeight <= 8192)
    assert.ok(bounds.canvasWidth * bounds.canvasHeight <= 8 * 1024 * 1024)
  }
  assert.throws(() => workspacePdfPageScale({ width: Infinity, height: 10 }, 426), { code: 'WORKSPACE_PDF_INVALID_SIZE' })
})

test('sidebar PDFs from attachments, local receipts and artifacts use authenticated same-origin reads', async context => {
  useLocalHost(context)
  for (const path of ['/api/attachments/test/content', '/api/local-files/verified/test', '/api/artifacts/test.pdf']) {
    await fetchWorkspacePdf({ url: path + '?turnId=test&token=stale', workspaceFile: false, fetchImpl: async (url, options) => {
      assert.equal(url, path + '?turnId=test&preview=1')
      assert.equal(options.headers.Authorization, 'Bearer owner-current-token')
      return new Response('pdf')
    } })
  }
  for (const url of ['https://external.invalid/api/artifacts/test.pdf', '/api/other', '/api/artifacts/other/thing']) {
    await assert.rejects(fetchWorkspacePdf({ url, workspaceFile: false, fetchImpl: () => assert.fail('unexpected fetch') }),
      { code: 'WORKSPACE_FILE_DENIED' })
  }
})

test('local inline PDFs are credentialless and cannot bypass a workspace-file grant', async context => {
  useLocalHost(context)
  const data = 'data:application/pdf;base64,JVBERg=='
  const blob = 'blob:http://localhost:5175/a1a1-a1a1'
  for (const url of [data, blob]) {
    assert.equal(isInlinePdfUrl(url), true)
    const bytes = await fetchWorkspacePdf({ url, workspaceFile: false, fetchImpl: async (actual, options) => {
      assert.equal(actual, url)
      assert.equal(options.credentials, 'omit')
      assert.equal(options.headers, undefined)
      assert.equal(options.redirect, 'error')
      return new Response(Uint8Array.from([37, 80, 68, 70]))
    } })
    assert.deepEqual(bytes, Uint8Array.from([37, 80, 68, 70]))
    await assert.rejects(fetchWorkspacePdf({ url, fetchImpl: () => assert.fail('inline cannot bypass the workspace gate') }),
      { code: 'WORKSPACE_FILE_DENIED' })
  }
  for (const url of ['data:text/html,<script>', 'blob:https://hostile.invalid/a', 'https://hostile.invalid/test.pdf']) {
    assert.equal(isInlinePdfUrl(url), false)
    await assert.rejects(fetchWorkspacePdf({ url, workspaceFile: false, fetchImpl: () => assert.fail('unexpected fetch') }),
      { code: 'WORKSPACE_FILE_DENIED' })
  }
})

test('inline PDF reads respect bounded bytes, cancellation and account change', async context => {
  useLocalHost(context)
  const url = 'blob:http://localhost:5175/pdf'
  await assert.rejects(fetchWorkspacePdf({ url, workspaceFile: false, fetchImpl: async () =>
    new Response('', { headers: { 'content-length': WORKSPACE_PDF_MAX_BYTES + 1 } }) }),
  { code: 'WORKSPACE_PDF_TOO_LARGE' })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(fetchWorkspacePdf({ url, workspaceFile: false, signal: controller.signal,
    fetchImpl: () => assert.fail('aborted request must not fetch') }), { name: 'AbortError' })
  await assert.rejects(fetchWorkspacePdf({ url, workspaceFile: false, fetchImpl: async () => {
    setAuthToken('another-owner')
    return new Response('stale inline')
  } }), { name: 'AbortError' })
})
