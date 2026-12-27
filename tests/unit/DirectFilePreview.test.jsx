import assert from 'node:assert/strict'
import { resolveObjectURL } from 'node:buffer'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'

import DirectFilePreview, { DirectHtmlUrlPreview } from '../../src/pages/ChatSplit/preview/DirectFilePreview.jsx'
import PreviewBody from '../../src/pages/ChatSplit/preview/PreviewBody.jsx'
import { listPreviewRenderers } from '../../src/pages/ChatSplit/preview/previewRendererRegistry.js'
import { DirectFileToolbar } from '../../src/pages/ChatSplit/preview/PreviewChrome.jsx'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/chat',
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  return dom
}

test('direct-file preview registry preserves every built-in kind and fallback', () => {
  const entries = listPreviewRenderers()
  const byKind = new Map(entries.map(({ kind, descriptor }) => [kind, descriptor]))
  assert.deepEqual(
    [...byKind.keys()],
    ['image', 'pdf', 'audio', 'video', 'html', 'docx', 'pptx', 'xlsx', 'csv', 'markdown', 'json', 'xml', 'code', 'text', 'unsupported'],
  )
  for (const kind of ['image', 'pdf', 'audio', 'video', 'html', 'unsupported']) {
    assert.equal(byKind.get(kind)?.needsFetch, false, kind)
  }
  for (const kind of ['docx', 'pptx', 'xlsx', 'csv', 'markdown', 'json', 'xml', 'code', 'text']) {
    assert.equal(byKind.get(kind)?.needsFetch, true, kind)
  }
  for (const descriptor of byKind.values()) assert.equal(typeof descriptor.component, 'function')
})

