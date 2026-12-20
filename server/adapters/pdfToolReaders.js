import { verifyPdfLayout } from './pdfLayoutVerification.js'
import { inspectForm, loadPdf, readPdfInput } from './pdfToolSupport.js'
import { runPdfImageProcess } from './pdfImageProcess.js'

function metadataDate(value) {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null
}

function inspectPage(page, index) {
  const { width, height } = page.getSize()
  return {
    page: index + 1,
    width,
    height,
    rotation: page.getRotation().angle,
  }
}

async function pdfInfo(args, { userId = null } = {}) {
  const input = readPdfInput(args?.path || args?.input, { userId })
  let loaded
  try {
    loaded = await loadPdf(input)
  } catch (error) {
    if (error?.code !== 'PDF_ENCRYPTED') throw error
    return {
      ok: true,
      path: input.path,
      scope: input.scope,
      size: input.size,
      encrypted: true,
      supported: false,
      limitations: ['Encrypted PDFs must be decrypted before inspection or transformation.'],
    }
  }
  const { document } = loaded
  const form = inspectForm(document)
  const limitations = []
  if (form.hasXfa) limitations.push('XFA forms are detected but cannot be read, modified, or preserved by pdf-lib.')
  if (form.signatures.length) limitations.push('Digital signatures cannot be preserved; transformations are rejected.')
  return {
    ok: true,
    path: input.path,
    scope: input.scope,
    size: input.size,
    encrypted: false,
    supported: !form.hasXfa && !form.signatures.length,
    pageCount: document.getPageCount(),
    pages: document.getPages().map(inspectPage),
    metadata: {
      title: document.getTitle() ?? null,
      author: document.getAuthor() ?? null,
      subject: document.getSubject() ?? null,
      keywords: document.getKeywords() ?? null,
      creator: document.getCreator() ?? null,
      producer: document.getProducer() ?? null,
      creationDate: metadataDate(document.getCreationDate()),
      modificationDate: metadataDate(document.getModificationDate()),
    },
    form: {
      interactive: form.fields.length > 0,
      hasXfa: form.hasXfa,
      fields: form.fields,
      signatures: form.signatures,
    },
    limitations,
  }
}

function renderPdfPages(args, { userId = null, signal = null, onRenderPage } = {}) {
  return runPdfImageProcess(() => {
    const { bytes, path, scope } = readPdfInput(args?.input || args?.path, { userId })
    const { pages, format, dpi, title } = args || {}
    return { operation: 'render', bytes, onRenderPage, args: { input: { path, scope }, pages, format, dpi, title } }
  }, signal)
}

function textRequest({ bytes, path, scope }, args) {
  const { pages, ranges, includeItems, include_items } = args || {}
  return { operation: 'text', bytes, args: { input: { path, scope }, pages, ranges, includeItems, include_items } }
}

async function pdfText(args, binding = {}) {
  const { userId = null } = binding
  if (args?.verifyLayout) {
    const pdfLayoutVerification = await verifyPdfLayout(args, binding, {
      readText: (input, run) => run(textRequest(input, { includeItems: true })),
    })
    return {
      ok: true, path: pdfLayoutVerification.output.path,
      pageCount: pdfLayoutVerification.pageCount, pdfLayoutVerification,
    }
  }
  return runPdfImageProcess(() => textRequest(readPdfInput(args?.path || args?.input, { userId }), args), binding.signal)
}

export {
  pdfInfo,
  pdfText,
  renderPdfPages,
}
