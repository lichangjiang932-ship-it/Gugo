import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

export const LONG_PDF_PAGES = 60
const MAX_MOUNTED_PAGES = 8
const MAX_MOUNTED_SLOTS = 11
const MAX_RETAINED_PIXELS = 24 * 1024 * 1024

// Portrait pages ensure the actual vertical viewport has to scroll, including
// at narrow fit-width. Long input varies page heights and distant page markers.
export async function createProductionPdfFixtures({ directory, shortName, longName, pdfLib }) {
  const { PDFDocument, StandardFonts, rgb } = pdfLib
  async function create(name, count, varied) {
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    for (let number = 1; number <= count; number++) {
      const width = varied && number === 31 ? 2400 : varied && number === 32 ? 230 : 360
      const height = varied && number === 31 ? 360 : varied ? [540, 600, 480][(number - 1) % 3] : 540
      const page = pdf.addPage([width, height])
      const red = number % 2 === 1
      page.drawText('PRODUCTION_PDF_PAGE_' + number, { x: 20, y: height - 78, size: width > 1000 ? 48 : 17, font })
      page.drawRectangle({ x: width * (red ? .08 : .52), y: height * .45, width: width * .31, height: 60,
        color: red ? rgb(.78, .1, .16) : rgb(.08, .25, .82) })
    }
    await fs.writeFile(path.join(directory, name), await pdf.save())
  }
  await create(shortName, 2, false)
  await create(longName, LONG_PDF_PAGES, true)
}

function controls({ page, pane, loc, waitFor, runRoot }) {
  const scroll = () => pane().getByTestId('workspace-pdf-scroll')
  const pageInput = () => pane().getByTestId('workspace-pdf-page-number')
  const zoom = () => pane().getByTestId('workspace-pdf-zoom')
  const position = () => scroll().evaluate(el => ({
    top: el.scrollTop, left: el.scrollLeft, height: el.clientHeight, fullHeight: el.scrollHeight,
    width: el.clientWidth, fullWidth: el.scrollWidth,
  }))
  const active = number => waitFor(
    async () => Number(await pageInput().inputValue({ timeout: 1000 })) === number,
    'active PDF page number did not become ' + number)
  const jump = async number => {
    await pageInput().fill(String(number))
    await pageInput().press('Enter')
    await active(number)
  }
  async function wheel(delta) {
    const box = await scroll().boundingBox()
    assert.ok(box && box.width > 100 && box.height > 100, 'missing actual PDF scroll viewport')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, delta)
  }
  async function capture(name, expectedColor, number, { contained = true, minWidth = 100 } = {}) {
    // Playwright's visibility alone is insufficient: an offscreen canvas is
    // "visible". Read the scroll intersection before taking a whole-window
    // screenshot (locator.screenshot would itself scroll the page into view).
    const canvas = pane().locator('canvas[data-testid="workspace-pdf-page"][data-ready="true"][data-page="' + number + '"]')
    await canvas.waitFor({ state: 'visible', timeout: 35000 })
    const stats = await waitFor(async () => {
      const x = await canvas.evaluate(el => {
        const rect = el.getBoundingClientRect()
        const viewport = el.closest('[data-testid="workspace-pdf-scroll"]').getBoundingClientRect()
        const paneRect = el.closest('[data-testid="direct-file-pane"]').getBoundingClientRect()
        const visibleWidth = Math.max(0, Math.min(rect.right, viewport.right) - Math.max(rect.left, viewport.left))
        const visibleHeight = Math.max(0, Math.min(rect.bottom, viewport.bottom) - Math.max(rect.top, viewport.top))
        const data = el.getContext('2d').getImageData(0, 0, el.width, el.height).data
        let red = 0, blue = 0, light = 0, dark = 0
        let visibleMarkerRed = 0, visibleMarkerBlue = 0
        // Convert the actually visible rectangle to backing-store pixels and
        // require colored diagram pixels within that area, not merely in RAM.
        const x0 = Math.max(0, Math.floor((viewport.left - rect.left) * el.width / rect.width))
        const x1 = Math.min(el.width, Math.ceil((viewport.right - rect.left) * el.width / rect.width))
        const y0 = Math.max(0, Math.floor((viewport.top - rect.top) * el.height / rect.height))
        const y1 = Math.min(el.height, Math.ceil((viewport.bottom - rect.top) * el.height / rect.height))
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3]
          if (a < 200) continue
          const isRed = r > 150 && g < 80 && b < 100
          const isBlue = r < 80 && g < 120 && b > 150
          if (isRed) red++
          if (isBlue) blue++
          if (r > 245 && g > 245 && b > 245) light++
          if (r < 90 && g < 90 && b < 90) dark++
          if (isRed || isBlue) {
            const px = (i / 4) % el.width, py = Math.floor(i / 4 / el.width)
            if (px >= x0 && px < x1 && py >= y0 && py < y1) {
              if (isRed) visibleMarkerRed++
              if (isBlue) visibleMarkerBlue++
            }
          }
        }
        const total = el.width * el.height
        return { width: rect.width, height: rect.height, paneWidth: paneRect.width,
          backingWidth: el.width, backingHeight: el.height, visibleWidth, visibleHeight,
          viewportHeight: viewport.height, contained: rect.left >= viewport.left - 2 && rect.right <= viewport.right + 2,
          red: 100 * red / total, blue: 100 * blue / total, light: 100 * light / total, dark: 100 * dark / total,
          visibleMarkerRed, visibleMarkerBlue }
      })
      const visibleMarker = x[expectedColor === 'red' ? 'visibleMarkerRed' : 'visibleMarkerBlue']
      return x.width >= minWidth && x.height > 60 && (!contained || x.contained)
        && x.visibleWidth > 90 && x.visibleHeight > Math.min(x.viewportHeight, x.height) * .35
        && x.light > 50 && x[expectedColor] > 1 && x.dark > .02 && visibleMarker > 10 ? x : false
    }, 'actual displayed PDF page ' + number + ' with ' + expectedColor + ' diagram', 35000)
    await page.screenshot({ path: path.join(runRoot, name + '.png'), animations: 'disabled' })
    return stats
  }
  return { scroll, pageInput, zoom, position, active, jump, wheel, capture,
    next: () => loc('workspace-pdf-next'), prev: () => loc('workspace-pdf-previous') }
}

