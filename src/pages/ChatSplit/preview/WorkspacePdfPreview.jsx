import { useEffect, useRef, useState } from 'react'
import { AlertCircle, ChevronLeft, ChevronRight } from 'lucide-react'
import { Spinner as LoaderCircle } from '../../../components/ui/LoadingState.jsx'
import { fetchWorkspacePdf, WORKSPACE_PDF_MAX_BYTES, workspacePdfPageScale } from '../../../lib/workspacePdf.js'
import { PreviewFallbackActions, PreviewStatus } from './PreviewPrimitives.jsx'
import { useElementWidth } from './previewZoomState.js'

const RENDER_TIMEOUT_MS = 30000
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
  const key = url + ':' + attempt
  useEffect(() => {
    const controller = new AbortController()
    let handle
    let disposed = false
    const stop = () => { controller.abort(); handle?.destroy(); handle = null }
    const timer = setTimeout(() => {
      stop()
      if (!disposed) setState({ key, error: new Error('PDF loading timed out') })
    }, RENDER_TIMEOUT_MS)
    const load = async () => {
      if (fileSize > WORKSPACE_PDF_MAX_BYTES) throw Object.assign(new Error('PDF too large'), { code: 'WORKSPACE_PDF_TOO_LARGE' })
      const bytes = await fetchWorkspacePdf({ url, signal: controller.signal, workspaceFile })
      const opened = await loader(bytes)
      if (disposed || controller.signal.aborted) { opened.destroy(); return }
      handle = opened
      const document = await opened.promise
      if (!disposed && !controller.signal.aborted) setState({ key, document, invalidate: error => {
        stop()
        if (!disposed) setState({ key, error })
      } })
    }
    load().catch(error => {
      if (!disposed && !controller.signal.aborted) setState({ key, error })
      stop()
    }).finally(() => clearTimeout(timer))
    return () => { disposed = true; clearTimeout(timer); stop() }
  }, [attempt, fileSize, key, loader, url, workspaceFile])
  return state?.key === key ? state : null
}

export default function WorkspacePdfPreview({ file, url, t, loader = loadDocument }) {
  const [attempt, setAttempt] = useState(0)
  const [page, setPage] = useState(1)
  const [zoom, setZoom] = useState('fit')
  const [frameRef, frameWidth] = useElementWidth()
  const state = usePdfDocument({ url, fileSize: Number(file?.size) || 0, attempt, loader, workspaceFile: file?.workspaceFile === true })
  const retry = () => setAttempt(value => value + 1)
  const count = state?.document?.numPages || 0
  const currentPage = Math.min(page, Math.max(1, count))
  // Quantize resize events so dragging the split does not launch a new raster
  // task for every physical pixel. CSS fit remains inside the measured pane.
  const width = Math.floor(frameWidth / 8) * 8
  if (state?.error) return <PdfFailure cause={state.error} onRetry={retry} t={t} url={url} />
  return <div className="flex h-full min-h-0 min-w-0 flex-col bg-paper-2" data-testid="workspace-pdf-viewer">
    {count > 0 && <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 border-b border-ink/10 bg-paper px-2 py-1.5 text-xs text-ink-soft">
      <button type="button" data-testid="workspace-pdf-previous" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}
        aria-label={t('chatPreview.previousPage')} title={t('chatPreview.previousPage')}
        className="flex h-8 w-8 items-center justify-center rounded-control hover:bg-paper-2 disabled:opacity-35"><ChevronLeft className="h-4 w-4" /></button>
      <span className="flex items-center gap-1">
        <input key={currentPage} data-testid="workspace-pdf-page-number" type="number" min="1" max={count} defaultValue={currentPage}
          aria-label={t('chatPreview.workspacePdfPage')}
          className="h-8 w-14 rounded-control border border-ink/15 bg-paper px-1.5 text-center"
          onBlur={event => {
            const value = Math.min(count, Math.max(1, Math.trunc(Number(event.target.value)) || currentPage))
            event.target.value = value
            setPage(value)
          }}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} />
        <span>/ {count}</span>
      </span>
      <button type="button" data-testid="workspace-pdf-next" disabled={currentPage >= count} onClick={() => setPage(currentPage + 1)}
        aria-label={t('chatPreview.nextPage')} title={t('chatPreview.nextPage')}
        className="flex h-8 w-8 items-center justify-center rounded-control hover:bg-paper-2 disabled:opacity-35"><ChevronRight className="h-4 w-4" /></button>
      <select data-testid="workspace-pdf-zoom" aria-label={t('chatPreview.zoom', { value: zoom === 'fit' ? t('chatPreview.zoomFit') : zoom + '%' })}
        value={zoom} onChange={event => setZoom(event.target.value)}
        className="h-8 rounded-control border border-ink/15 bg-paper px-2">
        {ZOOM_OPTIONS.map(value => <option key={value} value={value}>{value === 'fit' ? t('chatPreview.zoomFit') : value + '%'}</option>)}
      </select>
    </div>}
    <div key={currentPage} ref={frameRef} className="min-h-0 min-w-0 flex-1 overflow-auto">
      {!state?.document || width <= 16 ? <PdfLoading t={t} /> : <PdfPageCanvas key={attempt + ':' + currentPage + ':' + width + ':' + zoom}
        pdf={state.document} pageNumber={currentPage} width={width} zoom={zoom} onFatal={state.invalidate} onRetry={retry} t={t} url={url} />}
    </div>
  </div>
}

