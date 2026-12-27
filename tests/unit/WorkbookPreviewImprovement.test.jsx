import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import WorkbookPreview from '../../src/pages/ChatSplit/preview/WorkbookPreview.jsx'
import { loadDirectFilePreview } from '../../src/lib/directFilePreview.js'

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/chat' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  // JSDOM has no layout; provide deterministic viewport dimensions so the
  // frozen-pane and scrolling logic can calculate the visible region.
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 480 })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 320 })
  return dom
}

test('the saved worksheet opens at the right tab and navigates around hidden cells using real addresses', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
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
    await act(async () => root.render(<WorkbookPreview {...preview} t={key => key} />))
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
  const sheets = ['First', 'Second'].map(name => ({ name, widths: [110, 90], rows: [['Name', 'Price'], ['Item', '10']] }))
  const width = () => element.querySelector('[data-cell="A1"]').style.width
  const select = index => act(async () => element.querySelectorAll('.sheet-tab-scroll button')[index].click())
  const resize = async () => {
    const handle = element.querySelector('[role="columnheader"] [role="separator"]')
    assert.ok(handle)
    await act(async () => handle.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  }
  try {
    await act(async () => root.render(<WorkbookPreview sheets={sheets} t={key => key} />))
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

test('frozen cells remain mounted during scrolling and each worksheet restores its own offsets', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  const sheets = ['First', 'Second'].map(name => ({ name, freeze: { rows: 1, columns: 1 },
    rows: Array.from({ length: 120 }, (_, r) => Array.from({ length: 10 }, (_, c) => 'R' + (r + 1) + 'C' + (c + 1))),
    widths: Array(10).fill(100), heights: Array(120).fill(30),
  }))
  const grid = () => element.querySelector('[role="grid"]')
  const select = index => act(async () => element.querySelectorAll('.sheet-tab-scroll button')[index].click())
  const scroll = (top, left) => act(async () => {
    grid().scrollTop = top
    grid().scrollLeft = left
    grid().dispatchEvent(new dom.window.Event('scroll', { bubbles: true }))
  })
  try {
    await act(async () => root.render(<WorkbookPreview sheets={sheets} t={key => key} />))
    await scroll(1000, 170)
    const pinned = grid().querySelector('[data-cell="A1"]')
    assert.ok(pinned)
    assert.equal(pinned.dataset.frozenRow, 'true')
    assert.equal(pinned.dataset.frozenCol, 'true')
    assert.equal(grid().style.getPropertyValue('--sheet-scroll-y'), '1000px')
    assert.equal(grid().style.getPropertyValue('--sheet-scroll-x'), '170px')
    assert.ok(!grid().querySelector('[data-cell="A5"]'), 'offscreen non-frozen row not mounted')
    await select(1)
    assert.equal(grid().scrollTop, 0)
    assert.equal(grid().scrollLeft, 0)
    await scroll(240, 90)
    await select(0)
    assert.equal(grid().scrollTop, 1000)
    assert.equal(grid().scrollLeft, 170)
    await select(1)
    assert.equal(grid().scrollTop, 240)
    assert.equal(grid().scrollLeft, 90)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

test('CSV uses the shared grid with multiline quoted contents and empty workbooks fail gracefully', async () => {
  const dom = setupDom()
  const element = dom.window.document.getElementById('root')
  const root = createRoot(element)
  try {
    const data = await loadDirectFilePreview({ file: { filename: 'example.csv' }, fetchImpl: async () => new Response('title,note\r\nOne,"alpha,beta\nline two"') })
    await act(async () => root.render(<WorkbookPreview sheets={[{ name: 'example.csv', rows: data.rows }]} t={key => key} />))
    assert.equal(element.querySelector('[role="grid"]').getAttribute('aria-label'), 'example.csv')
    assert.equal(element.querySelector('[data-cell="B2"]').textContent, 'alpha,beta\nline two')
    await act(async () => root.render(<WorkbookPreview sheets={[]} t={key => key} />))
    assert.equal(element.querySelector('[role="grid"]'), null)
    assert.equal(element.textContent, 'chatPreview.emptySheet')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
