import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, ChevronLeft, ChevronRight, RotateCw } from 'lucide-react'
import { Spinner as LoaderCircle } from '../../../components/ui/LoadingState.jsx'
import { fetchWorkspacePdf, WORKSPACE_PDF_MAX_BYTES } from '../../../lib/workspacePdf.js'
import { PreviewFallbackActions, PreviewStatus } from './PreviewPrimitives.jsx'
import { useElementSize } from './previewZoomState.js'
import { boundPdfTextContent, createPdfPagePool, createPdfScrollLayout, PDF_TEXT_CONCURRENCY,
  pdfHorizontalLayout, pdfRasterBounds, pdfRasterBudget, pdfScrollTrack, pdfViewportPages } from './workspacePdfScroll.js'

const RENDER_TIMEOUT_MS = 30000
const TEXT_TIMEOUT_MS = 10000
const ZOOM_OPTIONS = ['fit', 50, 75, 100, 125, 150, 200]

async function loadDocument(bytes) {
  const { openWorkspacePdfDocument } = await import('../../../lib/workspacePdfEngine.js')
  return openWorkspacePdfDocument(bytes)
}

function failureText(error, t) {
  if (error?.code === 'WORKSPACE_PDF_TOO_LARGE') return t('chatPreview.workspacePdfTooLarge')
  if (error?.name === 'PasswordException') return t('chatPreview.workspacePdfPassword')
  return t('chatPreview.workspacePdfFailed')
}

function PdfFailure({ cause, onRetry, t, url }) {
  return <PreviewStatus icon={<AlertCircle className="h-6 w-6" />} text={t('chatPreview.previewFailed')}
    detail={failureText(cause, t)} action={<PreviewFallbackActions onRetry={onRetry} t={t} url={url} />} />
}

function PdfLoading({ t }) {
  return <PreviewStatus icon={<LoaderCircle className="h-6 w-6 animate-spin" />} text={t('chatPreview.loadingFile')} />
}

function usePdfDocument({ url, fileSize, attempt, loader, workspaceFile }) {
  const [state, setState] = useState(null)
  const generationRef = useRef(0)
  const key = url + ':' + attempt
  useEffect(() => {
    const controller = new AbortController()
    const generation = ++generationRef.current
    let handle
    let disposed = false
    const isCurrent = () => !disposed && !controller.signal.aborted
    const stop = () => { controller.abort(); handle?.destroy(); handle = null }
    // Activity reconnects effects when the same tab returns. The former
    // worker has been destroyed; never let new renders use that old proxy.
    queueMicrotask(() => { if (isCurrent()) setState(null) })
    const timer = setTimeout(() => {
      stop()
      if (!disposed) setState({ key, error: new Error('PDF loading timed out') })
    }, RENDER_TIMEOUT_MS)
    const load = async () => {
      if (fileSize > WORKSPACE_PDF_MAX_BYTES) throw Object.assign(new Error('PDF too large'), { code: 'WORKSPACE_PDF_TOO_LARGE' })
      const bytes = await fetchWorkspacePdf({ url, signal: controller.signal, workspaceFile })
      const opened = await loader(bytes)
      if (!isCurrent()) { opened.destroy(); return }
      handle = opened
      const document = await opened.promise
      if (isCurrent()) setState({ key, generation, document, isCurrent, invalidate: error => {
        if (!isCurrent()) return
        stop()
        setState({ key, error })
      } })
    }
    load().catch(error => {
      if (isCurrent()) setState({ key, error })
      stop()
    }).finally(() => clearTimeout(timer))
    return () => { disposed = true; clearTimeout(timer); stop() }
  }, [attempt, fileSize, key, loader, url, workspaceFile])
  return state?.key === key && (!state.document || state.isCurrent()) ? state : null
}

export default function WorkspacePdfPreview({ file, url, t, loader = loadDocument }) {
  // Scope saved position, measurements and zoom to the actual file source.
  return <PdfFilePreview key={url} file={file} url={url} t={t} loader={loader} />
}

