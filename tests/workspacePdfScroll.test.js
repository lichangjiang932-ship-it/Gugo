import assert from 'node:assert/strict'
import test from 'node:test'
import { boundPdfTextContent, createPdfPagePool, createPdfScrollLayout, pdfHorizontalLayout, pdfRasterBounds, pdfRasterBudget,
  pdfScrollTrack, pdfViewportPages, PDF_CANVAS_LIMIT, PDF_RENDER_CONCURRENCY, PDF_TEXT_ITEM_LIMIT, PDF_TEXT_CHAR_LIMIT } from '../src/pages/ChatSplit/preview/workspacePdfScroll.js'

const letter = { width: 612, height: 792 }
const landscape = { width: 792, height: 612 }

test('continuous PDF geometry keeps page-relative scroll when mixed media boxes become known or zoom changes', () => {
  const estimated = createPdfScrollLayout(100, new Map(), 426, 'fit')
  const saved = estimated.anchorAt(estimated.start(37) + estimated.size(37).height * 0.6)
  const measured = new Map([[1, letter], [4, landscape], [37, { width: 540, height: 900 }], [51, landscape]])
  for (const [width, zoom] of [[426, 'fit'], [900, 'fit'], [426, '150']]) {
    const layout = createPdfScrollLayout(100, measured, width, zoom)
    const restored = layout.anchorAt(layout.offsetFor(saved))
    assert.equal(restored.page, 37)
    assert.ok(Math.abs(restored.fraction - saved.fraction) < 1e-8)
    assert.equal(layout.pageAt(layout.start(4)), 4)
    assert.equal(layout.pageAt(layout.start(5) - 0.01), 4)
    assert.ok(layout.size(4).height < layout.size(1).height)
    assert.equal(layout.activeAt(0, 600), 1)
    assert.equal(layout.activeAt(layout.start(37), 600), 37)
    assert.equal(layout.activeAt(layout.height - 600, 600), 100)
    const first = layout.start(4) + layout.size(4).height + 12
    assert.ok(Math.abs(layout.start(5) - first) < 1e-6)
  }
})

test('long PDF tracks are virtualized and can reach far-away and last pages', () => {
  const layout = createPdfScrollLayout(900_000, new Map([[1, letter]]), 900, '200')
  assert.ok(layout.height > 1_000_000_000)
  for (const page of [1, 100_000, 421_337, 899_999, 900_000]) {
    const anchor = { page, fraction: 0 }
    const track = pdfScrollTrack(layout, anchor)
    assert.ok(track.height <= 8_000_000)
    const physicalTop = layout.offsetFor(anchor) - track.offset
    assert.ok(physicalTop >= 0 && physicalTop <= track.height)
    assert.equal(layout.pageAt(track.offset + physicalTop), page)
    const window = pdfViewportPages(layout, anchor, page, 840)
    assert.ok(window.slots.length <= 32 + PDF_CANVAS_LIMIT)
    assert.ok(window.rasterEnd - window.rasterStart + 1 <= PDF_CANVAS_LIMIT)
    assert.ok(window.slots.includes(page))
  }
})

test('short visible pages render together within fixed retained slot and pixel limits', () => {
  const smallLandscape = { width: 612, height: 260 }
  const layout = createPdfScrollLayout(100, new Map([[1, smallLandscape]]), 420, 50)
  const viewport = pdfViewportPages(layout, { page: 20, fraction: 0 }, 20, 900)
  const lastVisible = layout.pageAt(layout.start(20) + 899)
  assert.ok(lastVisible - 20 + 1 >= 5)
  assert.ok(viewport.rasterStart <= 20 && viewport.rasterEnd >= lastVisible)
  assert.ok(viewport.rasterEnd - viewport.rasterStart + 1 <= PDF_CANVAS_LIMIT)
  for (let count = 1; count <= PDF_CANVAS_LIMIT; count++) {
    const budget = pdfRasterBudget(count)
    for (const page of [letter, { width: 300_000, height: 300_000 }, { width: 0.1, height: 3_000_000 }]) {
      const bounds = pdfRasterBounds(page, 1200, 200, 99, budget)
      assert.ok(bounds.canvasWidth <= 8192 && bounds.canvasHeight <= 8192)
      assert.ok(bounds.canvasWidth * bounds.canvasHeight <= 8 * 1024 * 1024)
      assert.ok(bounds.canvasWidth * bounds.canvasHeight <= budget)
      assert.ok(bounds.canvasWidth * bounds.canvasHeight * count <= 24 * 1024 * 1024)
    }
  }
})

