import { useEffect, useMemo, useState } from 'react'
import { AlertCircle } from 'lucide-react'
import { Spinner as LoaderCircle } from '../../../components/ui/LoadingState.jsx'
import MarkdownRenderer from '../../../components/MarkdownRenderer.jsx'
import { classifyDirectFile, directFileExtension, loadDirectFilePreview } from '../../../lib/directFilePreview.js'
import { DOCX_PREVIEW_OPTIONS, buildDocxSrcdoc, docxPageWidthPx } from '../../../lib/docxPreview.js'
import { previewScale, useElementWidth, usePreviewZoom } from './previewZoomState.js'
import { CodeView, DocxPreview, SourceView } from './ArtifactRenderers.jsx'
import PptxFilePreview from './PptxFilePreview.jsx'
import { InteractiveHtmlFilePreview } from './HtmlFilePreview.jsx'
import { NativePreviewRenderer } from './NativePreviewRenderers.jsx'
import WorkbookPreview from './WorkbookPreview.jsx'
import { OpenOriginalLink, PreviewFallbackActions, PreviewStatus } from './PreviewPrimitives.jsx'
import { withDownloadToken } from '../../../lib/jobClient.js'
import { BUILTIN_PREVIEW_RENDERER_OWNER, previewRendererRegistry } from './previewRendererRegistry.js'
import { withPreviewRetry } from './previewUrl.js'
import { MAX_PREVIEW_HTML_BYTES } from '../../../../shared/previewLimits.js'
import { canViewDirectFileSource } from '../../../lib/directFileSource.js'
import DirectFileSource from './DirectFileSource.jsx'
import UnsupportedFilePreview from './UnsupportedFilePreview.jsx'

export { DirectHtmlUrlPreview } from './HtmlFilePreview.jsx'

function directFilePreviewIdentity(file = {}, url = '') {
  return [file.id, file.filename, file.title, file.type, file.mimeType, file.path, url,
    file.previewRevision, file.revision, file.updatedAt, file.digest, file.contentDigest, file.sha256, file.lastModified]
    .map((value) => String(value || ''))
    .join('\u0000')
}

export default function DirectFilePreview(props) {
  if (props.file?.workspaceFile && props.file.previewUnavailable === 'size') {
    return <PreviewStatus icon={<AlertCircle className="h-6 w-6" />} text={props.t('chatPreview.previewFailed')}
      detail={props.t('chatPreview.workspacePreviewTooLarge')} errorCode="WORKSPACE_FILE_PREVIEW_TOO_LARGE"
      action={<OpenOriginalLink url={withDownloadToken(props.file.url)} t={props.t} />} />
  }
  if (props.view === 'source' && canViewDirectFileSource(props.file)) {
    return <DirectFileSource key={directFilePreviewIdentity(props.file, props.url)} {...props} />
  }
  return <DirectFilePreviewRequest key={directFilePreviewIdentity(props.file, props.url)} {...props} />
}