function PdfFilePreview({ file, url, t, loader }) {
  const [attempt, setAttempt] = useState(0)
  const [zoom, setZoom] = useState('fit')
  const [rotation, setRotation] = useState(0)
  const [measured, setMeasured] = useState(() => new Map())
  // Parent-owned position survives worker disposal/reload and Activity. Keep
  // the latest native scroll sample synchronously between animation frames.
  const [position, setPosition] = useState({ anchor: { page: 1, fraction: 0 }, active: 1 })
  const positionRef = useRef(position)
  const readPosition = useCallback(() => positionRef.current, [])
  const recordPosition = useCallback(next => { positionRef.current = next }, [])
  const updatePosition = useCallback(next => {
    positionRef.current = next
    setPosition(old => old.active === next.active && old.anchor.page === next.anchor.page
      && Math.abs(old.anchor.fraction - next.anchor.fraction) < 0.00001 ? old : next)
  }, [])
  const state = usePdfDocument({ url, fileSize: Number(file?.size) || 0, attempt, loader, workspaceFile: file?.workspaceFile === true })
  const retry = () => { setMeasured(new Map()); setAttempt(value => value + 1) }
  const onDimensions = useCallback((page, dimensions) => {
    setMeasured(known => {
      const old = known.get(page)
      if (old?.width === dimensions.width && old?.height === dimensions.height) return known
      return new Map(known).set(page, dimensions)
    })
  }, [])
  if (state?.error) return <PdfFailure cause={state.error} onRetry={retry} t={t} url={url} />
  return <div className="flex h-full min-h-0 min-w-0 flex-col bg-paper-2" data-testid="workspace-pdf-viewer">
    {state?.document ? <ContinuousPdfDocument key={state.generation} pdf={state.document} isCurrent={state.isCurrent}
      onFatal={state.invalidate} onRetry={retry} position={position} readPosition={readPosition}
      recordPosition={recordPosition} updatePosition={updatePosition} measured={measured}
      onDimensions={onDimensions} zoom={zoom} setZoom={setZoom} rotation={rotation}
      setRotation={setRotation} t={t} url={url} file={file} /> : <PdfLoading t={t} />}
  </div>
}

function PdfNavigation({ currentPage, count, jump, zoom, setZoom, rotate, t }) {
  // Follow the scrolling reader, but don't overwrite a number while the
  // reader is typing or remount the input and lose its keyboard focus.
  const [draft, setDraft] = useState(null)
  const commit = () => {
    if (draft !== null && draft !== '') {
      const value = Number(draft)
      if (Number.isFinite(value)) jump(Math.min(count, Math.max(1, Math.trunc(value))))
    }
    setDraft(null)
  }
  return <div className="flex shrink-0 flex-wrap items-center justify-center gap-1.5 border-b border-ink/10 bg-paper px-2 py-1.5 text-xs text-ink-soft">
    <button type="button" data-testid="workspace-pdf-previous" disabled={currentPage <= 1} onClick={() => jump(currentPage - 1)}
      aria-label={t('chatPreview.previousPage')} title={t('chatPreview.previousPage')}
      className="flex h-8 w-8 items-center justify-center rounded-control hover:bg-paper-2 disabled:opacity-35"><ChevronLeft className="h-4 w-4" /></button>
    <span className="flex items-center gap-1">
      <input data-testid="workspace-pdf-page-number" type="number" min="1" max={count} value={draft ?? currentPage}
        aria-label={t('chatPreview.workspacePdfPage')}
        className="h-8 w-14 rounded-control border border-ink/15 bg-paper px-1.5 text-center"
        onChange={event => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur() }
          if (event.key === 'Escape') { event.preventDefault(); setDraft(null) }
        }} />
      <span data-testid="workspace-pdf-page-count">/ {count}</span>
    </span>
    <button type="button" data-testid="workspace-pdf-next" disabled={currentPage >= count} onClick={() => jump(currentPage + 1)}
      aria-label={t('chatPreview.nextPage')} title={t('chatPreview.nextPage')}
      className="flex h-8 w-8 items-center justify-center rounded-control hover:bg-paper-2 disabled:opacity-35"><ChevronRight className="h-4 w-4" /></button>
    <select data-testid="workspace-pdf-zoom" aria-label={t('chatPreview.zoom', { value: zoom === 'fit' ? t('chatPreview.zoomFit') : zoom + '%' })}
      value={zoom} onChange={event => setZoom(event.target.value)}
      className="h-8 rounded-control border border-ink/15 bg-paper px-2">
      {ZOOM_OPTIONS.map(value => <option key={value} value={value}>{value === 'fit' ? t('chatPreview.zoomFit') : value + '%'}</option>)}
    </select>
    <button type="button" data-testid="workspace-pdf-rotate" onClick={rotate}
      aria-label={t('chatPreview.pdfRotate')} title={t('chatPreview.pdfRotate')}
      className="flex h-8 w-8 items-center justify-center rounded-control hover:bg-paper-2">
      <RotateCw className="h-4 w-4" />
    </button>
  </div>
}

