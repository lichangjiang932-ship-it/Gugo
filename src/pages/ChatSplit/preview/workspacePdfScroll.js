import { workspacePdfPageScale } from '../../../lib/workspacePdf.js'

export const PDF_CANVAS_LIMIT = 8
export const PDF_RENDER_CONCURRENCY = 3
export const PDF_TEXT_CONCURRENCY = 2
export const PDF_TEXT_ITEM_LIMIT = 6000
export const PDF_TEXT_CHAR_LIMIT = 200_000
const SLOT_LIMIT = 32
const GAP = 12
const GUTTER = 8
const TRACK_LIMIT = 8_000_000
const ESTIMATED_PAGE = { width: 612, height: 792 }

// Keep the layout sparse: even a large PDF needs just one estimate and a
// prefix sum of the sizes actually encountered. No eager getPage() scan.
export function createPdfScrollLayout(count, measured, width, zoom, rotation = 0) {
  const oriented = size => rotation % 180 === 0 ? size : { width: size.height, height: size.width }
  const base = workspacePdfPageScale(oriented(measured.get(1) || ESTIMATED_PAGE), width, zoom)
  const scaled = new Map()
  const corrections = []
  let delta = 0
  let maxWidth = Math.max(width, base.width + GUTTER * 2)
  for (const [page, dimensions] of [...measured].sort((a, b) => a[0] - b[0])) {
    if (page < 1 || page > count) continue
    const size = workspacePdfPageScale(oriented(dimensions), width, zoom)
    scaled.set(page, size)
    delta += size.height - base.height
    corrections.push({ page, delta })
    maxWidth = Math.max(maxWidth, size.width + GUTTER * 2)
  }
  function correctionBefore(page) {
    let lo = 0, hi = corrections.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (corrections[mid].page < page) lo = mid + 1
      else hi = mid
    }
    return lo ? corrections[lo - 1].delta : 0
  }
  const clampPage = page => Math.max(1, Math.min(count, Math.trunc(Number(page) || 1)))
  const start = page => (page - 1) * (base.height + GAP) + correctionBefore(page)
  const size = page => scaled.get(page) || base
  const height = count ? start(count + 1) - GAP + GUTTER * 2 : 0
  function pageAt(y) {
    let lo = 1, hi = count
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (start(mid) <= y) lo = mid
      else hi = mid - 1
    }
    return lo
  }
  function anchorAt(y) {
    const page = pageAt(y)
    return { page, fraction: Math.max(0, Math.min(1, (y - start(page)) / (size(page).height + GAP))) }
  }
  function offsetFor(anchor) {
    const page = clampPage(anchor.page)
    return start(page) + Math.max(0, Math.min(1, anchor.fraction || 0)) * (size(page).height + GAP)
  }
  function activeAt(top, viewportHeight) {
    if (top <= 1) return 1
    if (top + viewportHeight >= height - 1) return count
    const page = pageAt(top)
    return pageAt(top + Math.min(viewportHeight / 4, size(page).height / 2))
  }
  function visible(page, top, viewportHeight) {
    return page >= 1 && page <= count && start(page) + GUTTER < top + viewportHeight
      && start(page) + GUTTER + size(page).height > top
  }
  return { count, height, maxWidth, clampPage, start, size, pageAt, anchorAt, offsetFor, activeAt, visible }
}

// Blink (among other engines) caps scrollable element dimensions. For an
// exceptionally long document rebase the track in overlapping segments, so
// every page stays reachable without shrinking its actual PDF raster.
export function pdfScrollTrack(layout, anchor) {
  const height = Math.min(TRACK_LIMIT, layout.height)
  const position = layout.offsetFor(anchor)
  const offset = Math.max(0, Math.min(layout.height - height,
    Math.floor(position / 3_000_000) * 3_000_000 - 2_000_000))
  return { height, offset }
}

