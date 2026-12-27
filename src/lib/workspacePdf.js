import { readPreviewBytes } from './previewBytes.js'
import { getAuthToken } from './accountClient.js'

// Limits apply to actual fetched bytes and actual canvas allocation, not only
// to metadata obtained when the tab was opened.
export const WORKSPACE_PDF_MAX_BYTES = 32 * 1024 * 1024
const MAX_CANVAS_PIXELS = 8 * 1024 * 1024
const MAX_CANVAS_EDGE = 8192
const MAX_PAGE_EDGE = 16384

function pdfError(message, code) {
  return Object.assign(new Error(message), { code })
}

function tooLarge() {
  return pdfError('PDF exceeds the inline preview limit', 'WORKSPACE_PDF_TOO_LARGE')
}

export function isSidebarPdfUrl(url) {
  try {
    const origin = globalThis.window?.location?.origin || globalThis.location?.origin
    const parsed = new URL(url, origin)
    if (parsed.origin !== origin || parsed.username || parsed.password) return false
    return /^\/api\/(?:artifacts\/[^/]+|attachments\/[^/]+\/content|local-files\/(?:verified|retained|referenced)\/[^/]+)\/?$/u.test(parsed.pathname)
  } catch {
    return false
  }
}

export async function fetchWorkspacePdf({ url, signal, fetchImpl = fetch, workspaceFile = true }) {
  const origin = globalThis.window?.location?.origin || globalThis.location?.origin
  const parsed = new URL(url, origin)
  if ((parsed.protocol === 'blob:' && parsed.origin === origin) || /^data:application\/pdf[;,]/i.test(url)) {
    if (url.length > WORKSPACE_PDF_MAX_BYTES * 1.5) throw tooLarge()
    const response = await fetchImpl(url, { credentials: 'omit', signal })
    if (!response.ok) throw pdfError('PDF unavailable', 'WORKSPACE_FILE_UNAVAILABLE')
    return readPreviewBytes(response, WORKSPACE_PDF_MAX_BYTES, tooLarge, signal)
  }
  const allowed = workspaceFile
    ? /^\/api\/local-files\/workspace-file\/[A-Za-z0-9_-]{32}$/u.test(parsed.pathname)
    : isSidebarPdfUrl(url)
  if (!allowed || parsed.origin !== origin || parsed.username || parsed.password) {
    throw pdfError('Invalid workspace PDF preview source', 'WORKSPACE_FILE_DENIED')
  }
  const credential = getAuthToken()
  parsed.searchParams.delete('token')
  parsed.searchParams.set('preview', '1')
  const response = await fetchImpl(parsed.pathname + parsed.search, {
    headers: credential ? { Authorization: 'Bearer ' + credential } : {},
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal,
  })
  if (!response.ok) throw pdfError('PDF request failed (' + response.status + ')', 'WORKSPACE_FILE_UNAVAILABLE')
  const bytes = await readPreviewBytes(response, WORKSPACE_PDF_MAX_BYTES, tooLarge, signal)
  signal?.throwIfAborted()
  if (credential !== getAuthToken()) throw new DOMException('Workspace identity changed', 'AbortError')
  return bytes
}

// Render in CSS pixels with capped backing-store dimensions, independently of
// huge PDF media boxes or a high-device-pixel-ratio display.
export function workspacePdfPageScale(page, frameWidth, zoom = 'fit', pixelRatio = 1) {
  const width = Number(page.width)
  const height = Number(page.height)
  if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) {
    throw pdfError('Invalid PDF page dimensions', 'WORKSPACE_PDF_INVALID_SIZE')
  }
  const requested = zoom === 'fit'
    ? Math.min(2, Math.max(0.001, (frameWidth - 16) / width))
    : Math.min(2, Math.max(0.25, Number(zoom) / 100 || 1))
  const scale = Math.min(requested, MAX_PAGE_EDGE / Math.max(width, height))
  const cssWidth = Math.max(1, width * scale)
  const cssHeight = Math.max(1, height * scale)
  const outputScale = Math.min(2, Math.max(1, Number(pixelRatio) || 1),
    Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight)), MAX_CANVAS_EDGE / Math.max(cssWidth, cssHeight))
  return {
    scale, width: cssWidth, height: cssHeight, outputScale,
    canvasWidth: Math.max(1, Math.floor(cssWidth * outputScale)),
    canvasHeight: Math.max(1, Math.floor(cssHeight * outputScale)),
  }
}