export const TAB_GEOMETRY_FILE = 'verified-receipt-with-very-long-pdf-filename-for-tab-layout.pdf'

async function verifyTabPlusGeometry(page) {
  const plus = page.getByTestId('workspace-tab-new')
  await plus.waitFor({ state: 'visible', timeout: 10000 })
  const geometry = await plus.evaluate(button => {
    const list = button.previousElementSibling
    const last = [...(list?.querySelectorAll('[role="tab"]') || [])].at(-1)
    const close = last?.parentElement.querySelector('[data-testid="workspace-tab-close"]')
    if (list?.getAttribute('role') !== 'tablist' || !last || !close) return null
    const plusRect = button.getBoundingClientRect()
    const listRect = list.getBoundingClientRect()
    const tabRect = last.parentElement.getBoundingClientRect()
    const closeRect = close.getBoundingClientRect()
    const plusGlyph = button.querySelector('svg')?.getBoundingClientRect()
    const closeGlyph = close.querySelector('svg')?.getBoundingClientRect()
    const expand = button.parentElement.querySelector('[data-testid="workspace-expand"]')?.getBoundingClientRect()
    return { tabCount: list.querySelectorAll('[role="tab"]').length,
      plusGap: plusRect.left - listRect.right, finalTabGap: plusRect.left - tabRect.right,
      closeGap: plusRect.left - closeRect.right,
      glyphGap: plusGlyph && closeGlyph ? plusGlyph.left - closeGlyph.right : null,
      tabWidth: tabRect.width, fullLabelLength: last.getAttribute('aria-label')?.length || 0,
      listWidth: list.clientWidth, scrollWidth: list.scrollWidth,
      freeWidth: expand ? expand.left - plusRect.right : null }
  })
  assert.ok(geometry && geometry.tabCount > 0 && geometry.listWidth + 2 >= geometry.scrollWidth, 'expected a fitting tab strip for the synthetic initial file')
  assert.ok(geometry.tabWidth <= 186 && geometry.fullLabelLength >= 55, 'long fixture must exercise the capped filename tab')
  assert.ok(geometry.plusGap >= -1 && geometry.plusGap <= 5
    && geometry.finalTabGap >= -1 && geometry.finalTabGap <= 6
    && geometry.closeGap >= -1 && geometry.closeGap <= 8
    && geometry.glyphGap !== null && geometry.glyphGap >= 0 && geometry.glyphGap <= 20,
  'the plus control is not immediately after the final close affordance: ' + JSON.stringify(geometry))
  return geometry
}
export async function checkContinuousPdf(driver) {
  const { page, waitFor, openReceipt, report, workers } = driver
  const c = controls(driver)
  const receipt = await openReceipt(0)
  assert.match(receipt.mime, /application\/pdf/)
  const tabPlus = await verifyTabPlusGeometry(page)
  assert.equal(await page.getByTestId('workspace-context-toolbar').count(), 0, 'PDF still has a duplicate context toolbar')
  assert.equal(await c.zoom().inputValue(), 'fit', 'continuous reader must open at fit width')
  await c.active(1)
  const normal = await c.capture('verified-pdf-one', 'red', 1)
  const initial = await c.position()
  assert.ok(initial.top < 20 && initial.fullHeight > initial.height + 50, 'the PDF is not a vertically scrollable document')
  // This is real wheel input on the viewport, not next-page button clicks or
  // automatic screenshot scrolling. Confirm page tracking and changed pixels.
  await c.wheel(initial.fullHeight)
  await c.active(2)
  const two = await c.capture('verified-pdf-two-scroll', 'blue', 2)
  const afterWheel = await c.position()
  assert.ok(afterWheel.top > initial.top + 50, 'wheel did not move the continuous viewport')
  assert.ok(normal.red > 1 && normal.blue < .5 && two.red < .5 && two.blue > 1, 'incorrect page pixels after wheel scroll')
  assert.ok(await c.next().isDisabled())
  await c.jump(1)
  await c.capture('verified-pdf-one-jump', 'red', 1)
  assert.ok((await c.position()).top < afterWheel.top, 'page jump did not navigate viewport')
  assert.ok(await c.prev().isDisabled())

  await page.setViewportSize({ width: 900, height: 760 })
  const narrow = await c.capture('verified-pdf-one-narrow', 'red', 1)
  const narrowTabPlus = await verifyTabPlusGeometry(page)
  assert.ok(narrow.paneWidth < normal.paneWidth && narrow.contained, 'narrow fit-width did not contain the page')
  await c.zoom().selectOption('200')
  // At manual zoom, clipping is intentional. Verify the raster grew and its
  // width can be scrolled; then restore fit width and check real painted page.
  const enlarged = await waitFor(() => c.scroll().locator('canvas[data-ready="true"][data-page="1"]').evaluate(el => {
    const w = el.getBoundingClientRect().width
    const viewport = el.closest('[data-testid="workspace-pdf-scroll"]')
    return w >= 700 && viewport.scrollWidth > viewport.clientWidth ? { width: w, scrollWidth: viewport.scrollWidth, clientWidth: viewport.clientWidth } : false
  }), 'manual PDF zoom did not repaint a larger scrollable page', 35000)
  await c.zoom().selectOption('fit')
  await c.jump(1)
  const restored = await c.capture('verified-pdf-fit-restored', 'red', 1)
  assert.ok(restored.width < enlarged.width && restored.contained)
  await c.next().click()
  await c.active(2)
  const narrowTwo = await c.capture('verified-pdf-two-narrow', 'blue', 2)
  const worker = report.assets.find(a => a.path === '/assets/' + workers[0])
  assert.ok(worker, 'browser did not request the production PDF worker')
  assert.match(worker.mime || '', /^(?:text|application)\/javascript(?:;|$)/i)
  return { receipt, tabPlus, narrowTabPlus, initial, normal, afterWheel, two, narrow, enlarged, restored, narrowTwo, worker }
}

