import fs from 'node:fs'
import { Readable } from 'node:stream'
import * as fontkit from 'fontkit'
import {
  PDFDocument,
  PDFName,
  PDFSignature,
  StandardFonts,
} from 'pdf-lib'
import { resolveForFileTool } from './fsShellTools.js'
import {
  SUPPORTED_OPERATIONS,
  DEFAULT_RENDER_DPI,
  MAX_RENDER_DIMENSION,
  MAX_RENDER_DPI,
  MAX_RENDER_PAGE_PIXELS,
  MAX_RENDER_PAGES,
  MAX_RENDER_TOTAL_PIXELS,
  MIN_RENDER_DPI,
  PDFJS_STANDARD_FONT_DATA_URL,
  loadPdfJs,
  outputByteLimit,
  parsePageNumber,
  pdfError,
  selectedPages,
  textCharacterLimit,
  textItemLimit,
  textPageLimit,
  inputByteLimit,
} from './pdfReaderSupport.js'

const CJK_FONT_URL = new URL('../assets/fonts/NotoSansSC-Regular.ttf', import.meta.url)

let cjkFontBytes

// pdf-lib still consumes Fontkit's legacy encodeStream() subset API. Fontkit
// v2 fixed CJK subset output but now exposes encode() instead, so bridge the
// one removed method without disabling glyph subsetting.
const pdfLibFontkit = {
  create(...args) {
    const font = fontkit.create(...args)
    const createSubset = font.createSubset.bind(font)
    font.createSubset = () => {
      const subset = createSubset()
      subset.encodeStream = () => Readable.from([subset.encode()])
      return subset
    }
    return font
  },
}

function throwIfPdfAborted(signal) {
  if (!signal?.aborted) return
  const error = pdfError('PDF operation cancelled', 499, 'ABORT_ERR')
  error.name = 'AbortError'
  error.cancelled = true
  throw error
}

function readCjkFontBytes() {
  if (cjkFontBytes) return cjkFontBytes
  try {
    cjkFontBytes = fs.readFileSync(CJK_FONT_URL)
    return cjkFontBytes
  } catch (cause) {
    throw pdfError(
      '内置中文字体缺失或无法读取，无法绘制中文 PDF 文本。请重新安装完整应用。',
      500,
      'PDF_CJK_FONT_UNAVAILABLE',
      { cause },
    )
  }
}

async function embedUnicodeFont(document) {
  try {
    document.registerFontkit(pdfLibFontkit)
    return await document.embedFont(readCjkFontBytes(), { subset: true })
  } catch (cause) {
    throw pdfError(
      '内置中文字体嵌入失败，无法绘制中文 PDF 文本。',
      500,
      'PDF_CJK_FONT_EMBED_FAILED',
      { cause },
    )
  }
}

async function embedTextFont(document, texts) {
  const standardFont = await document.embedFont(StandardFonts.Helvetica)
  try {
    for (const text of texts) standardFont.encodeText(String(text ?? ''))
    return standardFont
  } catch {
    return embedUnicodeFont(document)
  }
}

function encryptedPdfError(inputPath, cause) {
  return pdfError(
    `Encrypted PDF is not supported: ${inputPath}. Decrypt it with its password before using PDF tools.`,
    422,
    'PDF_ENCRYPTED',
    { path: inputPath, encrypted: true, cause },
  )
}

function isEncryptedPdfError(error) {
  return error?.name === 'EncryptedPDFError'
    || /encrypted pdf/i.test(String(error?.message || ''))
}

function requireString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw pdfError(`${name} is required`, 400, 'PDF_INVALID_ARGUMENT')
  }
  return value.trim()
}

function readPdfInput(rawPath, { userId = null } = {}) {
  const requestedPath = requireString(rawPath, 'input path')
  const resolved = resolveForFileTool(requestedPath, { userId })
  let stat
  try {
    stat = fs.statSync(resolved.fullPath)
  } catch (cause) {
    throw pdfError(`Unable to read PDF: ${resolved.displayPath}`, 404, 'PDF_INPUT_NOT_FOUND', { cause })
  }
  if (!stat.isFile()) {
    throw pdfError(`PDF input is not a file: ${resolved.displayPath}`, 400, 'PDF_INPUT_NOT_FILE')
  }
  const maxBytes = inputByteLimit()
  if (stat.size > maxBytes) {
    throw pdfError(
      `PDF input is too large (${stat.size} bytes; limit ${maxBytes}): ${resolved.displayPath}`,
      413,
      'PDF_INPUT_TOO_LARGE',
      { size: stat.size, maxBytes, path: resolved.displayPath },
    )
  }
  const bytes = fs.readFileSync(resolved.fullPath)
  return {
    bytes,
    size: stat.size,
    fullPath: resolved.fullPath,
    path: resolved.displayPath,
    scope: resolved.source,
  }
}

async function loadPdf(input) {
  try {
    const document = await PDFDocument.load(input.bytes, { updateMetadata: false })
    return { ...input, document }
  } catch (cause) {
    if (isEncryptedPdfError(cause)) throw encryptedPdfError(input.path, cause)
    throw pdfError(
      `Invalid or unsupported PDF: ${input.path}. ${cause?.message || 'Unable to parse the document.'}`,
      422,
      'PDF_INVALID',
      { path: input.path, cause },
    )
  }
}

