/**
 * Artifact generation compatibility facade.
 *
 * Format encoders, delivery, atomic generated-file writes, and local-file
 * publication are delegated to focused host-owned services.
 */

import crypto from 'node:crypto'
import { resolveHtmlArtifactSource } from './htmlArtifactFormat.js'
import { prepareOfficeArtifactImages } from './officeArtifactImages.js'
import { buildDocxArtifactBuffer } from './docxArtifactFormat.js'
import { buildPptxArtifactBuffer } from './pptxArtifactFormat.js'
import { buildXlsxArtifactBuffer } from './xlsxArtifactFormat.js'
import { snapshotXlsxSheets } from './xlsxArtifactContract.js'
import { writeGeneratedArtifactAtomically } from './artifactAtomicWriter.js'
import { artifactNameExists } from './artifactLocalPublicationPaths.js'
import { markSideEffectOutcomeKnownFailed } from './sideEffectFailureMarker.js'
import {
  ensureArtifactDir,
  hasWindowsReservedDeviceBasename,
  replaceUnsafeFilenameCharacters,
} from './artifactStorage.js'

export {
  MAX_HTML_ARTIFACT_BYTES,
  validateHtmlArtifactSource,
} from './htmlArtifactFormat.js'

export {
  createLocalFileArtifact,
  createLocalFileArtifactAsync,
} from './artifactLocalPublication.js'

const ARTIFACT_FALLBACK_NAMES = Object.freeze({
  pptx: 'presentation',
  docx: 'document',
  xlsx: 'spreadsheet',
  pdf: 'document',
  html: 'webpage',
  png: 'image',
  jpg: 'image',
  webp: 'image',
})

function cleanArtifactTitle(title, ext) {
  const fallback = ARTIFACT_FALLBACK_NAMES[ext] || 'artifact'
  let value = String(title || fallback)
    .normalize('NFKC')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\b(?:tool[_ -]?call|create_(?:pptx|docx|xlsx))\b[\s\S]*$/i, ' ')
    .replace(new RegExp(`\\.${ext}$`, 'i'), '')
    .replace(/^(?:请|請|帮我|幫我|请帮我|請幫我|please\s+)?(?:生成|產生|创建|建立|制作|製作|导出|匯出|create|generate|export)(?:一份|一个|一個|a|an)?\s*/i, '')
    .replace(/^(?:基于|基於|根据|根據)(?:已获取的|已取得的|上述|以上)?\s*/i, '')
    .replace(/(?:现在|現在|并|並|然后|然後)?\s*(?:生成|產生|创建|建立|制作|製作|导出|匯出|create|generate|export)(?:一份|一个|一個)?\s*(?:PPTX?|Word|DOCX?|Excel|XLSX?|文档|文件|文檔|檔案|演示文稿|簡報|表格)?\s*$/i, '')
  value = replaceUnsafeFilenameCharacters(value)
    .replace(/[，。；：！？、,;:!]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\s_-]+|[.\s_-]+$/g, '')

  value = Array.from(value || fallback).slice(0, 64).join('').replace(/[.\s_-]+$/g, '') || fallback
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value)) value = `file-${value}`
  return value
}

export function buildArtifactFilename(title, extension) {
  const ext = String(extension || '').replace(/^\./, '').toLowerCase()
  if (!/^[a-z0-9]{1,12}$/.test(ext)) throw new Error('invalid artifact extension')
  const filename = `${cleanArtifactTitle(title, ext)}.${ext}`
  return hasWindowsReservedDeviceBasename(filename) ? `file-${filename}` : filename
}

function writeNewArtifact(title, ext, contents, encoding = null, previewUserId = null) {
  const id = crypto.randomBytes(8).toString('hex')
  const preferred = buildArtifactFilename(title, ext)
  const { filename, fullPath } = writeGeneratedArtifactAtomically({
    artifactDirectory: ensureArtifactDir(),
    preferredFilename: preferred,
    contents,
    encoding,
    previewUserId,
    filenameExists: artifactNameExists,
  })
  return {
    id,
    filename,
    fullPath,
    url: `/api/artifacts/${encodeURIComponent(filename)}`,
  }
}

export function createImageArtifact({
  title = 'generated-image',
  buffer,
  mimeType = 'image/png',
} = {}) {
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png'
  const bytes = Buffer.from(buffer || [])
  if (!bytes.length) throw new Error('image buffer is empty')
  const artifactPath = writeNewArtifact(title, extension, bytes)
  return {
    ...artifactPath,
    type: 'image',
    title: String(title || 'generated-image').slice(0, 200),
  }
}

export function createHtmlArtifact({ title = 'Webpage', html, files, assetIds = [] } = {}) {
  const source = resolveHtmlArtifactSource({ html, files, assetIds })
  const artifactPath = writeNewArtifact(title, 'html', source, 'utf8')
  return {
    ...artifactPath,
    type: 'html',
    title: String(title || 'Webpage').slice(0, 200),
    byteLength: Buffer.byteLength(source, 'utf8'),
  }
}

async function runBeforeArtifactWrite(work) {
  try {
    return await work()
  } catch (error) {
    // Input preparation and in-memory encoding have not published any output.
    // Keep the actual file writer outside this proof boundary: a write error
    // can leave an output whose result still requires conservative recovery.
    throw markSideEffectOutcomeKnownFailed(error, {
      code: error?.code,
      message: error?.message,
      retryable: error?.retryable === true,
    })
  }
}

