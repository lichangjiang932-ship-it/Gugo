import assert from 'node:assert/strict'
import test from 'node:test'

import { createDocumentDom } from '../server/utils/documentDom.js'

test('createDocumentDom lazily creates a real DOM and supports quiet mode', () => {
  const dom = createDocumentDom('<html><body><p id="note">hello</p></body></html>')
  try {
    assert.equal(dom.window.document.getElementById('note').textContent, 'hello')
  } finally {
    dom.window.close()
  }
  const quiet = createDocumentDom('<html><body><p id="quiet">ok</p></body></html>', {}, true)
  try {
    assert.equal(quiet.window.document.getElementById('quiet').textContent, 'ok')
  } finally {
    quiet.window.close()
  }
})
