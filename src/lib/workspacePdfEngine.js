import { getDocument, PDFWorker } from 'pdfjs-dist/build/pdf.mjs'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

// Lazy asset modules are resolved only for a requested built-in PDF.js font or
// CMap. The document itself cannot turn a name into an arbitrary URL.
const cmaps = import.meta.glob('/node_modules/pdfjs-dist/cmaps/*.bcmap', { query: '?url', import: 'default', exhaustive: true })
const standardFonts = import.meta.glob('/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}', { query: '?url', import: 'default', exhaustive: true })

async function readAsset(loader) {
  if (!loader) throw new Error('Unsupported PDF font resource')
  const url = await loader()
  // Vite may inline tiny assets as data URLs. External locations are not used.
  if (!url.startsWith('data:') && new URL(url, window.location.origin).origin !== window.location.origin) {
    throw new Error('Invalid PDF font resource')
  }
  const response = await fetch(url, { credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer' })
  if (!response.ok) throw new Error('PDF font resource unavailable')
  return new Uint8Array(await response.arrayBuffer())
}

class PackedCMapFactory {
  async fetch({ name }) {
    return { cMapData: await readAsset(cmaps['/node_modules/pdfjs-dist/cmaps/' + name + '.bcmap']), isCompressed: true }
  }
}

class LocalFontFactory {
  async fetch({ filename }) {
    return readAsset(standardFonts['/node_modules/pdfjs-dist/standard_fonts/' + filename])
  }
}

export function openWorkspacePdfDocument(bytes) {
  // Never fall back to parsing a potentially expensive document on the app's
  // main thread. Only the pinned, locally bundled PDF.js worker is started.
  // A prior production release served the same hashed .mjs bytes with an
  // incorrect MIME type. A new URL avoids reusing that cached response.
  const workerAsset = new URL(workerUrl, window.location.href)
  workerAsset.searchParams.set('gugo-worker-mime', '1')
  const port = new Worker(workerAsset, { type: 'module' })
  let worker
  let task
  try {
    worker = new PDFWorker({ port })
    task = getDocument({
      data: bytes,
      worker,
      CMapReaderFactory: PackedCMapFactory,
      StandardFontDataFactory: LocalFontFactory,
      useWorkerFetch: false,
      useSystemFonts: true,
      isEvalSupported: false,
      maxImageSize: 16 * 1024 * 1024,
      canvasMaxAreaInBytes: 32 * 1024 * 1024,
      enableXfa: false,
    })
  } catch (error) {
    worker?.destroy()
    port.terminate()
    throw error
  }
  return {
    promise: task.promise,
    destroy() {
      // task.destroy asks its worker to clean up. Force-terminate within 250 ms as well
      // so a malformed file or hung operation cannot outlive the closed tab.
      let terminated = false
      const terminate = () => {
        if (terminated) return
        terminated = true
        worker.destroy()
        port.terminate()
      }
      const deadline = setTimeout(terminate, 250)
      void task.destroy().catch(() => {}).finally(() => {
        clearTimeout(deadline)
        terminate()
      })
    },
  }
}