export async function createPptx({
  title = 'Presentation',
  subtitle = '',
  theme: themeName,
  design,
  brand = '',
  slides = [],
  images = [],
  userId = null,
  generatedAt = null,
} = {}) {
  const { officeImages, encoded } = await runBeforeArtifactWrite(async () => {
    if (!Array.isArray(slides) || slides.length === 0) {
      throw new Error('slides 不能为空')
    }
    const preparedImages = await prepareOfficeArtifactImages(images, { userId })
    if (preparedImages.some((image) => image.targetIndex && image.targetIndex > slides.length)) {
      throw new Error(`image target_index exceeds the ${slides.length}-slide deck`)
    }
    const resolvedGeneratedAt = generatedAt == null ? new Date().toISOString() : generatedAt
    const built = await buildPptxArtifactBuffer({
      title,
      subtitle,
      theme: themeName,
      design,
      brand,
      slides,
      preparedImages,
      generatedAt: resolvedGeneratedAt,
    })
    return { officeImages: preparedImages, encoded: built }
  })
  const {
    buffer,
    themeName: resolvedThemeName,
    generatedAt: receiptGeneratedAt,
    fontInjection,
  } = encoded
  const artifactPath = writeNewArtifact(title, 'pptx', buffer, null, userId)
  return {
    ...artifactPath,
    type: 'pptx',
    title,
    slideCount: slides.length,
    imageCount: officeImages.length,
    byteLength: buffer.length,
    themeName: resolvedThemeName,
    generatedAt: receiptGeneratedAt,
    fontInjection,
  }
}

export async function createDocx({
  title = 'Document',
  paragraphs = [],
  images = [],
  userId = null,
} = {}) {
  const { officeImages, buffer } = await runBeforeArtifactWrite(async () => {
    if (!Array.isArray(paragraphs) || paragraphs.length === 0) {
      throw new Error('paragraphs 不能为空')
    }
    const preparedImages = await prepareOfficeArtifactImages(images, { userId })
    if (preparedImages.some((image) => image.targetIndex && image.targetIndex > paragraphs.length)) {
      throw new Error(`image target_index exceeds the ${paragraphs.length}-paragraph document`)
    }
    const builtBuffer = await buildDocxArtifactBuffer({
      title,
      paragraphs,
      preparedImages,
    })
    return { officeImages: preparedImages, buffer: builtBuffer }
  })
  const artifactPath = writeNewArtifact(title, 'docx', buffer, null, userId)
  return {
    ...artifactPath,
    type: 'docx',
    title,
    paragraphCount: paragraphs.length,
    imageCount: officeImages.length,
    byteLength: buffer.length,
  }
}

export async function createPdf({
  title = 'Document',
  blocks = [],
  images = [],
  userId = null,
} = {}) {
  const { pdfInput, officeImages, buffer, pageCount } = await runBeforeArtifactWrite(async () => {
    const { buildPdfArtifactBuffer, normalizePdfArtifactInput } = await import('./pdfArtifactFormat.js')
    const normalizedInput = normalizePdfArtifactInput({ title, blocks })
    const preparedImages = await prepareOfficeArtifactImages(images, { userId })
    const built = await buildPdfArtifactBuffer({
      ...normalizedInput,
      preparedImages,
    })
    return {
      pdfInput: normalizedInput,
      officeImages: preparedImages,
      buffer: built.buffer,
      pageCount: built.pageCount,
    }
  })
  const artifactPath = writeNewArtifact(pdfInput.normalizedTitle, 'pdf', buffer, null, userId)
  return {
    ...artifactPath,
    type: 'pdf',
    title: pdfInput.normalizedTitle,
    pageCount,
    imageCount: officeImages.length,
    byteLength: buffer.length,
  }
}

export async function createXlsx({
  title = 'Spreadsheet',
  sheets = [],
  images = [],
  userId = null,
} = {}) {
  const { validSheets, officeImages, buffer } = await runBeforeArtifactWrite(async () => {
    const validSheets = snapshotXlsxSheets(sheets)
    const officeImages = await prepareOfficeArtifactImages(images, { userId })
    if (officeImages.some((image) => image.targetIndex && image.targetIndex > validSheets.length)) {
      throw new Error(`image target_index exceeds the ${validSheets.length}-sheet workbook`)
    }
    const builtBuffer = await buildXlsxArtifactBuffer({
      sheets: validSheets,
      preparedImages: officeImages,
    })
    return { validSheets, officeImages, buffer: builtBuffer }
  })
  const artifactPath = writeNewArtifact(title, 'xlsx', buffer, null, userId)
  const totalRows = validSheets.reduce((sum, sheet) => sum + sheet.rows.length, 0)
  return {
    ...artifactPath,
    type: 'xlsx',
    title,
    sheetCount: validSheets.length,
    rowCount: totalRows,
    imageCount: officeImages.length,
    byteLength: buffer.length,
  }
}

export {
  getArtifactPreviewRendererStatus,
  handleArtifactDownload,
  renderArtifactPreviewPng,
} from './artifactDelivery.js'
export { getArtifactDir } from './artifactStorage.js'