test('the sidebar opens direct XLSX files and chat worksheets in the same read-only grid', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  const Workbook = listPreviewRenderers().find(entry => entry.kind === 'xlsx').descriptor.component
  const sheets = [
    { name: '目录', rows: [['序号', '项目'], ['1', '水星']] },
    { name: '明细', rows: [['名称', '数量'], ['水星', '42']], cells: { B2: { formula: '=6*7', number: 42, source: 'cached' } } },
  ]
  const t = key => key
  try {
    await act(async () => root.render(<Workbook preview={{ sheets }} t={t} />))
    assert.equal(element.querySelector('[role="grid"]')?.getAttribute('aria-readonly'), 'true')
    assert.equal(element.querySelector('[role="columnheader"]').textContent, 'A')
    assert.equal(element.querySelector('[data-cell="A1"]').textContent, '序号')
    const detail = [...element.querySelectorAll('button')].find(button => button.textContent === '明细')
    await act(async () => detail.click())
    await act(async () => element.querySelector('[data-cell="B2"]').click())
    assert.equal(element.querySelector('[data-cell="B2"]').textContent, '42')
    assert.equal(element.querySelector('[aria-label="chatPreview.sheetFormula"]').value, '=6*7')
    await act(async () => root.render(<PreviewBody preview={{ type: 'xlsx', rows: sheets[0].rows }} t={t} />))
    assert.equal(element.querySelector('[role="grid"] [data-cell="B2"]').textContent, '水星')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('native image, audio, and video previews expose loading and failure states', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async url => {
    requests.push(url)
    return new Response('test bytes', { headers: { 'content-type': 'image/avif' } })
  }
  const cases = [
    ['image', 'photo.avif', 'img'],
    ['audio', 'voice.opus', 'audio'],
    ['video', 'movie.ogv', 'video'],
  ]

  try {
    for (const [kind, filename, selector] of cases) {
      await act(async () => root.render(
        <DirectFilePreview
          file={{ filename, type: kind }}
          url={`/api/artifacts/${filename}?preview=1`}
          t={(key) => key}
        />,
      ))
      assert.match(rootElement.textContent, /chatPreview\.loadingFile/, `${kind} loading state`)
      const media = rootElement.querySelector(selector)
      assert.ok(media, kind)
      await act(async () => media.dispatchEvent(new dom.window.Event('error')))
      assert.match(rootElement.textContent, /chatPreview\.previewFailed/, `${kind} failure state`)
      assert.doesNotMatch(rootElement.textContent, /chatPreview\.loadingFile/, `${kind} loading cleared`)
      assert.ok(rootElement.querySelector('a[target="_blank"]'), `${kind} open-original fallback`)
      const retry = [...rootElement.querySelectorAll('button')]
        .find((button) => button.textContent.includes('chatPreview.retryPreview'))
      assert.ok(retry, `${kind} retry fallback`)
      const failedUrl = media.getAttribute('src')
      await act(async () => retry.click())
      const retriedMedia = rootElement.querySelector(selector)
      assert.notEqual(retriedMedia, media, `${kind} retry remount`)
      assert.notEqual(retriedMedia.getAttribute('src'), failedUrl, `${kind} retry URL`)
      const retryRequest = kind === 'image' ? requests.at(-1) : retriedMedia.getAttribute('src')
      assert.match(retryRequest, /previewRetry=1/, `${kind} retry cache buster`)
      if (kind === 'image') {
        assert.equal(requests.length, 2)
        assert.match(retriedMedia.getAttribute('src'), /^blob:/)
        assert.equal(resolveObjectURL(failedUrl), undefined)
      }
    }
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('fetched markdown preview retries in place and keeps the original-file fallback', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  let resolveRetry
  globalThis.fetch = (input) => {
    requests.push(String(input))
    if (requests.length === 1) return Promise.resolve({ ok: false, status: 503 })
    return new Promise((resolve) => { resolveRetry = resolve })
  }

  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ filename: 'recover.md', type: 'text/markdown' }}
        url="/api/attachments/recover/content?preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

    assert.match(rootElement.textContent, /chatPreview\.previewFailed/)
    const original = rootElement.querySelector('a[target="_blank"]')
    assert.ok(original)
    assert.match(original.getAttribute('href'), /\/api\/attachments\/recover\/content\?preview=1$/)
    const retry = [...rootElement.querySelectorAll('button')]
      .find((button) => button.textContent.includes('chatPreview.retryPreview'))
    assert.ok(retry)

    await act(async () => retry.click())
    assert.match(rootElement.textContent, /chatPreview\.loadingFile/)
    assert.equal(typeof resolveRetry, 'function')
    await act(async () => {
      resolveRetry({
        ok: true,
        status: 200,
        arrayBuffer: async () => new TextEncoder().encode('# Retry recovered').buffer,
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    assert.equal(requests.length, 2)
    assert.match(requests[1], /preview=1&previewRetry=1$/)
    assert.match(rootElement.textContent, /Retry recovered/)
    assert.doesNotMatch(rootElement.textContent, /chatPreview\.previewFailed/)
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('fetched data and blob previews retry even when their URL cannot take a cache buster', async () => {
  const originalFetch = globalThis.fetch
  const cases = [
    ['data', 'data:text/markdown,%23%20Inline'],
    ['blob', 'blob:http://localhost/preview-source'],
  ]

  try {
    for (const [label, url] of cases) {
      const dom = setupDom()
      const rootElement = dom.window.document.getElementById('root')
      const root = createRoot(rootElement)
      const requests = []
      globalThis.fetch = async (input) => {
        requests.push(String(input))
        if (requests.length === 1) return { ok: false, status: 503 }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new TextEncoder().encode(`# ${label} recovered`).buffer,
        }
      }

      try {
        await act(async () => root.render(
          <DirectFilePreview
            file={{ id: `${label}-file`, filename: `${label}.md`, type: 'text/markdown' }}
            url={url}
            t={(key) => key}
          />,
        ))
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
        assert.match(rootElement.textContent, /chatPreview\.previewFailed/, label)

        const retry = [...rootElement.querySelectorAll('button')]
          .find((button) => button.textContent.includes('chatPreview.retryPreview'))
        assert.ok(retry, label)
        await act(async () => retry.click())
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

        assert.deepEqual(requests, [url, url], label)
        assert.match(rootElement.textContent, new RegExp(`${label} recovered`), label)
        assert.doesNotMatch(rootElement.textContent, /chatPreview\.previewFailed/, label)
      } finally {
        await act(async () => root.unmount())
        dom.window.close()
      }
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('switching fetched artifacts resets retry state and ignores the previous request result', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  let resolveOldRetry
  globalThis.fetch = (input, init = {}) => {
    const request = { input: String(input), init }
    requests.push(request)
    if (requests.length === 1) return Promise.resolve({ ok: false, status: 503 })
    if (requests.length === 2) {
      return new Promise((resolve) => { resolveOldRetry = resolve })
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      arrayBuffer: async () => new TextEncoder().encode('# Fresh artifact B').buffer,
    })
  }

  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ id: 'artifact-a', filename: 'a.md', type: 'text/markdown' }}
        url="/api/attachments/a/content?preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const retry = [...rootElement.querySelectorAll('button')]
      .find((button) => button.textContent.includes('chatPreview.retryPreview'))
    assert.ok(retry)

    await act(async () => retry.click())
    assert.equal(typeof resolveOldRetry, 'function')
    assert.match(requests[1].input, /previewRetry=1$/)

    await act(async () => root.render(
      <DirectFilePreview
        file={{ id: 'artifact-b', filename: 'b.md', type: 'text/markdown' }}
        url="/api/attachments/b/content?preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

    assert.equal(requests.length, 3)
    assert.equal(requests[2].input, '/api/attachments/b/content?preview=1')
    assert.equal(requests[1].init.signal?.aborted, true)
    assert.match(rootElement.textContent, /Fresh artifact B/)

    await act(async () => {
      resolveOldRetry({
        ok: true,
        status: 200,
        arrayBuffer: async () => new TextEncoder().encode('# Stale artifact A').buffer,
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    assert.match(rootElement.textContent, /Fresh artifact B/)
    assert.doesNotMatch(rootElement.textContent, /Stale artifact A/)
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('managed HTML artifacts exchange auth for a scoped ticket iframe', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input, init = {}) => {
    requests.push({ input: String(input), init })
    if (init.method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ url: '/api/artifacts/previews/opaque-ticket/index.html' }),
      }
    }
    return { ok: true, status: 204 }
  }
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ filename: 'interactive.html', type: 'html' }}
        url="/api/artifacts/interactive.html?token=test&preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const frame = rootElement.querySelector('iframe')
    assert.ok(frame)
    assert.equal(frame.getAttribute('src'), '/api/artifacts/previews/opaque-ticket/index.html')
    assert.equal(frame.getAttribute('srcdoc'), null)
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts')
    assert.equal(requests.length, 2)
    assert.equal(requests[0].input, '/api/artifacts/interactive.html/preview-session')
    assert.equal(requests[0].init.method, 'POST')
    assert.doesNotMatch(requests[0].input, /token=|test/)
    assert.equal(requests[1].input, '/api/artifacts/previews/opaque-ticket/index.html')
    assert.equal(requests[1].init.method, 'HEAD')
  } finally {
    await act(async () => root.unmount())
    await new Promise((resolve) => setTimeout(resolve, 0))
    globalThis.fetch = originalFetch
    assert.equal(requests.length, 3)
    assert.equal(requests[2].input, '/api/artifacts/previews/opaque-ticket')
    assert.equal(requests[2].init.method, 'DELETE')
    dom.window.close()
  }
})

test('HTML iframe leaves loading after five seconds and retries in place', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  try {
    await act(async () => root.render(
      <DirectHtmlUrlPreview
        file={{ filename: 'slow.html', type: 'html' }}
        url="/slow.html"
        timeoutMs={5}
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
    assert.match(rootElement.textContent, /chatPreview\.previewFailed/)
    assert.doesNotMatch(rootElement.textContent, /chatPreview\.loadingFile/)
    const firstFrame = rootElement.querySelector('iframe')
    const retry = [...rootElement.querySelectorAll('button')]
      .find((button) => button.textContent.includes('chatPreview.retryPreview'))
    assert.ok(retry)
    await act(async () => retry.click())
    assert.match(rootElement.textContent, /chatPreview\.loadingFile/)
    const retriedFrame = rootElement.querySelector('iframe')
    assert.notEqual(retriedFrame, firstFrame)
    assert.equal(retriedFrame.getAttribute('src'), '/slow.html?previewRetry=1')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('ordinary workspace HTML keeps the direct sandboxed preview path', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error('workspace HTML must not use the managed artifact loader')
  }
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ filename: 'workspace-page.html', type: 'html' }}
        url="/api/workspace/files/workspace-page.html?preview=1"
        t={(key) => key}
      />,
    ))
    const frame = rootElement.querySelector('iframe')
    assert.ok(frame)
    assert.equal(frame.getAttribute('src'), '/api/workspace/files/workspace-page.html?preview=1')
    assert.equal(frame.getAttribute('srcdoc'), null)
    assert.equal(frame.getAttribute('sandbox'), '')
    assert.equal(fetchCalls, 0)
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('verified local HTML uses a scoped preview URL so relative sidecar assets keep their base path', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input, init = {}) => {
    requests.push({ input: String(input), init })
    return {
      ok: true,
      status: 200,
      json: async () => ({ url: '/api/local-files/previews/opaque-ticket/site.html' }),
    }
  }
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ filename: 'site.html', type: 'html' }}
        url="/api/local-files/verified/receipt-1?turnId=turn-1&preview=1&token=stale"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const frame = rootElement.querySelector('iframe')
    assert.ok(frame)
    assert.equal(frame.getAttribute('src'), '/api/local-files/previews/opaque-ticket/site.html')
    assert.equal(frame.getAttribute('srcdoc'), null)
    assert.equal(frame.getAttribute('sandbox'), '')
    assert.equal(requests.length, 2)
    assert.equal(requests[0].input, '/api/local-files/verified/receipt-1/preview-session?turnId=turn-1')
    assert.equal(requests[0].init.method, 'POST')
    assert.doesNotMatch(requests[0].input, /token=|stale/)
    assert.equal(requests[1].input, '/api/local-files/previews/opaque-ticket/site.html')
    assert.equal(requests[1].init.method, 'HEAD')
  } finally {
    await act(async () => root.unmount())
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(requests.length, 3)
    assert.equal(requests[2].input, '/api/local-files/previews/opaque-ticket')
    assert.equal(requests[2].init.method, 'DELETE')
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('retained local HTML uses the retained preview-session route without claiming verification', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input, init = {}) => {
    requests.push({ input: String(input), init })
    return {
      ok: true,
      status: 200,
      json: async () => ({ url: '/api/local-files/previews/retained-ticket/site.html' }),
    }
  }
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{
          filename: 'site.html',
          type: 'html',
          retainedLocalFile: true,
          verificationPending: true,
        }}
        url="/api/local-files/retained/retained-receipt-1?turnId=retained-turn&preview=1&token=stale"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const frame = rootElement.querySelector('iframe')
    assert.ok(frame)
    assert.equal(frame.getAttribute('src'), '/api/local-files/previews/retained-ticket/site.html')
    assert.equal(frame.getAttribute('sandbox'), '')
    assert.equal(requests[0].input, '/api/local-files/retained/retained-receipt-1/preview-session?turnId=retained-turn')
    assert.equal(requests[0].init.method, 'POST')
    assert.doesNotMatch(requests[0].input, /token=|stale/)
  } finally {
    await act(async () => root.unmount())
    await new Promise((resolve) => setTimeout(resolve, 0))
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('expired local HTML ticket is preflighted and automatically reissued once', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  let created = 0
  globalThis.fetch = async (input, init = {}) => {
    const request = { input: String(input), init }
    requests.push(request)
    if (init.method === 'POST') {
      created += 1
      const ticket = created === 1 ? 'expired-ticket' : 'fresh-ticket'
      return {
        ok: true,
        status: 201,
        json: async () => ({ url: `/api/local-files/previews/${ticket}/gallery.html` }),
      }
    }
    if (init.method === 'HEAD') {
      return { ok: !request.input.includes('expired-ticket'), status: request.input.includes('expired-ticket') ? 404 : 200 }
    }
    return { ok: true, status: 204 }
  }
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ filename: 'gallery.html', type: 'html' }}
        url="/api/local-files/verified/gallery?turnId=turn-gallery&preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

    const frame = rootElement.querySelector('iframe')
    assert.ok(frame)
    assert.equal(frame.getAttribute('src'), '/api/local-files/previews/fresh-ticket/gallery.html')
    assert.deepEqual(requests.map((request) => request.init.method), ['POST', 'HEAD', 'DELETE', 'POST', 'HEAD'])
    assert.equal(requests[2].input, '/api/local-files/previews/expired-ticket')
  } finally {
    await act(async () => root.unmount())
    await new Promise((resolve) => setTimeout(resolve, 0))
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('HTML ticket recovery stops after one reissue and exposes the HTTP failure', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  let created = 0
  globalThis.fetch = async (input, init = {}) => {
    requests.push({ input: String(input), init })
    if (init.method === 'POST') {
      created += 1
      return {
        ok: true,
        status: 201,
        json: async () => ({ url: `/api/artifacts/previews/broken-${created}/index.html` }),
      }
    }
    if (init.method === 'HEAD') return { ok: false, status: created === 1 ? 500 : 403 }
    return { ok: true, status: 204 }
  }
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ filename: 'broken.html', type: 'html' }}
        url="/api/artifacts/broken.html?preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

    assert.equal(rootElement.querySelector('iframe'), null)
    const status = rootElement.querySelector('[role="status"]')
    assert.equal(status?.getAttribute('data-error-code'), 'HTML_PREVIEW_SESSION_UNAVAILABLE')
    assert.match(status?.textContent || '', /403/)
    assert.equal(requests.filter((request) => request.init.method === 'POST').length, 2)
    assert.deepEqual(requests.map((request) => request.init.method), ['POST', 'HEAD', 'DELETE', 'POST', 'HEAD', 'DELETE'])
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('switching HTML artifacts aborts a pending probe and ignores its late result', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  let resolveOldProbe
  globalThis.fetch = (input, init = {}) => {
    const request = { input: String(input), init }
    requests.push(request)
    if (init.method === 'POST') {
      const artifact = request.input.includes('/artifact-a.') ? 'artifact-a' : 'artifact-b'
      return Promise.resolve({
        ok: true,
        status: 201,
        json: async () => ({ url: `/api/artifacts/previews/${artifact}/index.html` }),
      })
    }
    if (init.method === 'HEAD' && request.input.includes('/artifact-a/')) {
      return new Promise((resolve) => { resolveOldProbe = resolve })
    }
    return Promise.resolve({ ok: true, status: 204 })
  }
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ id: 'artifact-a', filename: 'artifact-a.html', type: 'html' }}
        url="/api/artifacts/artifact-a.html?preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const oldProbe = requests.find((request) => request.init.method === 'HEAD')
    assert.equal(typeof resolveOldProbe, 'function')

    await act(async () => root.render(
      <DirectFilePreview
        file={{ id: 'artifact-b', filename: 'artifact-b.html', type: 'html' }}
        url="/api/artifacts/artifact-b.html?preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    assert.equal(oldProbe.init.signal.aborted, true)
    assert.equal(rootElement.querySelector('iframe')?.getAttribute('src'), '/api/artifacts/previews/artifact-b/index.html')

    await act(async () => {
      resolveOldProbe({ ok: true, status: 200 })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    assert.equal(rootElement.querySelector('iframe')?.getAttribute('src'), '/api/artifacts/previews/artifact-b/index.html')
    assert.ok(requests.some((request) => request.input === '/api/artifacts/previews/artifact-a'
      && request.init.method === 'DELETE'))
  } finally {
    await act(async () => root.unmount())
    await new Promise((resolve) => setTimeout(resolve, 0))
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('verified local HTML offers an in-place retry after a persistent 405 and keeps the formal file URL', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input, init = {}) => {
    requests.push({ input: String(input), init })
    if (init.method === 'DELETE') return { ok: true, status: 204 }
    if (String(input) === '/api/health') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ capabilities: { localHtmlPreviewSession: 1 } }),
      }
    }
    if (requests.filter((request) => request.init.method === 'POST').length === 1) {
      return { ok: false, status: 405 }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ url: '/api/local-files/previews/recovered-ticket/gallery.html' }),
    }
  }
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ filename: 'gallery.html', type: 'html' }}
        url="/api/local-files/verified/formal-gallery?turnId=turn-gallery&preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    assert.match(rootElement.textContent, /chatPreview\.localHtmlServiceUnavailable/)
    const retry = [...rootElement.querySelectorAll('button')]
      .find((button) => button.textContent.includes('chatPreview.retryPreview'))
    assert.ok(retry)

    await act(async () => retry.click())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const frame = rootElement.querySelector('iframe')
    assert.ok(frame)
    assert.equal(frame.getAttribute('src'), '/api/local-files/previews/recovered-ticket/gallery.html')
    assert.equal(requests.filter((request) => request.init.method === 'POST').length, 2)
    assert.ok(requests
      .filter((request) => request.init.method === 'POST')
      .every((request) => request.input === '/api/local-files/verified/formal-gallery/preview-session?turnId=turn-gallery'))
  } finally {
    await act(async () => root.unmount())
    await new Promise((resolve) => setTimeout(resolve, 0))
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('verified local HTML displays structured preview-session failure details', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: false,
    status: 422,
    json: async () => ({
      error: {
        code: 'HTML_DELIVERY_RESOURCE_MISSING',
        message: '图片 images/missing.png 不存在',
        hint: '检查 HTML 中的相对路径',
      },
    }),
  })
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ filename: 'gallery.html', type: 'html' }}
        url="/api/local-files/verified/formal-gallery?turnId=turn-gallery&preview=1"
        t={(key) => key}
      />,
    ))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const status = rootElement.querySelector('[role="status"]')
    assert.ok(status)
    assert.equal(status.getAttribute('data-error-code'), 'HTML_DELIVERY_RESOURCE_MISSING')
    assert.match(status.textContent, /images\/missing\.png/)
    assert.match(status.textContent, /检查 HTML 中的相对路径/)
    assert.doesNotMatch(status.textContent, /chatPreview\.localHtmlServiceUnavailable/)
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('verified local HTML revokes a preview ticket that arrives after the sidebar closes', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  const originalFetch = globalThis.fetch
  const requests = []
  let resolveCreate
  let mounted = true
  globalThis.fetch = (input, init = {}) => {
    requests.push({ input: String(input), init })
    if (init.method === 'POST') {
      return new Promise((resolve) => { resolveCreate = resolve })
    }
    return Promise.resolve({ ok: true, status: 204 })
  }
  try {
    await act(async () => root.render(
      <DirectFilePreview
        file={{ filename: 'slow.html', type: 'html' }}
        url="/api/local-files/verified/receipt-slow?turnId=turn-slow&preview=1"
        t={(key) => key}
      />,
    ))
    assert.equal(typeof resolveCreate, 'function')
    await act(async () => root.unmount())
    mounted = false
    resolveCreate({
      ok: true,
      status: 200,
      json: async () => ({ url: '/api/local-files/previews/late-ticket/slow.html' }),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(requests.length, 2)
    assert.equal(requests[1].input, '/api/local-files/previews/late-ticket')
    assert.equal(requests[1].init.method, 'DELETE')
  } finally {
    if (mounted) await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('direct-file toolbar names the file and offers no download action of its own', async () => {
  const dom = setupDom()
  const rootElement = dom.window.document.getElementById('root')
  const root = createRoot(rootElement)
  try {
    await act(async () => root.render(
      <DirectFileToolbar
        filename="季度报告.docx"
        type="docx"
        summary="Word document"
        url="/api/artifacts/report.docx"
        t={(key) => key}
      />,
    ))
    assert.equal(rootElement.querySelector('a[download]'), null)
    // The file chip carries the name (its menu header carries it in full).
    assert.equal(rootElement.querySelector('[data-testid="preview-file-path"]').textContent, '季度报告.docx')
    assert.match(rootElement.querySelector('[data-testid="preview-open-menu-title"]').textContent, /季度报告.docx/)
    assert.equal(rootElement.querySelector('[data-file-family="word"]') !== null, true, 'a Word file shows the Word glyph')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('oversized images offer the original before loading, and oversized decoded dimensions release the image', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  const file = { filename: 'photo.png' }
  const t = key => key
  try {
    await act(async () => root.render(<DirectFilePreview file={{ ...file, size: 80 * 1024 * 1024 }} t={t} url="/photo.png" />))
    assert.equal(element.querySelectorAll('img').length, 0)
    assert.ok(element.querySelector('a[href="/photo.png"]'))
    assert.match(element.textContent, /imageTooLarge/)
    await act(async () => root.render(<DirectFilePreview file={file} t={t} url="/small.png" />))
    const image = element.querySelector('img')
    Object.defineProperties(image, { naturalWidth: { value: 8000 }, naturalHeight: { value: 8000 } })
    await act(async () => image.dispatchEvent(new dom.window.Event('load')))
    assert.equal(element.querySelectorAll('img').length, 0)
    assert.match(element.textContent, /imageTooLarge/)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('code preview preserves the exact program and highlights tokens without interpreting markup', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  const Code = listPreviewRenderers().find(entry => entry.kind === 'code').descriptor.component
  const text = 'def run():\n    return "<img src=x>"\n'
  try {
    await act(async () => root.render(<Code preview={{ text, kind: 'code' }} file={{ filename: 'run.py' }} />))
    assert.equal(element.querySelector('pre').textContent, text)
    assert.equal(element.querySelectorAll('img').length, 0)
    assert.equal(element.querySelector('.hljs-keyword')?.textContent, 'def')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('oversized HTML and chunked images fall back without mounting active content', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  const t = key => key
  const originalFetch = globalThis.fetch
  let requests = 0
  let cancelled = false
  globalThis.fetch = async () => {
    requests++
    let sent = 0
    const chunk = new Uint8Array(1024 * 1024)
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent++ < 18) controller.enqueue(chunk)
        else controller.close()
      },
      cancel() { cancelled = true },
    }))
  }
  try {
    await act(async () => root.render(<DirectFilePreview file={{ filename: 'large.html', size: 10 * 1024 * 1024 }}
      url="/api/artifacts/large.html" t={t} />))
    assert.equal(requests, 0)
    assert.equal(element.querySelectorAll('iframe').length, 0)
    assert.match(element.textContent, /htmlTooLarge/)
    await act(async () => root.render(<DirectFilePreview file={{ filename: 'large.png' }} url="/api/artifacts/large.png" t={t} />))
    assert.equal(requests, 1)
    assert.equal(cancelled, true)
    assert.equal(element.querySelectorAll('img').length, 0)
    assert.match(element.textContent, /imageTooLarge/)
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('the saved worksheet opens at the right tab and navigates around hidden cells using real addresses', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  const Workbook = listPreviewRenderers().find(entry => entry.kind === 'xlsx').descriptor.component
  const preview = {
    activeSheet: 1,
    sheets: [
      { name: 'Index', rows: [['Go']] },
      {
        name: 'Report', rows: [['Name', 'Amount'], ['One', '42']], showGridLines: false,
        rowIndices: [0, 2, 3], colIndices: [0, 2, 3], freeze: { rows: 1, columns: 1 },
        cells: { C3: { number: 42, formula: '=6*7', appearance: { vertical: 'top', borders: { borderBottom: '3px double #006B48' } } } },
      },
    ],
  }
  try {
    await act(async () => root.render(<Workbook preview={preview} t={key => key} />))
    const grid = element.querySelector('[role="grid"]')
    assert.equal(grid.getAttribute('aria-label'), 'Report')
    assert.equal(grid.dataset.gridlines, 'false')
    assert.equal(grid.querySelectorAll('[data-cell="B2"]').length, 0)
    assert.equal(grid.querySelectorAll('[role="columnheader"]')[1].textContent, 'C')
    assert.equal(grid.querySelectorAll('[role="rowheader"]')[1].textContent, '3')
    const cell = grid.querySelector('[data-cell="C3"]')
    assert.match(cell.style.borderBottom, /3px double/)
    assert.equal(cell.style.alignContent, 'start')
    for (const key of ['ArrowRight', 'ArrowDown']) {
      await act(async () => grid.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })))
    }
    assert.equal(element.querySelector('.sheet-address').textContent, 'C3')
    assert.equal(element.querySelector('.sheet-formula input').value, '=6*7')
    assert.equal(cell.getAttribute('aria-selected'), 'true')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('column width follows the current worksheet and fit resets only that sheet', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  const Workbook = listPreviewRenderers().find(entry => entry.kind === 'xlsx').descriptor.component
  const sheets = ['First', 'Second'].map(name => ({ name, widths: [110, 90], rows: [['Name', 'Price'], ['Item', '10']] }))
  const width = () => element.querySelector('[data-cell="A1"]').style.width
  const select = index => act(async () => element.querySelectorAll('.sheet-tab-scroll button')[index].click())
  const resize = async () => {
    const handle = element.querySelector('[role="columnheader"] [role="separator"]')
    assert.ok(handle)
    await act(async () => handle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  }
  try {
    await act(async () => root.render(<Workbook preview={{ sheets }} t={key => key} />))
    const initial = width()
    await resize()
    const resized = width()
    assert.ok(parseFloat(resized) > parseFloat(initial))
    await select(1)
    assert.equal(width(), initial)
    await resize()
    await select(0)
    assert.equal(width(), resized)
    await act(async () => element.querySelector('[aria-label="chatPreview.sheetFit"]').click())
    assert.equal(width(), initial)
    await select(1)
    assert.equal(width(), resized)
    assert.equal(sheets[0].widths[0], 110)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('workspace file size denial, native authorization probe, and blocked Markdown images survive unified rendering', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  const fetchOriginal = globalThis.fetch
  const requests = []
  const t = key => key
  globalThis.fetch = async (url, options) => {
    requests.push({ url, method: options?.method || 'GET' })
    return options?.method === 'HEAD' ? new Response('', { status: 403 }) : new Response('![external](https://example.invalid/private.png)')
  }
  try {
    await act(async () => root.render(<DirectFilePreview file={{ filename: 'huge.xlsx', workspaceFile: true, previewUnavailable: 'size', url: '/original' }} url='/api/local-files/workspace-file/huge' t={t} />))
    assert.match(element.textContent, /workspacePreviewTooLarge/)
    assert.ok(element.querySelector('a[href*="/original"]'))
    assert.equal(requests.length, 0)
    await act(async () => root.render(<DirectFilePreview file={{ filename: 'denied.mp3', workspaceFile: true }} url='/api/local-files/workspace-file/denied' t={t} />))
    assert.deepEqual(requests.map(r => r.method), ['HEAD'])
    assert.equal(element.querySelector('audio'), null)
    assert.match(element.textContent, /403/)
    await act(async () => root.render(<DirectFilePreview file={{ filename: 'safe.md', workspaceFile: true }} url='/api/local-files/workspace-file/safe' t={t} />))
    assert.ok(element.querySelector('[data-testid="workspace-markdown-image-blocked"]'))
    assert.equal(element.querySelector('img'), null)
    assert.deepEqual(requests.map(r => r.method), ['HEAD', 'GET'])
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = fetchOriginal
    dom.window.close()
  }
})
