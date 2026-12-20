import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { createCanvas } from '@napi-rs/canvas'
import sharp from 'sharp'
import {
  loadPdfJs, PDFJS_STANDARD_FONT_DATA_URL, pdfError, MAX_RENDER_PAGE_PIXELS, MAX_RENDER_TOTAL_PIXELS,
} from './pdfReaderSupport.js'

const digest = (value) => createHash('sha256').update(value).digest('hex')

function fail(message, details = {}) {
  throw pdfError(message, 422, 'PDF_LAYOUT_VERIFICATION_FAILED', details)
}

async function renderer(bytes) {
  const pdfjs = await loadPdfJs()
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length), disableWorker: true, isEvalSupported: false,
    standardFontDataUrl: PDFJS_STANDARD_FONT_DATA_URL, useWorkerFetch: false,
  })
  const document = await task.promise
  let pixels = 0
  return {
    async page(number, scale = 1) {
      const page = await document.getPage(number)
      const viewport = page.getViewport({ scale })
      const width = Math.ceil(viewport.width)
      const height = Math.ceil(viewport.height)
      pixels += width * height
      if (width * height > MAX_RENDER_PAGE_PIXELS || pixels > MAX_RENDER_TOTAL_PIXELS) {
        fail('PDF layout rendering exceeds the existing image resource limits.')
      }
      const canvas = createCanvas(width, height)
      const context = canvas.getContext('2d')
      await page.render({ canvasContext: context, viewport }).promise
      const image = context.getImageData(0, 0, width, height)
      page.cleanup()
      return { width, height, pixels: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength) }
    },
    async close() { await document.destroy() },
  }
}

export async function verifyVisualEvidence({ pageCount, dimensions, pages, previews, outputSize }, bytes) {
  sharp.cache(false)
  sharp.concurrency(1)
  const checks = []
  const sourceBytes = bytes.length > outputSize ? bytes.subarray(outputSize) : null
  const outputRenderer = await renderer(bytes.subarray(0, outputSize))
  let sourceRenderer
  const evidence = []
  try {
    if (sourceBytes) {
      sourceRenderer = await renderer(sourceBytes)
      for (let page = 1; page <= pageCount; page += 1) {
        if (pages.includes(page)) continue
        const before = await sourceRenderer.page(page)
        const after = await outputRenderer.page(page)
        if (before.width !== after.width || before.height !== after.height
          || !before.pixels.equals(after.pixels)) fail(`Non-target PDF page ${page} changed.`)
      }
      checks.push({ kind: 'untargeted_pages_unchanged', passed: true })
    }
    for (const preview of previews) {
      if (!Number.isInteger(preview.page) || preview.page < 1 || preview.page > pageCount) {
        fail('Preview page is outside the output PDF.')
      }
      const bytes = fs.readFileSync(preview.path)
      const metadata = await sharp(bytes, { limitInputPixels: MAX_RENDER_PAGE_PIXELS }).metadata()
      if (metadata.format !== 'png' || !metadata.width || !metadata.height) fail('Preview must be a real PNG.')
      const page = dimensions[preview.page - 1]
      const pageWidth = page.rotation % 180 === 0 ? page.width : page.height
      const rendered = await outputRenderer.page(preview.page, metadata.width / pageWidth)
      const actual = await sharp(bytes, { limitInputPixels: MAX_RENDER_PAGE_PIXELS })
        .flatten({ background: '#ffffff' }).ensureAlpha().raw().toBuffer()
      if (metadata.width !== rendered.width || metadata.height !== rendered.height
        || !actual.equals(rendered.pixels)) fail(`Preview for page ${preview.page} is not a fresh rendering.`)
      evidence.push({ path: preview.path, page: preview.page, sha256: digest(bytes) })
    }
    if (previews.length) checks.push({ kind: 'fresh_page_previews', passed: true })
    return { evidence, checks }
  } finally {
    await sourceRenderer?.close()
    await outputRenderer.close()
  }
}