export function pdfViewportPages(layout, anchor, activePage, viewportHeight) {
  const active = layout.clampPage(activePage)
  const top = layout.offsetFor(anchor)
  const first = layout.pageAt(top)
  const last = layout.pageAt(top + Math.max(0, viewportHeight - 1))
  // Cover all ordinary visible pages first (small/landscape pages can fit
  // several at a time); prefetch only within the remaining raster budget.
  let rasterStart = first
  let rasterEnd = last
  if (last - first + 1 > PDF_CANVAS_LIMIT) {
    rasterStart = Math.min(Math.max(first, active - 1), last - PDF_CANVAS_LIMIT + 1)
    rasterEnd = rasterStart + PDF_CANVAS_LIMIT - 1
  } else {
    if (rasterStart > 1 && rasterEnd - rasterStart + 1 < PDF_CANVAS_LIMIT) rasterStart--
    if (rasterEnd < layout.count && rasterEnd - rasterStart + 1 < PDF_CANVAS_LIMIT) rasterEnd++
  }
  const start = Math.max(1, Math.min(first - 1, rasterStart))
  const end = Math.min(layout.count, Math.max(last + 1, rasterEnd), start + SLOT_LIMIT - 1)
  const slots = []
  for (let page = start; page <= end; page++) slots.push(page)
  // Retain the active/raster pages even for unusually short pages with many
  // visible placeholders (e.g. a very tall or narrow pane).
  for (let page = rasterStart; page <= rasterEnd; page++) if (!slots.includes(page)) slots.push(page)
  return { slots: slots.sort((a, b) => a - b), rasterStart, rasterEnd }
}

// Center each page in the actual pane, not across the widest page ever
// encountered. A remote landscape/oversize page must not make portrait pages
// disappear off the right edge after a jump; only nearby slots affect width.
export function pdfHorizontalLayout(layout, slots, activePage, frameWidth) {
  const trackWidth = Math.max(frameWidth, ...slots.map(page => layout.size(page).width + GUTTER * 2))
  const maxLeft = Math.max(0, layout.size(activePage).width + GUTTER * 2 - frameWidth)
  const leftFor = page => Math.max(GUTTER, (frameWidth - layout.size(page).width) / 2)
  return { trackWidth, maxLeft, leftFor }
}
// Cap retained backing store in addition to each individual page's 8MP
// bound. Quantized tiers avoid restarting every raster as one neighbor enters
// or leaves the viewport. At most 24Mi pixels across up to 8 retained pages.
export function pdfRasterBudget(count) {
  return (count <= 3 ? 8 : count <= 6 ? 4 : 3) * 1024 * 1024
}

export function pdfRasterBounds(dimensions, width, zoom, pixelRatio, budget) {
  const bounds = workspacePdfPageScale(dimensions, width, zoom, pixelRatio)
  const outputScale = Math.min(bounds.outputScale, Math.sqrt(budget / (bounds.width * bounds.height)))
  return {
    ...bounds, outputScale,
    canvasWidth: Math.max(1, Math.floor(bounds.width * outputScale)),
    canvasHeight: Math.max(1, Math.floor(bounds.height * outputScale)),
  }
}
// PDF.js getPage() has no AbortSignal. Cancel queued work immediately and
// keep in-flight acquisition inside the same bounded pool until it settles.
// This prevents rapid scroll/jump/resize from flooding the worker.
export function createPdfPagePool(limit = PDF_RENDER_CONCURRENCY) {
  let active = 0
  const waiting = new Set()
  function drain() {
    while (active < limit && waiting.size) {
      const run = waiting.values().next().value
      waiting.delete(run)
      active++
      void Promise.resolve().then(run).catch(() => {}).finally(() => { active--; drain() })
    }
  }
  return {
    schedule(run) {
      waiting.add(run)
      drain()
      return () => { waiting.delete(run) }
    },
  }
}

// Bound text DOM independently of the raster budget. The PDF.js viewer normally
// allows 100k text divs per page; that is excessive in a virtual sidebar with
// several pages. Erroring the stream also cancels its producer in the worker.
export function boundPdfTextContent(source) {
  let items = 0
  let characters = 0
  return source.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      items += chunk.items.length
      for (const item of chunk.items) characters += typeof item.str === 'string' ? item.str.length : 0
      if (items > PDF_TEXT_ITEM_LIMIT || characters > PDF_TEXT_CHAR_LIMIT) {
        throw new Error('PDF page text layer exceeds the preview budget')
      }
      controller.enqueue(chunk)
    },
  }))
}
