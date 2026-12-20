import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SUPPORTED_OPERATIONS = new Set(['merge', 'split', 'rotate', 'watermark', 'overlay_text', 'fill_form'])
const DEFAULT_MAX_INPUT_BYTES = 256 * 1024 * 1024
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024 * 1024
const DEFAULT_MAX_TEXT_PAGES = 200
const DEFAULT_MAX_TEXT_CHARACTERS = 1_000_000
const DEFAULT_MAX_TEXT_ITEMS = 50_000
const DEFAULT_RENDER_DPI = 144
const MIN_RENDER_DPI = 36
const MAX_RENDER_DPI = 300
const MAX_RENDER_PAGES = 100
const MAX_RENDER_DIMENSION = 32_768
const MAX_RENDER_PAGE_PIXELS = 40_000_000
const MAX_RENDER_TOTAL_PIXELS = 200_000_000
const PDFJS_STANDARD_FONT_DATA_URL = `${path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../node_modules/pdfjs-dist/standard_fonts',
)}${path.sep}`

let pdfJsPromise

function pdfError(message, statusCode = 400, code = 'PDF_TOOL_ERROR', details = {}) {
  const error = new Error(message)
  error.statusCode = statusCode
  error.code = code
  Object.assign(error, details)
  return error
}

function positiveIntegerLimit(names, fallback, label = '数值') {
  const configuredName = names.find((name) => process.env[name]?.trim())
  if (!configuredName) return fallback
  const value = Number(process.env[configuredName])
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw pdfError(
      `${configuredName} 必须是正整数${label}`,
      500,
      'PDF_LIMIT_CONFIG_INVALID',
    )
  }
  return value
}

function positiveByteLimit(names, fallback) {
  return positiveIntegerLimit(names, fallback, '字节数')
}

function inputByteLimit() {
  return positiveByteLimit(['PDF_TOOL_MAX_INPUT_BYTES', 'PDF_MAX_INPUT_BYTES'], DEFAULT_MAX_INPUT_BYTES)
}

function outputByteLimit() {
  return positiveByteLimit(['PDF_TOOL_MAX_OUTPUT_BYTES', 'PDF_MAX_OUTPUT_BYTES'], DEFAULT_MAX_OUTPUT_BYTES)
}

function textPageLimit() {
  return positiveIntegerLimit(['PDF_TEXT_MAX_PAGES'], DEFAULT_MAX_TEXT_PAGES, '页数')
}

function textCharacterLimit() {
  return positiveIntegerLimit(['PDF_TEXT_MAX_CHARACTERS'], DEFAULT_MAX_TEXT_CHARACTERS, '字符数')
}

function textItemLimit() {
  return positiveIntegerLimit(['PDF_TEXT_MAX_ITEMS'], DEFAULT_MAX_TEXT_ITEMS, '文本项数')
}

function loadPdfJs() {
  pdfJsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs')
  return pdfJsPromise
}

function parsePageNumber(value, pageCount, label) {
  const page = Number(value)
  if (!Number.isInteger(page) || page < 1 || page > pageCount) {
    throw pdfError(`${label} must be an integer from 1 to ${pageCount}`, 400, 'PDF_PAGE_OUT_OF_RANGE')
  }
  return page
}

function expandRange(range, pageCount, label) {
  let start
  let end
  if (typeof range === 'string') {
    const match = range.trim().match(/^(\d+)\s*(?:-\s*(\d+))?$/u)
    if (!match) throw pdfError(`${label} must look like "2" or "2-5"`, 400, 'PDF_INVALID_RANGE')
    start = parsePageNumber(match[1], pageCount, `${label} start`)
    end = parsePageNumber(match[2] ?? match[1], pageCount, `${label} end`)
  } else if (range && typeof range === 'object' && !Array.isArray(range)) {
    start = parsePageNumber(range.start, pageCount, `${label}.start`)
    end = parsePageNumber(range.end ?? range.start, pageCount, `${label}.end`)
  } else {
    throw pdfError(`${label} must be a range string or {start,end}`, 400, 'PDF_INVALID_RANGE')
  }
  if (start > end) throw pdfError(`${label} start must not exceed end`, 400, 'PDF_INVALID_RANGE')
  return Array.from({ length: end - start + 1 }, (_, index) => start + index)
}

function selectedPages({ pages, ranges }, pageCount, { defaultAll = false, label = 'selection' } = {}) {
  const result = []
  if (pages != null) {
    if (!Array.isArray(pages)) throw pdfError(`${label}.pages must be an array`, 400, 'PDF_INVALID_PAGES')
    pages.forEach((page, index) => result.push(parsePageNumber(page, pageCount, `${label}.pages[${index}]`)))
  }
  if (ranges != null) {
    if (!Array.isArray(ranges)) throw pdfError(`${label}.ranges must be an array`, 400, 'PDF_INVALID_RANGES')
    ranges.forEach((range, index) => result.push(...expandRange(range, pageCount, `${label}.ranges[${index}]`)))
  }
  if (!result.length && defaultAll) {
    return Array.from({ length: pageCount }, (_, index) => index + 1)
  }
  if (!result.length) throw pdfError(`${label} requires pages and/or ranges`, 400, 'PDF_EMPTY_PAGE_SELECTION')
  return [...new Set(result)]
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
  loadPdfJs,
  outputByteLimit,
  parsePageNumber,
  pdfError,
  selectedPages,
  textCharacterLimit,
  textItemLimit,
  textPageLimit,
  inputByteLimit,
}
