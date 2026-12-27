import { useEffect, useState } from 'react'
import { AlertCircle } from 'lucide-react'
import { Spinner as LoaderCircle } from '../../../components/ui/LoadingState.jsx'
import { PreviewFallbackActions, PreviewStatus } from './PreviewPrimitives.jsx'
import UnsupportedFilePreview from './UnsupportedFilePreview.jsx'
import { readPreviewBytes } from '../../../lib/previewBytes.js'
import { withPreviewRetry } from './previewUrl.js'
import { isInlinePdfUrl, isSidebarPdfUrl } from '../../../lib/workspacePdf.js'
import WorkspacePdfPreview from './WorkspacePdfPreview.jsx'
import { imageFitScale, useElementSize, usePreviewZoom } from './previewZoomState.js'

const IMAGE_BYTE_LIMIT = 16 * 1024 * 1024
const IMAGE_PIXEL_LIMIT = 32 * 1024 * 1024

function managedImageUrl(url) {
  try {
    const parsed = new URL(url, window.location.origin)
    return parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/')
  } catch {
    return false
  }
}

function imageTooLarge() {
  return Object.assign(new Error('Image exceeds preview limit'), { code: 'IMAGE_TOO_LARGE' })
}

// Keep the browser's <img> decoder, but bound downloads of managed files even
// when the file changed after opening the tab or the receipt omitted its size.
function useImageUrl(url, managed, setStatus) {
  const [image, setImage] = useState(null)
  useEffect(() => {
    if (!managed) return undefined
    const controller = new AbortController()
    const { signal } = controller
    let objectUrl
    const load = async () => {
      const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal })
      if (!response.ok) throw new Error('Image unavailable')
      const bytes = await readPreviewBytes(response, IMAGE_BYTE_LIMIT, imageTooLarge, signal)
      signal.throwIfAborted()
      const type = response.headers.get('content-type')?.split(';')[0]
      objectUrl = URL.createObjectURL(new Blob([bytes], { type }))
      setImage({ url, objectUrl })
    }
    load().catch(error => {
      if (!signal.aborted) setStatus(error.code === 'IMAGE_TOO_LARGE' ? 'oversized' : 'failed')
    })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [url, managed, setStatus])
  if (!managed) return url
  return image?.url === url ? image.objectUrl : null
}

export function NativePreviewRenderer({ file, preview, t, url }) {
  if (preview.kind === 'pdf' && (file?.workspaceFile || isSidebarPdfUrl(url) || isInlinePdfUrl(url))) return <WorkspacePdfPreview key={url} file={file} url={preview.url || url} t={t} />
  return <NativeFilePreview key={`${preview.kind}:${url}`} kind={preview.kind} file={file} url={url} t={t} />
}

function NativeFilePreview({ file, kind, t, url }) {
  const [status, setStatus] = useState('loading')
  const [attempt, setAttempt] = useState(0)
  const [natural, setNatural] = useState({ width: 0, height: 0 })
  const naturalWidth = natural.width
  const [frameRef, frame] = useElementSize()
  const frameWidth = frame.width
  const { zoom, setFitPercent } = usePreviewZoom()
  // An image is drawn whole in the pane (never upscaled) until the reader picks
  // a zoom; the control shows the scale the fit produced, bounded by the
  // frame's height too, so a tall image never claims 100% while drawn smaller.
  const scale = imageFitScale(zoom, natural, frame, 40)
  useEffect(() => {
    if (kind === 'image' && zoom === 'fit' && naturalWidth > 0 && frameWidth > 0) setFitPercent(Math.round(scale * 100))
  }, [frameWidth, kind, naturalWidth, scale, setFitPercent, zoom])
  const requestUrl = withPreviewRetry(url, attempt)
  const oversized = kind === 'image' && (file?.size > IMAGE_BYTE_LIMIT || status === 'oversized')
  const imageUrl = useImageUrl(requestUrl, kind === 'image' && !oversized && managedImageUrl(url), setStatus)
  const ready = (event) => {
    if (kind === 'image') {
      const width = event?.currentTarget?.naturalWidth || 0
      const height = event?.currentTarget?.naturalHeight || 0
      if (width * height > IMAGE_PIXEL_LIMIT) {
        setStatus('oversized')
        return
      }
      setNatural({ width, height })
    }
    setStatus('ready')
  }
  const failed = () => setStatus('failed')
  const retry = () => {
    setStatus('loading')
    setAttempt((value) => value + 1)
  }
  if (oversized) return <UnsupportedFilePreview file={file} t={t} url={url} detail={t('chatPreview.imageTooLarge')} />
  return (
    <div ref={frameRef} className={`relative flex h-full min-h-0 overflow-auto ${kind === 'image' && zoom !== 'fit' ? 'items-start justify-start' : 'items-center justify-center'} ${kind === 'video' ? 'bg-black p-3' : 'bg-paper-2 p-5'}`}>
      {kind === 'image' && imageUrl && <img key={attempt} src={imageUrl} alt={file.filename || file.title || ''} onLoad={ready} onError={failed} referrerPolicy="no-referrer"
        style={zoom !== 'fit' && naturalWidth > 0 ? { width: `${Math.round(naturalWidth * scale)}px`, maxWidth: 'none', flexShrink: 0, margin: 'auto' } : undefined}
        className={`${status === 'failed' ? 'hidden' : 'block'} ${zoom === 'fit' ? 'max-h-full max-w-full' : ''} rounded-control object-contain shadow-sm`} />}
      {kind === 'pdf' && <iframe key={attempt} src={requestUrl} title={file.filename || file.title || 'PDF'} onLoad={ready} onError={failed} referrerPolicy="no-referrer" className={`${status === 'failed' ? 'hidden' : 'block'} h-full w-full border-0 bg-white`} />}
      {kind === 'audio' && <audio key={attempt} controls preload="metadata" src={requestUrl} onLoadedMetadata={ready} onError={failed} className={`${status === 'failed' ? 'hidden' : 'block'} w-full max-w-xl`} />}
      {kind === 'video' && <video key={attempt} controls preload="metadata" src={requestUrl} onLoadedMetadata={ready} onError={failed} className={`${status === 'failed' ? 'hidden' : 'block'} max-h-full max-w-full`} />}
      {status === 'loading' && <div className="absolute inset-0 flex items-center justify-center bg-paper-2/90"><PreviewStatus icon={<LoaderCircle className="h-6 w-6 animate-spin" />} text={t('chatPreview.loadingFile')} /></div>}
      {status === 'failed' && <PreviewStatus icon={<AlertCircle className="h-6 w-6" />} text={t('chatPreview.previewFailed')} detail={t('chatPreview.unsupportedHint')} action={<PreviewFallbackActions onRetry={retry} t={t} url={url} />} />}
    </div>
  )
}
