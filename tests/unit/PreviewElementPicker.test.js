import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import {
  cancelPreviewElementPick,
  describePickedElement,
  pickPreviewElement,
} from '../../src/lib/previewElementPicker.js'
import { ELEMENT_PICKER_CANCEL_SCRIPT, elementPickerScript } from '../../src/lib/previewPageScripts.js'

/** Stands in for the page: it answers with whatever the test staged. */
function fakePage(result, { onEvaluate = null } = {}) {
  const calls = []
  const evaluate = async (script) => {
    calls.push(script)
    onEvaluate?.(script)
    return result
  }
  return { calls, evaluate }
}

const PICKED = { selector: '.card > button.primary', tag: 'button', text: '  Save now ', width: 120, height: 32 }

test('the desktop script and the renderer agree on the hosted pick envelope', async () => {
  const dom = new JSDOM('<body><button id="save">Save now</button></body>', { runScripts: 'outside-only' })
  const page = dom.window
  const evaluate = async script => ({ ok: true, result: JSON.stringify(await page.eval(script)) })
  try {
    const outcome = pickPreviewElement({ evaluate, timeoutMs: 1000 })
    page.document.querySelector('#save').click()
    const result = await outcome
    assert.equal(result.ok, true)
    assert.equal(result.picked.selector, '#save')
    assert.equal(result.picked.text, 'Save now')
    assert.equal(page.document.querySelector('[data-gugo-picker]'), null)
  } finally {
    page.close()
  }
})

test('hosted drag reports a rectangle, then a pin can be selected without opening the page link', async () => {
  const dom = new JSDOM('<body><a id="link" href="#elsewhere">Details</a></body>', { runScripts: 'outside-only' })
  const page = dom.window
  const evaluate = async script => ({ ok: true, result: JSON.stringify(await page.eval(script)) })
  try {
    const outcome = pickPreviewElement({ evaluate, timeoutMs: 1000 })
    const link = page.document.querySelector('#link')
    const mouse = (type, x, y) => link.dispatchEvent(new page.MouseEvent(type, {
      clientX: x, clientY: y, bubbles: true, cancelable: true,
    }))
    mouse('mousedown', 140, 115)
    mouse('mousemove', 30, 40)
    mouse('mouseup', 30, 40)
    assert.equal(mouse('click', 30, 40), false)
    assert.deepEqual((await outcome).picked.region, { left: 30, top: 40, width: 110, height: 75 })
    const theme = { markers: [{ x: 30, y: 40, number: 2 }] }
    const next = pickPreviewElement({ evaluate, theme, timeoutMs: 1000 })
    page.document.querySelector('[data-gugo-picker="pin"]').click()
    assert.equal((await next).picked.marker, 2)
    assert.equal(page.document.querySelector('[data-gugo-picker]'), null)
  } finally {
    page.close()
  }
})

test('a picked element reads as one line a reader can paste', () => {
  assert.equal(
    describePickedElement(PICKED),
    '.card > button.primary（button · 120×32 “Save now”）',
  )
  // Without a box or text it still names the element.
  assert.equal(describePickedElement({ selector: '#app', tag: 'div' }), '#app（div）')
  assert.equal(describePickedElement(null), '')
  assert.equal(describePickedElement({ selector: '' }), '')
})

test('picking carries the app theme into the page and returns what it answered', async () => {
  const page = fakePage({ ok: true, result: JSON.stringify(PICKED) })
  const outcome = await pickPreviewElement({
    evaluate: page.evaluate,
    theme: { accentRgb: '22 163 74', tooltipBg: '#1E1E1E', tooltipFg: '#FFFFFF' },
  })
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.picked, PICKED)
  assert.equal(page.calls.length, 1, 'the picker script is what the page is asked to run')
  // The page gets the theme's values, not a palette of the app's own.
  assert.match(page.calls[0], /const ACCENT = "22 163 74"/)
  assert.match(page.calls[0], /background: "#1E1E1E", color: "#FFFFFF"/)
})

test('Escape in the page cancels, and the overlay is taken down', async () => {
  const page = fakePage({ ok: true, result: JSON.stringify({ cancelled: true }) })
  const outcome = await pickPreviewElement({ evaluate: page.evaluate })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, 'cancelled')
  assert.equal(page.calls.length, 2)
  assert.equal(page.calls[1], ELEMENT_PICKER_CANCEL_SCRIPT)
})

test('a reader who never clicks is released by the timeout, with the page left clean', async () => {
  // Never resolves: the reader is still pointing at something.
  const calls = []
  const evaluate = async (script) => {
    calls.push(script)
    if (script === ELEMENT_PICKER_CANCEL_SCRIPT) return { ok: true, result: 'true' }
    return new Promise(() => {})
  }
  const outcome = await pickPreviewElement({ evaluate, theme: {}, timeoutMs: 30 })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, 'timeout')
  assert.deepEqual(calls, [elementPickerScript({}), ELEMENT_PICKER_CANCEL_SCRIPT])
})

test('an answer the app cannot read is reported rather than guessed at', async () => {
  for (const [result, reason] of [
    [{ ok: false, reason: 'no-view' }, 'no-view'],
    [{ ok: true, result: '' }, 'empty'],
    [{ ok: true, result: 'not json' }, 'unreadable'],
    [{ ok: true, result: JSON.stringify({ tag: 'div' }) }, 'empty'],
  ]) {
    const page = fakePage(result)
    const outcome = await pickPreviewElement({ evaluate: page.evaluate })
    assert.equal(outcome.ok, false, JSON.stringify(result))
    assert.equal(outcome.reason, reason)
  }
})

test('the picker can be taken down from the app, and says so when nothing was up', async () => {
  const page = fakePage({ ok: true, result: 'true' })
  await cancelPreviewElementPick({ evaluate: page.evaluate })
  assert.deepEqual(page.calls, [ELEMENT_PICKER_CANCEL_SCRIPT])

  // A page that never had a picker running is not an error.
  const empty = fakePage({ ok: true, result: 'false' })
  assert.deepEqual(await cancelPreviewElementPick({ evaluate: empty.evaluate }), { ok: true, result: 'false' })
})