test('rapid page changes cannot flood acquisition: queued jobs cancel and only three run concurrently', async () => {
  const pool = createPdfPagePool()
  let active = 0, peak = 0
  const started = []
  const releases = new Map()
  const schedule = id => pool.schedule(async () => {
    started.push(id)
    active++
    peak = Math.max(active, peak)
    await new Promise(resolve => releases.set(id, resolve))
    active--
  })
  const nextTick = () => new Promise(resolve => setImmediate(resolve))
  for (let i = 1; i <= PDF_RENDER_CONCURRENCY; i++) schedule(i)
  const cancelDiscarded = schedule(4)
  const cancelAlso = schedule(5)
  schedule(6)
  schedule(7)
  cancelDiscarded()
  cancelAlso()
  await nextTick()
  assert.deepEqual(started, [1, 2, 3])
  releases.get(2)()
  await nextTick()
  assert.deepEqual(started, [1, 2, 3, 6])
  releases.get(1)()
  await nextTick()
  assert.deepEqual(started, [1, 2, 3, 6, 7])
  for (const id of [3, 6, 7]) releases.get(id)()
  await nextTick()
  assert.equal(active, 0)
  assert.equal(peak, PDF_RENDER_CONCURRENCY)
})

test('mixed-width PDFs do not center later portrait pages offscreen at explicit zoom', () => {
  const layout = createPdfScrollLayout(100, new Map([[1, { width: 160, height: 400 }], [5, { width: 6000, height: 1000 }]]), 426, 200)
  const wide = pdfHorizontalLayout(layout, [4, 5, 6], 5, 426)
  assert.equal(wide.trackWidth, 12016)
  assert.equal(wide.leftFor(5), 8)
  assert.equal(wide.leftFor(6), 53)
  assert.ok(wide.maxLeft > 10000)
  const narrow = pdfHorizontalLayout(layout, [19, 20, 21], 20, 426)
  assert.equal(narrow.trackWidth, 426)
  assert.equal(narrow.leftFor(20), 53)
  assert.equal(narrow.maxLeft, 0)
})
test('rotation swaps intrinsic and estimated page geometry without losing the saved anchor', () => {
  const measured = new Map([[1, letter], [7, landscape], [19, { width: 380, height: 650 }]])
  const before = createPdfScrollLayout(80, measured, 900, 100)
  const anchor = before.anchorAt(before.start(19) + before.size(19).height * 0.25)
  for (const angle of [90, 180, 270, 0]) {
    const rotated = createPdfScrollLayout(80, measured, 900, 100, angle)
    const after = rotated.anchorAt(rotated.offsetFor(anchor))
    assert.equal(after.page, 19)
    assert.ok(Math.abs(after.fraction - anchor.fraction) < 1e-8)
    const dimensions = angle % 180 ? {width: 650, height: 380} : {width: 380, height: 650}
    assert.equal(rotated.size(19).width, dimensions.width)
    assert.equal(rotated.size(19).height, dimensions.height)
    const bounds = pdfRasterBounds(dimensions, 900, 100, 2, pdfRasterBudget(8))
    assert.equal(bounds.width, rotated.size(19).width)
    assert.equal(bounds.height, rotated.size(19).height)
  }
  const initial = createPdfScrollLayout(80, new Map(), 900, 100, 90)
  assert.equal(initial.size(1).width, 792)
  assert.equal(initial.size(1).height, 612)
})

test('PDF text layer streaming is bounded by items and characters and cancels oversized producers', async () => {
  const chunks = [{ items: [{ str: 'one' }], styles: {} }, { items: [{ str: 'two' }], styles: {} }]
  const original = new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close() } })
  const reader = boundPdfTextContent(original).getReader()
  assert.deepEqual((await reader.read()).value, chunks[0])
  assert.deepEqual((await reader.read()).value, chunks[1])
  assert.equal((await reader.read()).done, true)
  for (const items of [Array.from({ length: PDF_TEXT_ITEM_LIMIT + 1 }, () => ({ str: 'x' })),
    [{ str: 'a'.repeat(PDF_TEXT_CHAR_LIMIT + 1) }]]) {
    let cancelled = false
    const huge = new ReadableStream({ pull(controller) { controller.enqueue({ items, styles: {} }) },
      cancel() { cancelled = true } })
    const tooMuch = boundPdfTextContent(huge).getReader()
    await assert.rejects(tooMuch.read(), /exceeds the preview budget/u)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(cancelled, true)
  }
})