function DirectFilePreviewRequest({ file, url, t }) {
  const filename = String(file?.filename || '')
  const title = String(file?.title || '')
  const type = String(file?.type || '')
  const mimeType = String(file?.mimeType || '')
  const workspaceFile = file?.workspaceFile === true
  const previewFile = useMemo(() => ({ filename, title, type, mimeType, workspaceFile }), [filename, mimeType, title, type, workspaceFile])
  const kind = classifyDirectFile(previewFile)
  const initialRenderer = previewRendererRegistry.resolve(kind) || previewRendererRegistry.resolve('unsupported')
  const needsFetch = initialRenderer?.needsFetch === true
  const needsNativeProbe = file?.workspaceFile === true && ['pdf', 'image', 'audio', 'video'].includes(kind)
  const needsLoad = needsFetch || needsNativeProbe
  const [retryAttempt, setRetryAttempt] = useState(0)
  const requestUrl = needsLoad ? withPreviewRetry(url, retryAttempt) : url
  const requestKey = `${kind}:${requestUrl}:${filename}:${mimeType}:${retryAttempt}`
  const [loadState, setLoadState] = useState(() => ({ key: '', preview: null, error: '' }))

  useEffect(() => {
    if (!needsLoad) return undefined
    const controller = new AbortController()
    const load = async () => {
      if (needsNativeProbe) {
        const response = await fetch(requestUrl, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
        if (!response.ok) throw new Error('Workspace file preview is unavailable (' + response.status + ')')
        return { kind, url: requestUrl }
      }
      return loadDirectFilePreview({ file: previewFile, url: requestUrl, signal: controller.signal })
    }
    load().then((result) => {
      if (!controller.signal.aborted) setLoadState({ key: requestKey, preview: result, error: '' })
    }).catch((cause) => {
      if (!controller.signal.aborted) setLoadState({ key: requestKey, preview: null, error: cause?.message || String(cause), code: cause?.code })
    })
    return () => controller.abort()
  }, [kind, needsLoad, needsNativeProbe, previewFile, requestKey, requestUrl])

  const currentLoadState = loadState.key === requestKey ? loadState : null
  const preview = needsLoad ? currentLoadState?.preview : { kind, url }
  const loading = needsLoad && !currentLoadState
  const error = currentLoadState?.error || ''

  if (loading) return <PreviewStatus icon={<LoaderCircle className="h-6 w-6 animate-spin" />} text={t('chatPreview.loadingFile')} />
  if (currentLoadState?.code === 'PREVIEW_TOO_LARGE') {
    return <UnsupportedFilePreview file={file} t={t} url={url} detail={t('chatPreview.fileTooLarge')} />
  }
  if (error) return <PreviewStatus
    icon={<AlertCircle className="h-6 w-6" />}
    text={t('chatPreview.previewFailed')}
    detail={error}
    action={<PreviewFallbackActions onRetry={() => setRetryAttempt((value) => value + 1)} t={t} url={url} />}
  />
  const descriptor = previewRendererRegistry.resolve(preview?.kind) || previewRendererRegistry.resolve('unsupported')
  const Renderer = descriptor.component
  return <Renderer preview={preview} file={file} url={url} t={t} onReload={() => setRetryAttempt((value) => value + 1)} />
}

function HtmlPreviewRenderer({ file, t, url }) {
  if (file?.size > MAX_PREVIEW_HTML_BYTES) return <UnsupportedFilePreview file={file} t={t} url={url} detail={t('chatPreview.htmlTooLarge')} />
  return <InteractiveHtmlFilePreview key={`html:${url}`} file={file} url={url} t={t} />
}

function readDocumentTheme() {
  return typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark'
    ? 'dark'
    : 'light'
}

function useDocumentTheme() {
  const [theme, setTheme] = useState(readDocumentTheme)
  useEffect(() => {
    if (typeof document === 'undefined' || !document.documentElement) return undefined
    const Observer = typeof MutationObserver === 'function'
      ? MutationObserver
      : (typeof window !== 'undefined' ? window.MutationObserver : null)
    if (typeof Observer !== 'function') return undefined
    const observer = new Observer(() => {
      const next = readDocumentTheme()
      setTheme((current) => (current === next ? current : next))
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    return () => observer.disconnect()
  }, [])
  return theme
}

function DocxFileRenderer({ preview, file, url, t }) {
  // Keyed like DirectFilePreviewRequest: the loading state is derived from
  // whether the current url + byte buffer has produced a result yet, so the
  // effect never writes state synchronously.
  const requestKey = String(url || '')
  const previewBytes = preview?.bytes instanceof ArrayBuffer || ArrayBuffer.isView(preview?.bytes)
    ? preview.bytes
    : null
  const [docxState, setDocxState] = useState({
    key: '',
    source: null,
    status: 'ready',
    body: '',
    styles: '',
    pageWidth: 0,
    error: '',
  })
  const current = docxState.key === requestKey && docxState.source === previewBytes ? docxState : null
  const [frameRef, frameWidth] = useElementWidth()
  const { zoom, setFitPercent } = usePreviewZoom()
  useEffect(() => {
    if (!requestKey && !previewBytes) return undefined
    let cancelled = false
    const controller = new AbortController()
    const render = async () => {
      const body = document.createElement('div')
      const styles = document.createElement('div')
      let bytes = previewBytes
      if (!bytes) {
        const response = await fetch(requestKey, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!response?.ok) throw new Error(`HTTP ${response?.status || 0}`)
        // Read bytes, not a Blob: docx-preview hands the package to JSZip, which
        // prefers an ArrayBuffer/Uint8Array. A Blob would force JSZip through
        // FileReader, which fails whenever the Blob and the document come from
        // different realms (browser shell vs. embedded preview host).
        bytes = await response.arrayBuffer()
      }
      // Imported lazily: the preview panel is not on the startup path, and the
      // renderer is only needed for an actual docx.
      const { renderAsync } = await import('docx-preview')
      await renderAsync(bytes, body, styles, DOCX_PREVIEW_OPTIONS)
      if (cancelled || controller.signal.aborted) return
      setDocxState({
        key: requestKey,
        source: previewBytes,
        status: 'ready',
        body: body.innerHTML,
        // textContent, not innerHTML: docx-preview fills the style container
        // with a <style> element, and nesting that inside our own <style>
        // turns the rules into text.
        styles: styles.textContent || '',
        pageWidth: docxPageWidthPx(body),
        error: '',
      })
    }
    render().catch((cause) => {
      if (!cancelled && !controller.signal.aborted) {
        setDocxState({
          key: requestKey,
          source: previewBytes,
          status: 'error',
          body: '',
          styles: '',
          pageWidth: 0,
          error: cause?.message || String(cause),
        })
      }
    })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [previewBytes, requestKey])

  // Whole percents: a resize rebuilds the frame only when the page would
  // actually be drawn at a different size.
  const percent = Math.round(previewScale(zoom, current?.pageWidth, frameWidth) * 100)
  useEffect(() => {
    if (zoom === 'fit' && current?.status === 'ready' && frameWidth > 0) setFitPercent(percent)
  }, [current?.status, frameWidth, percent, setFitPercent, zoom])
  // The frame is sandboxed and cannot see html[data-theme], so the desk colour
  // is passed in and kept synchronized as the parent document theme toggles.
  const theme = useDocumentTheme()
  const srcdoc = useMemo(() => (current?.status === 'ready' ? buildDocxSrcdoc({
    bodyHtml: current.body,
    styleText: current.styles,
    title: file?.filename || preview?.title || '',
    scale: percent / 100,
    theme,
  }) : ''), [current, file?.filename, percent, preview?.title, theme])

  if (!requestKey && !previewBytes) {
    return <PreviewStatus icon={<AlertCircle className="h-6 w-6" />} text={t('chatPreview.previewFailed')} />
  }
  if (!current) {
    return <PreviewStatus icon={<LoaderCircle className="h-6 w-6 animate-spin" />} text={t('chatPreview.docxRendering')} />
  }
  if (current.status === 'ready') {
    return (
      <div ref={frameRef} className="h-full w-full">
        <iframe
          // A fresh frame per scale and theme: swapping srcdoc in place on an
          // existing frame left the new document unlaid (0×0) in Chromium.
          key={`${percent}:${theme}`}
          data-testid="docx-layout-frame"
          data-scale={percent}
          // Empty sandbox: no scripts, no same-origin, no forms, no downloads.
          sandbox=""
          srcDoc={srcdoc}
          title={file?.filename || preview?.title || 'document'}
          className="h-full w-full border-0 bg-paper-2"
        />
      </div>
    )
  }
  // Never lose the document because the faithful renderer failed: fall back to
  // the extracted blocks and say so.
  return (
    <div className="flex h-full flex-col overflow-auto">
      <p className="px-4 pt-3 text-xs text-ink-fade" data-testid="docx-render-degraded">
        {t('chatPreview.docxRenderingFallback')}
      </p>
      <DocxPreview blocks={preview?.blocks || []} title={preview?.title} />
    </div>
  )
}

function PptxFileRenderer(props) {
  return <PptxFilePreview {...props} />
}

function WorkbookFileRenderer({ preview, file, t }) {
  const csv = preview.kind === 'csv'
  const sheets = csv ? [{ name: file.filename || 'CSV', rows: preview.rows }] : preview.sheets
  return <div className="flex h-full min-h-0 flex-col">
    {preview.truncated && <p className="px-3 py-1 text-xs text-ink-fade" role="status">{t(csv ? 'chatPreview.csvLimited' : 'chatPreview.workspaceTableLimited')}</p>}
    <div className="min-h-0 flex-1"><WorkbookPreview sheets={sheets} activeSheet={preview.activeSheet} t={t} /></div>
  </div>
}

function MarkdownFileRenderer({ preview, file }) {
  return <div data-testid="workbench-markdown-reader" className="workbench-markdown-reader"><MarkdownRenderer allowImages={!file?.workspaceFile}>{preview.text}</MarkdownRenderer></div>
}

function SourceFileRenderer({ preview, file }) {
  const content = preview.text || ''
  if (preview.kind === 'text') return <SourceView content={content} wrap />
  return <CodeView content={content} extension={directFileExtension(file) || preview.kind} />
}

function UnsupportedFileRenderer({ file, t, url }) {
  return <UnsupportedFilePreview file={file} t={t} url={url} />
}

// Built-ins live with the registry. Keep the previous renderer available while
// HMR asynchronously loads a replacement (or if that load fails); registerOwned
// atomically replaces this owner's entry when the new module is ready.
//
// `drawsInApp` says the content ends up in this app's own tree rather than in a
// frame. That is what lets the element picker and the screenshot work on it,
// so it is declared here, beside the renderer that decides it, instead of being
// guessed later from the DOM.
const builtInPreviewRenderers = [
  ['image', { component: NativePreviewRenderer, drawsInApp: true }],
  ['pdf', { component: NativePreviewRenderer }],
  ['audio', { component: NativePreviewRenderer }],
  ['video', { component: NativePreviewRenderer }],
  ['html', { component: HtmlPreviewRenderer }],
  ['docx', { component: DocxFileRenderer, needsFetch: true }],
  ['pptx', { component: PptxFileRenderer, needsFetch: true, drawsInApp: true }],
  ['xlsx', { component: WorkbookFileRenderer, needsFetch: true, drawsInApp: true }],
  ['csv', { component: WorkbookFileRenderer, needsFetch: true, drawsInApp: true }],
  ['markdown', { component: MarkdownFileRenderer, needsFetch: true, drawsInApp: true }],
  ['json', { component: SourceFileRenderer, needsFetch: true, drawsInApp: true }],
  ['xml', { component: SourceFileRenderer, needsFetch: true, drawsInApp: true }],
  ['code', { component: SourceFileRenderer, needsFetch: true, drawsInApp: true }],
  ['text', { component: SourceFileRenderer, needsFetch: true, drawsInApp: true }],
  ['unsupported', { component: UnsupportedFileRenderer }],
]

for (const [kind, descriptor] of builtInPreviewRenderers) {
  previewRendererRegistry.registerOwned(BUILTIN_PREVIEW_RENDERER_OWNER, kind, descriptor)
}