function ContinuousPdfDocument({ pdf, isCurrent, onFatal, onRetry, position, readPosition, recordPosition, updatePosition, measured, onDimensions, zoom, setZoom, rotation, setRotation, t, url, file }) {
  const [frameRef, frame] = useElementSize()
  const scrollRef = useRef(null)
  const frameCallback = useCallback(node => { scrollRef.current = node; frameRef(node) }, [frameRef])
  const [jumpRevision, setJumpRevision] = useState(0)
  const ignoreTop = useRef(null)
  const pendingFrame = useRef(0)
  const count = Math.max(1, pdf.numPages)
  const currentPage = Math.min(count, position.active)
  // Quantize resize events to avoid starting a new raster for every pixel.
  const width = Math.floor(frame.width / 8) * 8
  const layout = useMemo(() => createPdfScrollLayout(count, measured, Math.max(24, width), zoom, rotation),
    [count, measured, width, zoom, rotation])
  const [pool] = useState(() => createPdfPagePool())
  const [textPool] = useState(() => createPdfPagePool(PDF_TEXT_CONCURRENCY))
  const { height, offset } = pdfScrollTrack(layout, position.anchor)
  const viewport = pdfViewportPages(layout, position.anchor, currentPage, frame.height)
  const horizontal = pdfHorizontalLayout(layout, viewport.slots, currentPage, frame.width)
  const rasterBudget = pdfRasterBudget(viewport.rasterEnd - viewport.rasterStart + 1)
  // Rebase the virtual track, or recompute page heights on zoom/resize/
  // newly known media boxes without losing the reader's page-relative place.
  // Activity reactivates layout effects even if all deps stayed unchanged.
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll || width <= 16 || !scroll.clientHeight) return undefined
    if (pendingFrame.current) { cancelAnimationFrame(pendingFrame.current); pendingFrame.current = 0 }
    const saved = readPosition()
    scroll.scrollTop = Math.max(0, layout.offsetFor(saved.anchor) - offset)
    ignoreTop.current = scroll.scrollTop
    const top = offset + scroll.scrollTop
    const active = layout.visible(saved.active, top, scroll.clientHeight)
      ? saved.active : layout.activeAt(top, scroll.clientHeight)
    updatePosition({ anchor: layout.anchorAt(top), active })
    return () => {
      if (pendingFrame.current) { cancelAnimationFrame(pendingFrame.current); pendingFrame.current = 0 }
    }
  }, [layout, offset, width, frame.height, jumpRevision, readPosition, updatePosition])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (scroll?.clientWidth && scroll.scrollLeft > horizontal.maxLeft) scroll.scrollLeft = horizontal.maxLeft
  }, [currentPage, horizontal.maxLeft])
  function onScroll() {
    const scroll = scrollRef.current
    if (!scroll?.clientHeight) return
    if (ignoreTop.current !== null && Math.abs(scroll.scrollTop - ignoreTop.current) < 1) {
      ignoreTop.current = null
      return
    }
    ignoreTop.current = null
    const top = offset + scroll.scrollTop
    const next = { anchor: layout.anchorAt(top), active: layout.activeAt(top, scroll.clientHeight) }
    recordPosition(next)
    if (!pendingFrame.current) pendingFrame.current = requestAnimationFrame(() => {
      pendingFrame.current = 0
      updatePosition(readPosition())
    })
  }
  function jump(page) {
    const target = layout.clampPage(page)
    if (pendingFrame.current) { cancelAnimationFrame(pendingFrame.current); pendingFrame.current = 0 }
    updatePosition({ anchor: { page: target, fraction: 0 }, active: target })
    setJumpRevision(value => value + 1)
  }

  return <>
    <PdfNavigation currentPage={currentPage} count={count} jump={jump} zoom={zoom} setZoom={setZoom}
      rotate={() => setRotation(value => (value + 90) % 360)} t={t} />
    <div ref={frameCallback} data-testid="workspace-pdf-scroll" role="region" tabIndex={0}
      aria-label={file?.filename || file?.title || 'PDF'} onScroll={onScroll}
      className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-[-1px]"
      style={{ overflowAnchor: 'none', scrollbarGutter: 'stable' }}>
      {width <= 16 ? <PdfLoading t={t} /> :
        <div className="relative min-w-full overflow-hidden" style={{ height, width: horizontal.trackWidth }}>
          {viewport.slots.map(page => {
            const size = layout.size(page)
            const raster = page >= viewport.rasterStart && page <= viewport.rasterEnd
            return <div key={page} data-testid="workspace-pdf-page-slot" data-page-number={page}
              className="absolute bg-white shadow-sm"
              style={{ top: layout.start(page) + 8 - offset, left: horizontal.leftFor(page), width: size.width, height: size.height }}>
              {raster ? <PdfPageCanvas key={[width, zoom, rasterBudget, rotation].join(':')} pdf={pdf} pool={pool} textPool={textPool}
                rotation={rotation} budget={rasterBudget} isCurrent={isCurrent}
                pageNumber={page} width={width} zoom={zoom} onDimensions={onDimensions}
                onFatal={onFatal} onRetry={onRetry} t={t} url={url} />
                : <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center text-xs text-black/30">{page}</span>}
            </div>
          })}
        </div>}
    </div>
  </>
}