function hasXfa(document) {
  const acroForm = document.catalog.getAcroForm()
  return Boolean(acroForm?.dict?.has(PDFName.of('XFA')))
}

function inspectForm(document, { includeFields = true } = {}) {
  const xfa = hasXfa(document)
  if (xfa) {
    return { hasXfa: true, fields: [], signatures: [] }
  }
  const acroForm = document.catalog.getAcroForm()
  if (!acroForm) return { hasXfa: false, fields: [], signatures: [] }
  let fields
  try {
    fields = document.getForm().getFields()
  } catch (cause) {
    throw pdfError(
      `Unable to inspect AcroForm fields: ${cause?.message || 'unsupported form structure'}`,
      422,
      'PDF_FORM_UNSUPPORTED',
      { cause },
    )
  }
  const signatures = fields
    .filter((field) => field instanceof PDFSignature || field?.constructor?.name === 'PDFSignature')
    .map((field) => field.getName())
  return {
    hasXfa: false,
    fields: includeFields
      ? fields.map((field) => ({ name: field.getName(), type: field.constructor?.name || 'PDFField' }))
      : fields,
    signatures,
  }
}

function assertTransformable(document, inputPath, { allowForms = true } = {}) {
  const form = inspectForm(document, { includeFields: false })
  if (form.hasXfa) {
    throw pdfError(
      `XFA PDFs cannot be transformed safely: ${inputPath}. pdf-lib cannot read, modify, or preserve XFA forms.`,
      422,
      'PDF_XFA_UNSUPPORTED',
      { path: inputPath, hasXfa: true },
    )
  }
  if (form.signatures.length) {
    throw pdfError(
      `Digitally signed PDFs cannot be transformed safely: ${inputPath}. Any rewrite would invalidate the signature.`,
      422,
      'PDF_SIGNATURE_UNSUPPORTED',
      { path: inputPath, signatures: form.signatures },
    )
  }
  if (!allowForms && form.fields.length) {
    throw pdfError(
      `This operation cannot preserve interactive AcroForm fields in ${inputPath}. Fill and flatten the form first, or use rotate/watermark/fill_form.`,
      422,
      'PDF_FORM_COPY_UNSUPPORTED',
      { path: inputPath, fields: form.fields.map((field) => field.getName()) },
    )
  }
  return form
}

function resolveOutput(rawPath, { userId = null, overwrite = false } = {}) {
  const requestedPath = requireString(rawPath, 'output path')
  const resolved = resolveForFileTool(requestedPath, { userId, write: true, allowMissing: true })
  if (fs.existsSync(resolved.fullPath)) {
    const stat = fs.statSync(resolved.fullPath)
    if (!stat.isFile()) {
      throw pdfError(`PDF output is not a file path: ${resolved.displayPath}`, 400, 'PDF_OUTPUT_NOT_FILE')
    }
    if (!overwrite) {
      throw pdfError(
        `Output already exists: ${resolved.displayPath}. Set overwrite=true to replace it.`,
        409,
        'PDF_OUTPUT_EXISTS',
        { path: resolved.displayPath },
      )
    }
  }
  return {
    fullPath: resolved.fullPath,
    path: resolved.displayPath,
    scope: resolved.source,
  }
}

function normalizeSplitOutputs(args, pageCount) {
  let rawOutputs = args.outputs
  if (rawOutputs == null) {
    const rangedOutputs = Array.isArray(args.ranges)
      ? args.ranges.filter((range) => range && typeof range === 'object' && (range.output || range.path))
      : []
    if (rangedOutputs.length && rangedOutputs.length === args.ranges.length) {
      rawOutputs = rangedOutputs.map((range) => ({
        path: range.path || range.output,
        ranges: [{ start: range.start, end: range.end }],
      }))
    } else if (args.output) {
      rawOutputs = [{ path: args.output, pages: args.pages, ranges: args.ranges }]
    }
  }
  if (!Array.isArray(rawOutputs) || !rawOutputs.length) {
    throw pdfError('split requires outputs (or one output with pages/ranges)', 400, 'PDF_SPLIT_OUTPUTS_REQUIRED')
  }
  return rawOutputs.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw pdfError(`outputs[${index}] must be an object`, 400, 'PDF_INVALID_ARGUMENT')
    }
    return {
      path: entry.path || entry.output,
      pages: selectedPages(entry, pageCount, { label: `outputs[${index}]` }),
    }
  })
}

export {
  DEFAULT_RENDER_DPI,
  MAX_RENDER_DIMENSION,
  MAX_RENDER_DPI,
  MAX_RENDER_PAGE_PIXELS,
  MAX_RENDER_PAGES,
  MAX_RENDER_TOTAL_PIXELS,
  MIN_RENDER_DPI,
  PDFJS_STANDARD_FONT_DATA_URL,
  SUPPORTED_OPERATIONS,
  assertTransformable,
  embedTextFont,
  inspectForm,
  loadPdf,
  loadPdfJs,
  normalizeSplitOutputs,
  outputByteLimit,
  parsePageNumber,
  pdfError,
  readPdfInput,
  requireString,
  resolveOutput,
  selectedPages,
  textCharacterLimit,
  textItemLimit,
  textPageLimit,
  throwIfPdfAborted,
}
