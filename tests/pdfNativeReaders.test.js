import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PDFDocument, rgb } from 'pdf-lib'
import sharp from 'sharp'

import { extractText, renderPages } from '../server/adapters/pdfNativeReaders.js'

async function fixturePdf() {
  const pdf = await PDFDocument.create()
  const first = pdf.addPage([200, 120])
  first.drawRectangle({ x: 10, y: 10, width: 80, height: 40, color: rgb(0.1, 0.4, 0.8) })
  first.drawText('Hello Native PDF', { x: 20, y: 80, size: 14 })
  pdf.addPage([160, 90])
  return Buffer.from(await pdf.save())
}

test('native PDF reader renders selected pages and extracts positioned text', async () => {
  const bytes = await fixturePdf()
  const emitted = []
  const rendered = await renderPages(
    { input: { path: 'fixture.pdf', scope: 'workspace' }, format: 'png', dpi: 72, pages: [1] },
    bytes,
    async (page) => { emitted.push(page) },
  )
  assert.equal(rendered.ok, true)
  assert.equal(rendered.pageCount, 2)
  assert.equal(rendered.renderedPageCount, 1)
  assert.equal(rendered.mimeType, 'image/png')
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].page, 1)
  assert.equal(emitted[0].dpi, 72)
  assert.ok(emitted[0].width > 0 && emitted[0].height > 0)
  assert.deepEqual([...emitted[0].buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const extracted = await extractText(
    { input: { path: 'fixture.pdf', scope: 'workspace' }, pages: [1], includeItems: true },
    bytes,
  )
  assert.equal(extracted.ok, true)
  assert.equal(extracted.pageCount, 2)
  assert.equal(extracted.pages.length, 1)
  assert.match(extracted.pages[0].text, /Hello Native PDF/u)
  assert.ok(extracted.pages[0].items.length >= 1)
  assert.equal(typeof extracted.pages[0].items[0].x, 'number')
  assert.equal(typeof extracted.pages[0].items[0].y, 'number')
  assert.match(extracted.coordinateSystem, /PDF points/u)
  assert.ok(extracted.characterCount > 0)
  assert.ok(extracted.itemCount >= 1)
})

test('native PDF reader validates options and wraps malformed PDF bytes in stable error codes', async () => {
  const bytes = await fixturePdf()
  await assert.rejects(
    () => renderPages({ input: { path: 'fixture.pdf', scope: 'workspace' }, dpi: 5 }, bytes, async () => {}),
    (error) => error?.code === 'PDF_RENDER_DPI_OUT_OF_RANGE' && error?.statusCode === 400,
  )
  await assert.rejects(
    () => renderPages({ input: { path: 'fixture.pdf', scope: 'workspace' }, format: 'bmp' }, bytes, async () => {}),
    (error) => error?.code === 'PDF_RENDER_FORMAT_UNSUPPORTED' && error?.statusCode === 400,
  )
  const invalid = Buffer.from('definitely not a pdf', 'utf8')
  await assert.rejects(
    () => renderPages({ input: { path: 'bad.pdf', scope: 'workspace' } }, invalid, async () => {}),
    (error) => error?.code === 'PDF_RENDER_FAILED' && error?.statusCode === 422,
  )
  await assert.rejects(
    () => extractText({ input: { path: 'bad.pdf', scope: 'workspace' } }, invalid),
    (error) => error?.code === 'PDF_TEXT_PARSE_FAILED' && error?.statusCode === 422,
  )
})

test('native PDF layout verification accepts a fresh preview rendered from the same PDF', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-pdf-native-layout-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bytes = await fixturePdf()
  const emitted = []
  await renderPages({ input: { path: 'fixture.pdf' }, format: 'png', dpi: 72, pages: [1] }, bytes, async (page) => { emitted.push(page) })
  const previewPath = path.join(root, 'page-1.png')
  fs.writeFileSync(previewPath, emitted[0].buffer)
  const { verifyVisualEvidence } = await import('../server/adapters/pdfNativeLayout.js')
  const result = await verifyVisualEvidence({
    pageCount: 2,
    dimensions: [{ width: 200, height: 120, rotation: 0 }, { width: 160, height: 90, rotation: 0 }],
    pages: [1],
    previews: [{ page: 1, path: previewPath }],
    outputSize: bytes.length,
  }, bytes)
  assert.deepEqual(result.checks, [{ kind: 'fresh_page_previews', passed: true }])
  assert.equal(result.evidence.length, 1)
  assert.equal(result.evidence[0].page, 1)
  assert.match(result.evidence[0].sha256, /^[0-9a-f]{64}$/u)
  const metadata = await sharp(previewPath).metadata()
  assert.equal(metadata.format, 'png')
  await assert.rejects(
    () => verifyVisualEvidence({
      pageCount: 2,
      dimensions: [{ width: 200, height: 120, rotation: 0 }],
      pages: [1],
      previews: [{ page: 3, path: previewPath }],
      outputSize: bytes.length,
    }, bytes),
    (error) => error?.code === 'PDF_LAYOUT_VERIFICATION_FAILED' && error?.statusCode === 422,
  )
})