// Attach selectable text to the matching virtual page only. PDF.js handles
// native selection and copying, including joining nearby pages. Bound and
// cancel the worker text stream independently so a huge page cannot starve
// raster rendering or leave document-wide selection listeners behind.
function PdfTextLayer({ page, viewport, pool, isCurrent, t }) {
  const ref = useRef(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const container = ref.current
    let layer
    let disposed = false
    const removeQueued = pool.schedule(async () => {
      if (disposed || !isCurrent()) return
      let timer
      try {
        const { TextLayerBuilder } = await import('pdfjs-dist/web/pdf_viewer.mjs')
        if (disposed || !isCurrent()) return
        layer = new TextLayerBuilder({
          pdfPage: { streamTextContent: params => boundPdfTextContent(page.streamTextContent(params)) },
        })
        // Omit marked-content IDs; the annotation layer remains disabled and
        // the document cannot inject identifiers into application DOM.
        container.replaceChildren(layer.div)
        timer = setTimeout(() => layer.cancel(), TEXT_TIMEOUT_MS)
        await layer.render(viewport, { includeMarkedContent: false, disableNormalization: true })
        if (disposed || !isCurrent()) { layer.cancel(); return }
        // Keep copied words from adjacent pages separate.
        layer.div.append(window.document.createElement('br'))
        container.dataset.ready = 'true'
      } catch {
        layer?.cancel()
        container.replaceChildren()
        if (!disposed && isCurrent()) setFailed(true)
      } finally { clearTimeout(timer) }
    })
    return () => {
      disposed = true
      removeQueued()
      layer?.cancel()
      container.replaceChildren()
      delete container.dataset.ready
    }
  }, [page, viewport, pool, isCurrent])
  return <>
    <div ref={ref} data-testid="workspace-pdf-text-layer" className="pdf-page-text"
      style={{ '--scale-factor': viewport.scale }} />
    {failed && <span role="status" className="absolute bottom-1 left-1 rounded bg-paper px-1 text-xs text-ink-soft">{t('chatPreview.pdfTextFailed')}</span>}
  </>
}

