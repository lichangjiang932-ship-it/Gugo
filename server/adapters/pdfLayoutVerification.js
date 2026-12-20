import { createHash } from 'node:crypto'
import { resolveForFileTool } from './fsShellSupport.js'
import { readPdfInput, selectedPages, pdfError, throwIfPdfAborted } from './pdfToolSupport.js'
import { withPdfImageSlot } from './pdfImageProcess.js'
import { issuePdfLayoutReceipt } from '../utils/pdfLayoutReceipt.js'

const digest = (value) => createHash('sha256').update(value).digest('hex')
const text = (value) => String(value || '').normalize('NFKC').replace(/\s+/gu, ' ').trim()

function fail(message, details = {}) {
  throw pdfError(message, 422, 'PDF_LAYOUT_VERIFICATION_FAILED', details)
}

function inRectangle(item, rectangle) {
  const values = [item.x, item.y, item.width, item.height,
    rectangle.x, rectangle.y, rectangle.width, rectangle.height]
  return values.every(Number.isFinite)
    && item.width >= 0 && item.height >= 0
    && item.x >= rectangle.x - 1 && item.y >= rectangle.y - 1
    && item.x + item.width <= rectangle.x + rectangle.width + 1
    && item.y + item.height <= rectangle.y + rectangle.height + 1
}

async function verifyVisualEvidence({ input, source, pages, previews, userId, run, checks }) {
  if (!source && previews.length === 0) return []
  const result = await run({
    operation: 'visual', bytes: input.bytes, sourceBytes: source?.bytes,
    args: {
      outputSize: input.bytes.length, pageCount: input.pageCount, pages,
      dimensions: input.pages.map(({ width, height, rotation }) => ({ width, height, rotation })),
      previews: previews.map(({ page, path }) => {
        if (!Number.isInteger(page) || page < 1 || page > input.pageCount) {
          fail('Preview page is outside the output PDF.')
        }
        return { page, path: resolveForFileTool(path, { userId }).fullPath }
      }),
    },
  })
  checks.push(...result.checks)
  return result.evidence
}

/**
 * The caller supplies the existing builtin pdf_text parser, avoiding a reader
 * import cycle. Dependencies are a trusted host seam, never tool arguments.
 */
export async function verifyPdfLayout(args, binding = {}, {
  readText, readInput = readPdfInput,
} = {}) {
  return withPdfImageSlot(run => checkLayout(args, binding, { readText, readInput, run }), binding.signal)
}

async function checkLayout(args, binding, { readText, readInput, run }) {
  const { userId = null, signal = null } = binding
  throwIfPdfAborted(signal)
  const rule = args.verifyLayout
  if (!rule || typeof rule !== 'object' || !text(rule.expectedText)) {
    fail('PDF layout verification requires explicit expectedText.')
  }
  const input = readInput(args.path || args.input, { userId })
  const parsed = await readText(input, run)
  if (parsed.pages.length !== parsed.pageCount) fail('Layout verification requires every output page.')
  input.pageCount = parsed.pageCount
  input.pages = parsed.pages
  const pages = selectedPages({ pages: rule.pages }, parsed.pageCount, {
    defaultAll: true, label: 'PDF layout target',
  })
  const targetText = text(parsed.pages.filter((page) => pages.includes(page.page)).map((page) => page.text).join('\n'))
  if (!targetText.includes(text(rule.expectedText))) fail('The required PDF text is missing or out of order.')
  if (rule.sectionLabel && !targetText.toLowerCase().includes(text(rule.sectionLabel).toLowerCase())) {
    fail('The selected PDF section label is absent from the target pages.')
  }
  const checks = [{ kind: 'complete_pdf_read', passed: true }, { kind: 'expected_text', passed: true }]
  let source = null
  let sourceText = null
  if (rule.source) {
    source = readInput(rule.source, { userId })
    if (source.fullPath === input.fullPath) fail('Source must preserve the PDF before this output was written.')
    sourceText = await readText(source, run)
    if (sourceText.pageCount !== parsed.pageCount || sourceText.pages.length !== parsed.pageCount) {
      fail('Source and output page trees do not match.')
    }
    if (rule.sectionLabel) {
      const label = text(rule.sectionLabel).toLowerCase()
      const labelled = sourceText.pages.filter((page) => text(page.text).slice(0, 512).toLowerCase().includes(label))
      if (!labelled.some((page) => pages.includes(page.page))) {
        fail('Target pages do not contain the authoritative section in the original source.')
      }
      checks.push({ kind: 'source_section_placement', passed: true })
    }
  }
  for (const page of parsed.pages) {
    const fullPage = { x: page.originX || 0, y: page.originY || 0, width: page.width, height: page.height }
    for (const item of page.items || []) {
      if (!inRectangle(item, fullPage)) fail(`Text escapes the bounds of PDF page ${page.page}.`)
    }
    const before = sourceText?.pages.find((entry) => entry.page === page.page)?.items || []
    const itemKey = (item) => JSON.stringify([item.text, item.x, item.y, item.width, item.height, item.rotation])
    const previous = new Set(before.map(itemKey))
    const changed = sourceText ? (page.items || []).filter((item) => !previous.has(itemKey(item))) : page.items || []
    for (const rectangle of rule.rectangles || []) {
      if (rectangle.page !== page.page) continue
      if (rectangle.width <= 0 || rectangle.height <= 0 || !inRectangle(rectangle, fullPage)
        || changed.some((item) => !inRectangle(item, rectangle))) {
        fail(`Text escapes the required writable rectangle on page ${page.page}.`)
      }
    }
  }
  checks.push({ kind: 'glyph_bounds', passed: true })
  const previews = await verifyVisualEvidence({
    input, source, pages, previews: rule.previews || [], userId, run, checks,
  })
  throwIfPdfAborted(signal)
  // Re-read through the same permission boundary after async parsing/rendering.
  if (!readInput(args.path || args.input, { userId }).bytes.equals(input.bytes)
    || (source && !readInput(rule.source, { userId }).bytes.equals(source.bytes))) {
    fail('PDF bytes changed during verification.')
  }
  return issuePdfLayoutReceipt({
    userId, sessionId: binding.sessionId || null, executionId: binding.executionId || null,
    output: { path: input.fullPath, sha256: digest(input.bytes), byteLength: input.bytes.length },
    source: source ? { path: source.fullPath, sha256: digest(source.bytes) } : null,
    pages, pageCount: parsed.pageCount,
    sectionLabel: rule.sectionLabel || null, expectedTextSha256: digest(text(rule.expectedText)),
    checks, previews,
  })
}
