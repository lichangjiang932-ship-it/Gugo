import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { extractHtmlToMarkdown, parseBingHtml, parseDdgHtml } from '../server/adapters/toolProxyHtmlExtraction.js'

const url = 'https://example.test/page'
const result = { title: 'Example', url, snippet: 'First result' }
const cases = [
  {
    name: 'DuckDuckGo',
    run: () => parseDdgHtml(`<table>
      <tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}">Example</a></td></tr>
      <tr><td class="result-snippet">First   result</td></tr>
      <tr><td><a class="result-link" href="https://example.test/next">Next</a></td></tr>
    </table>`, 1),
    expected: [result],
  },
  {
    name: 'Bing',
    run: () => parseBingHtml(`<li class="b_algo"><h2><a href="${url}">Example</a></h2>
      <div class="b_caption"><p>First   result</p></div></li>`, 1),
    expected: [result],
  },
  {
    name: 'Markdown',
    run: () => extractHtmlToMarkdown({ html: '<title>Example</title><nav>Skip</nav><p>First <b>result</b></p>', url }),
    expected: { ok: true, url, title: 'Example', markdown: 'First **result**', truncated: false },
  },
]

function observeWindow(t, failure) {
  const getWindow = Object.getOwnPropertyDescriptor(JSDOM.prototype, 'window').get
  const closes = new Map()
  t.mock.getter(JSDOM.prototype, 'window', function () {
    const window = getWindow.call(this)
    if (!closes.has(window)) {
      closes.set(window, t.mock.method(window, 'close'))
      if (failure) t.mock.method(window.document, 'querySelectorAll', () => { throw failure })
    }
    return window
  })
  return () => assert.deepEqual([...closes.values()].map((close) => close.mock.callCount()), [1])
}

for (const { name, run, expected } of cases) {
  test(`${name} returns extracted values and closes its window once`, (t) => {
    const assertClosed = observeWindow(t)
    assert.deepEqual(run(), expected)
    assertClosed()
  })

  test(`${name} closes its window and propagates the original extraction error`, (t) => {
    const failure = new Error('query failed')
    const assertClosed = observeWindow(t, failure)
    assert.throws(run, (error) => error === failure)
    assertClosed()
  })
}