export async function checkLongPdf(driver) {
  const { page, openReceipt, waitFor } = driver
  const c = controls(driver)
  // Sample on actual DOM mutations throughout the test, including page jumps.
  // Each viewer is counted independently (another hidden tab cannot hide a
  // long document's over-allocation). Measure slots as well as backing pixels.
  await page.evaluate(() => {
    globalThis.__productionPdfMonitor?.observer?.disconnect()
    const peaks = { canvases: 0, slots: 0, pixels: 0, samples: 0 }
    const sample = () => {
      document.querySelectorAll('[data-testid="workspace-pdf-viewer"]').forEach(view => {
        const canvases = [...view.querySelectorAll('canvas[data-testid="workspace-pdf-page"]')]
        const slots = view.querySelectorAll('[data-testid="workspace-pdf-page-slot"]').length
        peaks.canvases = Math.max(peaks.canvases, canvases.length)
        peaks.slots = Math.max(peaks.slots, slots)
        peaks.pixels = Math.max(peaks.pixels, canvases.reduce((sum, el) => sum + el.width * el.height, 0))
        peaks.samples++
      })
    }
    const observer = new MutationObserver(sample)
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['height', 'width', 'data-ready', 'data-page-number'] })
    globalThis.__productionPdfMonitor = { peaks, observer, sample }
    sample()
  })
  try {
    const receipt = await openReceipt(3)
    assert.match(receipt.mime, /application\/pdf/)
    assert.equal(await c.pageInput().getAttribute('max'), String(LONG_PDF_PAGES))
    await c.active(1)
    const first = await c.capture('verified-long-pdf-first', 'red', 1)
    const beginning = await c.position()
    await c.jump(30)
    const middle = await c.capture('verified-long-pdf-thirty', 'blue', 30)
    const middlePosition = await c.position()
    // A very wide landscape page at manual zoom must not strand the next
    // narrow page offscreen when the reader navigates with horizontal offset.
    await c.zoom().selectOption('200')
    await c.jump(31)
    const wideCanvas = c.scroll().locator('canvas[data-ready="true"][data-page="31"]')
    await wideCanvas.waitFor({ state: 'visible', timeout: 35000 })
    await c.scroll().evaluate(el => { el.scrollLeft = 0 })
    const mixedWide = await c.capture('verified-long-pdf-wide-zoom', 'red', 31, { contained: false, minWidth: 4600 })
    const widePosition = await c.position()
    assert.ok(widePosition.fullWidth > 4000, 'the landscape page could not scroll horizontally in manual zoom')
    await c.scroll().evaluate(el => { el.scrollLeft = el.scrollWidth })
    await waitFor(async () => (await c.position()).left > 500, 'wide page did not scroll horizontally')
    await c.jump(32)
    const mixedNarrow = await c.capture('verified-long-pdf-narrow-after-wide', 'blue', 32, { contained: false, minWidth: 440 })
    assert.ok(mixedNarrow.width < mixedWide.width / 5, 'expected the actual narrow portrait page after the wide page')
    const narrowPosition = await c.position()
    await c.jump(45)
    const farWidth = await waitFor(async () => {
      const pos = await c.position()
      return pos.fullWidth < widePosition.fullWidth / 2 ? pos : false
    }, 'distant page navigation was left in the historical wide scroll extent')
    await c.zoom().selectOption('fit')
    await c.jump(LONG_PDF_PAGES)
    const last = await c.capture('verified-long-pdf-last', 'blue', LONG_PDF_PAGES)
    const end = await c.position()
    assert.ok(middlePosition.top > beginning.top + beginning.height * 10 && end.top > middlePosition.top + beginning.height * 10,
      'far jump did not navigate the actual continuous scroll viewport')
    assert.ok(await c.next().isDisabled())
    await c.prev().click()
    await c.active(LONG_PDF_PAGES - 1)
    const prior = await c.capture('verified-long-pdf-prior', 'red', LONG_PDF_PAGES - 1)
    // A three-canvas concurrency limit must not leave blank pages when many
    // short pages are simultaneously visible. At 50% we expect at least three
    // visible slots to be painted, including pages near the current anchor.
    await c.zoom().selectOption('50')
    const lowZoomVisible = await waitFor(() => c.scroll().evaluate(el => {
      const viewport = el.getBoundingClientRect()
      const visible = [...el.querySelectorAll('[data-testid="workspace-pdf-page-slot"]')].filter(slot => {
        const r = slot.getBoundingClientRect()
        return Math.min(r.bottom, viewport.bottom) - Math.max(r.top, viewport.top) > Math.min(65, r.height * .4)
      })
      if (visible.length < 3) return false
      const rows = visible.map(slot => {
        const number = Number(slot.dataset.pageNumber)
        const canvas = slot.querySelector('canvas[data-ready="true"]')
        if (!canvas || Math.abs(canvas.getBoundingClientRect().width - 180) > 2) return null
        const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
        let marker = 0
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3]
          if (a > 200 && (number % 2 ? r > 150 && g < 80 && b < 100 : r < 80 && g < 120 && b > 150)) marker++
        }
        return marker > 30 ? { page: number, markerPixels: marker } : null
      })
      return rows.every(Boolean) ? rows : false
    }), 'low zoom left one or more visible page canvases unpainted', 35000)
    await page.screenshot({ path: path.join(driver.runRoot, 'verified-long-pdf-low-zoom.png'), animations: 'disabled' })
    const savedPage = Number(await c.pageInput().inputValue())
    const savedPosition = await c.position()
    const shortTab = page.getByRole('tab', { name: TAB_GEOMETRY_FILE, exact: true })
    const longTab = page.locator('[data-testid="workspace-tab"][aria-label="verified-long.pdf"]')
    await shortTab.click()
    await waitFor(() => shortTab.getAttribute('aria-selected').then(v => v === 'true'), 'original PDF tab did not activate')
    await c.active(2)
    assert.equal(await c.zoom().inputValue(), 'fit', 'original PDF lost its fit-width setting')
    const restoredShort = await c.capture('verified-pdf-tab-restored', 'blue', 2)
    await longTab.click()
    await waitFor(() => longTab.getAttribute('aria-selected').then(v => v === 'true'), 'long PDF tab did not reactivate')
    await c.active(savedPage)
    assert.equal(await c.zoom().inputValue(), '50', 'long PDF lost its manual zoom on tab activation')
    const restoredLong = await c.capture('verified-long-pdf-tab-restored', savedPage % 2 ? 'red' : 'blue', savedPage)
    const restoredPosition = await c.position()
    assert.ok(Math.abs(restoredPosition.top - savedPosition.top) < 200, 'long PDF tab lost its vertical reading position')
    const mounted = await waitFor(async () => {
      const x = await c.scroll().evaluate(el => ({
        canvases: el.querySelectorAll('canvas[data-testid="workspace-pdf-page"]').length,
        slots: el.querySelectorAll('[data-testid="workspace-pdf-page-slot"]').length,
      }))
      return x.canvases > 0 && x.slots > 0 ? x : false
    }, 'virtualized PDF slots missing')
    const observedPeak = await page.evaluate(() => {
      globalThis.__productionPdfMonitor.sample()
      return globalThis.__productionPdfMonitor.peaks
    })
    assert.ok(observedPeak.samples >= 3 && observedPeak.canvases > 0 && observedPeak.slots > 0, 'no actual allocation samples')
    assert.ok(mounted.canvases <= MAX_MOUNTED_PAGES && observedPeak.canvases <= MAX_MOUNTED_PAGES,
      'continuous PDF mounted more than eight retained page canvases')
    assert.ok(mounted.slots <= MAX_MOUNTED_SLOTS && observedPeak.slots <= MAX_MOUNTED_SLOTS,
      'long PDF mounted its full page list rather than a bounded window')
    assert.ok(observedPeak.pixels <= MAX_RETAINED_PIXELS, 'PDF canvas backing stores exceeded the pixel budget')
    return { receipt, pages: LONG_PDF_PAGES, first, middle, last, prior, beginning, middlePosition, end, mixedWide, widePosition, mixedNarrow, narrowPosition, farWidth, lowZoomVisible, savedPage, savedPosition, restoredShort, restoredLong, restoredPosition, mounted, observedPeak }
  } finally {
    await page.evaluate(() => {
      globalThis.__productionPdfMonitor?.observer?.disconnect()
      delete globalThis.__productionPdfMonitor
    })
  }
}