function PdfPageCanvas({ pdf, pageNumber, width, zoom, onFatal, onRetry, t, url }) {
  const canvasRef = useRef(null)
  const [state, setState] = useState({ status: 'loading' })
  useEffect(() => {
    const canvas = canvasRef.current
    let cancelled = false
    let task
    let page
    const timer = setTimeout(() => {
      cancelled = true
      task?.cancel()
      onFatal(new Error('PDF page timed out'))
    }, RENDER_TIMEOUT_MS)
    const draw = async () => {
      page = await pdf.getPage(pageNumber)
      if (cancelled) return
      const bounds = workspacePdfPageScale(page.getViewport({ scale: 1 }), width, zoom, window.devicePixelRatio)
      canvas.width = bounds.canvasWidth
      canvas.height = bounds.canvasHeight
      canvas.style.width = bounds.width + 'px'
      canvas.style.height = bounds.height + 'px'
      const context = canvas.getContext('2d', { alpha: false })
      if (!context) throw new Error('PDF canvas unavailable')
      task = page.render({ canvasContext: context, viewport: page.getViewport({ scale: bounds.scale }),
        transform: [bounds.outputScale, 0, 0, bounds.outputScale, 0, 0], annotationMode: 0 })
      await task.promise
      if (!cancelled) setState({ status: 'ready' })
    }
    draw().catch(error => {
      if (!cancelled) setState({ status: 'error', error })
    }).finally(() => clearTimeout(timer))
    return () => {
      cancelled = true
      clearTimeout(timer)
      task?.cancel()
      page?.cleanup()
      canvas.width = 0
      canvas.height = 0
    }
  }, [onFatal, pageNumber, pdf, width, zoom])
  return <div className="relative min-h-full min-w-full p-2">
    <canvas ref={canvasRef} data-testid="workspace-pdf-page" data-ready={state.status === 'ready' ? 'true' : 'false'}
      data-page={pageNumber} aria-label={t('chatPreview.workspacePdfPage') + ' ' + pageNumber}
      className={state.status === 'ready' ? 'mx-auto block max-w-none bg-white shadow-sm' : 'hidden'} />
    {state.status === 'loading' && <PdfLoading t={t} />}
    {state.status === 'error' && <PdfFailure cause={state.error} onRetry={onRetry} t={t} url={url} />}
  </div>
}