function PdfPageCanvas({ pdf, pool, textPool, budget, rotation, isCurrent, pageNumber, width, zoom, onDimensions, onFatal, onRetry, t, url }) {
  const canvasRef = useRef(null)
  const [state, setState] = useState({ status: 'loading' })
  useEffect(() => {
    const canvas = canvasRef.current
    let cancelled = false
    let running = false
    let task
    const releaseCanvas = () => { canvas.width = 0; canvas.height = 0 }
    const removeQueued = pool.schedule(async () => {
      if (cancelled || !isCurrent()) return
      running = true
      let page
      // getPage itself cannot be cancelled. If an acquisition really hangs,
      // invalidate the worker instead of leaving the bounded queue starved.
      const timer = setTimeout(() => {
        cancelled = true
        task?.cancel()
        if (isCurrent()) onFatal(new Error('PDF page timed out'))
      }, RENDER_TIMEOUT_MS)
      try {
        setState({ status: 'loading' })
        page = await pdf.getPage(pageNumber)
        if (cancelled || !isCurrent()) return
        const base = page.getViewport({ scale: 1 })
        const angle = ((Number(base.rotation) || 0) + rotation) % 360
        const dimensions = page.getViewport({ scale: 1, rotation: angle })
        const bounds = pdfRasterBounds(dimensions, width, zoom, window.devicePixelRatio, budget)
        // Preserve intrinsic dimensions. View rotation is a presentation
        // transform applied consistently to the layout and raster viewport.
        onDimensions(pageNumber, { width: base.width, height: base.height })
        canvas.width = bounds.canvasWidth
        canvas.height = bounds.canvasHeight
        canvas.style.width = bounds.width + 'px'
        canvas.style.height = bounds.height + 'px'
        const context = canvas.getContext('2d', { alpha: false })
        if (!context) throw new Error('PDF canvas unavailable')
        const viewport = page.getViewport({ scale: bounds.scale, rotation: angle })
        task = page.render({ canvasContext: context, viewport,
          transform: [bounds.outputScale, 0, 0, bounds.outputScale, 0, 0], annotationMode: 0 })
        await task.promise
        if (!cancelled && isCurrent()) setState({ status: 'ready', page, viewport })
      } catch (error) {
        if (!cancelled && isCurrent()) { releaseCanvas(); setState({ status: 'error', error }) }
      } finally {
        clearTimeout(timer)
        running = false
        // Cancel may still be unwinding PDF.js; release backing store and
        // operator resources only after the render promise has settled.
        try { page?.cleanup() } finally {
          if (cancelled || !isCurrent()) releaseCanvas()
        }
      }
    })
    return () => {
      cancelled = true
      removeQueued()
      task?.cancel()
      if (!running) releaseCanvas()
    }
  }, [budget, isCurrent, onDimensions, onFatal, pageNumber, pdf, pool, rotation, width, zoom])
  return <div className="absolute inset-0">
    <canvas ref={canvasRef} width={0} height={0} data-testid="workspace-pdf-page" data-ready={state.status === 'ready' ? 'true' : 'false'}
      data-page={pageNumber} aria-label={t('chatPreview.workspacePdfPage') + ' ' + pageNumber}
      className={state.status === 'ready' ? 'block max-w-none bg-white' : 'hidden'} />
    {state.status === 'ready' && <PdfTextLayer page={state.page} viewport={state.viewport} pool={textPool} isCurrent={isCurrent} t={t} />}
    {state.status === 'loading' && <PdfLoading t={t} />}
    {state.status === 'error' && <PdfFailure cause={state.error} onRetry={onRetry} t={t} url={url} />}
  </div>
}
