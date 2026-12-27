import { readPreviewBytes } from './previewBytes.js'
import { isBinaryChangePath } from './currentFileContent.js'
import { assertPptxPreviewPackage, readPptxFilePreview } from './pptxFilePreview.js'
import { PPTX_PREVIEW_BYTE_LIMITS, readPptxXmlText, readPptxZipPart } from './pptxPreviewArchive.js'

const TEXT_PREVIEW_LIMIT = 4 * 1024 * 1024
const OFFICE_PREVIEW_LIMIT = 64 * 1024 * 1024

const IMAGE_EXTENSIONS = new Set(['png', 'apng', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico'])
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'm4a', 'm4b', 'aac', 'ogg', 'oga', 'flac', 'opus'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv'])
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdx', 'mdown', 'mkd'])
const CODE_EXTENSIONS = new Set([
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'css', 'scss', 'less', 'py', 'java', 'c', 'cc', 'cpp', 'h', 'hpp',
  'go', 'rs', 'rb', 'php', 'swift', 'kt', 'kts', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'sql', 'vue', 'svelte',
  'yaml', 'yml', 'toml', 'ini', 'env', 'conf', 'log', 'bat', 'cmd', 'gradle', 'properties', 'cs', 'lua', 'r',
  'dart', 'scala', 'graphql', 'proto', 'dockerfile', 'makefile', 'ipynb',
  'jsonc', 'jsonl', 'ndjson', 'gemfile', 'rakefile', 'mts', 'cts', 'hxx', 'cxx', 'psm1', 'psd1', 'jsxinc',
  'gitignore', 'gitattributes', 'editorconfig', 'glsl', 'wgsl', 'tex', 'diff', 'patch',
])
const TEXT_EXTENSIONS = new Set(['txt', 'rtf', 'srt', 'vtt', 'text', ...CODE_EXTENSIONS])

export function directFileExtension(file = {}) {
  const filename = String(file.filename || file.title || '')
  if (/^(?:dockerfile|makefile|gemfile|rakefile)$/i.test(filename)) return filename.toLowerCase()
  if (/^(?:readme|license|changelog|notice)$/i.test(filename)) return 'txt'
  const match = filename.toLowerCase().match(/\.([a-z0-9]{1,12})$/)
  if (match?.[1]) return match[1]
  const declaredType = String(file.mimeType || file.type || '').trim().toLowerCase()
  return /^[a-z0-9]{1,12}$/.test(declaredType) ? declaredType : ''
}

function extensionKind(extension) {
  if (extension === 'pdf') return 'pdf'
  if (IMAGE_EXTENSIONS.has(extension)) return 'image'
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio'
  if (VIDEO_EXTENSIONS.has(extension)) return 'video'
  if (['docx', 'docm', 'dotx', 'dotm'].includes(extension)) return 'docx'
  if (['xlsx', 'xls', 'xlsm', 'xlsb', 'xltx', 'xltm', 'ods'].includes(extension)) return 'xlsx'
  if (['pptx', 'pptm', 'ppsx', 'ppsm', 'potx'].includes(extension)) return 'pptx'
  if (['html', 'htm'].includes(extension)) return 'html'
  if (MARKDOWN_EXTENSIONS.has(extension)) return 'markdown'
  if (extension === 'json' || extension === 'xml') return extension
  if (extension === 'csv' || extension === 'tsv') return 'csv'
  if (CODE_EXTENSIONS.has(extension)) return 'code'
  if (TEXT_EXTENSIONS.has(extension)) return 'text'
  if (isBinaryChangePath('file.' + extension)) return 'unsupported'
}

export function classifyDirectFile(file = {}) {
  const kind = extensionKind(directFileExtension(file))
  const mime = String(file.mimeType || file.type || '').split(';', 1)[0].trim().toLowerCase()
  // Bare README-like names have no explicit extension: honor their
  // declared Markdown type without losing the plain-text fallback.
  const bareText = /^(?:readme|license|changelog|notice)$/i.test(String(file.filename || file.title || ''))
  if (kind && !(bareText && mime.includes('markdown'))) return kind
  if (mime === 'application/pdf') return 'pdf'
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('video/')) return 'video'
  if (mime.includes('wordprocessingml')) return 'docx'
  if (mime.includes('spreadsheet') || mime.includes('excel')) return 'xlsx'
  if (mime.includes('presentationml')) return 'pptx'
  if (mime.includes('text/html')) return 'html'
  if (mime.includes('markdown')) return 'markdown'
  if (mime.includes('json')) return 'json'
  if (mime.includes('xml')) return 'xml'
  if (mime.includes('csv') || mime.includes('tab-separated')) return 'csv'
  if (mime.startsWith('text/')) return 'text'
  return 'unsupported'
}

export function withArtifactPreviewMode(value = '') {
  const url = String(value || '')
  if (!url) return ''
  if (/^(?:data|blob):/i.test(url)) return url
  try {
    const baseOrigin = globalThis.location?.origin
      || globalThis.window?.location?.origin
      || 'http://localhost'
    const parsed = new URL(url, baseOrigin)
    parsed.searchParams.set('preview', '1')
    if (/^[a-z][a-z\d+.-]*:/i.test(url)) return parsed.href
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    const hashIndex = url.indexOf('#')
    const hash = hashIndex >= 0 ? url.slice(hashIndex) : ''
    const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url
    const separator = base.includes('?') ? '&' : '?'
    return `${base}${separator}preview=1${hash}`
  }
}

function xmlUnescape(value = '') {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, number) => String.fromCodePoint(Number(number)))
    .replace(/&#x([0-9a-f]+);/gi, (_, number) => String.fromCodePoint(parseInt(number, 16)))
    .replace(/&amp;/g, '&')
}

function collectXmlText(xml, tagName) {
  const text = []
  const expression = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'g')
  let match
  while ((match = expression.exec(xml)) !== null) text.push(xmlUnescape(match[1]))
  return text.join('')
}

async function loadZip(input) {
  const module = await import('jszip')
  const JSZip = module.default || module
  return JSZip.loadAsync(input)
}

async function assertWorkspaceOfficeArchive(input) {
  const bytes = new Uint8Array(input)
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return // legacy XLS is not ZIP
  const zip = await loadZip(input)
  const entries = Object.values(zip.files).filter(entry => !entry.dir)
  if (entries.length > 2_000) throw new Error('Office package exceeds the preview limit')
  const budget = { bytes: 0, limit: 128 * 1024 * 1024 }
  try {
    for (const entry of entries) await readPptxZipPart(entry, { limit: 32 * 1024 * 1024, budget, label: 'Office package' })
  } catch {
    throw new Error('Office package could not be safely expanded within the preview limit')
  }
}

export async function parseDocxPreview(input, filename = 'document.docx') {
  const zip = await loadZip(input)
  const document = zip.file('word/document.xml')
  if (!document) throw new Error('Invalid DOCX: word/document.xml is missing')
  const xml = await document.async('string')
  const blocks = []
  const paragraphs = xml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || []
  for (const paragraph of paragraphs) {
    const normalized = paragraph
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    const text = collectXmlText(normalized, 'w:t').trim()
    if (!text) continue
    const style = paragraph.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i)?.[1] || ''
    const heading = /^(?:title|heading\s*[1-6]|heading[1-6])$/i.test(style)
    blocks.push({ type: heading ? 'heading' : /<w:numPr\b/i.test(paragraph) ? 'bullet' : 'paragraph', text, style })
  }
  const fallbackTitle = String(filename).replace(/\.do[ct][xm]$/i, '') || 'Document'
  let title = fallbackTitle
  if (blocks[0]?.type === 'heading' && /^(?:title|heading\s*1|heading1)$/i.test(blocks[0].style)) {
    title = blocks.shift().text
  }
  return { title, blocks: blocks.map(({ type, text }) => ({ type, text })) }
}

export async function parsePptxPreview(input, filename = 'presentation.pptx') {
  const zip = await loadZip(input)
  assertPptxPreviewPackage(zip)
  const original = await readPptxFilePreview(zip)
  const names = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((left, right) => Number(left.match(/slide(\d+)/i)?.[1]) - Number(right.match(/slide(\d+)/i)?.[1]))
  if (!names.length) throw new Error('Invalid PPTX: no slides were found')
  if (names.length > 200) throw new Error('PPTX slide count exceeds the preview limit')
  const slides = original?.slides || []
  const xmlBudget = { bytes: 0, limit: PPTX_PREVIEW_BYTE_LIMITS.xmlTotal }
  for (const name of original ? [] : names) {
    const xml = await readPptxXmlText(zip.files[name], xmlBudget)
    const paragraphs = xml.match(/<a:p\b[\s\S]*?<\/a:p>/g) || []
    const lines = paragraphs.map((paragraph) => collectXmlText(paragraph, 'a:t').trim()).filter(Boolean)
    slides.push({ title: lines[0] || `Slide ${slides.length + 1}`, lines: lines.slice(1), layout: null })
  }
  const title = String(filename).replace(/\.p(?:pt|ps|ot)[xm]?$/i, '') || slides[0]?.title || 'Presentation'
  const content = slides.map((slide, index) => [
    index === 0 ? `# ${title}` : `## ${slide.title}`,
    index === 0 && slide.title !== title ? `## ${slide.title}` : '',
    ...slide.lines.map((line) => `- ${line}`),
  ].filter(Boolean).join('\n\n')).join('\n\n---\n\n')
  return { title, slides, content, width: original?.width, height: original?.height }
}

export async function parseXlsxPreview(input, signal) {
  signal?.throwIfAborted()
  if (typeof Worker === 'undefined') {
    const { readWorkbookPreview } = await import('./workbookPreviewData.js')
    return readWorkbookPreview(input)
  }
  const worker = new Worker(new URL('./workbookPreview.worker.js', import.meta.url), { type: 'module' })
  let timeout
  let abort
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal?.addEventListener('abort', abort, { once: true })
      timeout = setTimeout(() => reject(new Error('Workbook preview timed out')), 15000)
      worker.onerror = event => reject(new Error(event.message || 'Workbook preview failed'))
      worker.onmessage = ({ data }) => {
        if (data.error) reject(new Error(data.error))
        else resolve(data.preview)
      }
      worker.postMessage(input)
    })
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
    worker.terminate()
  }
}

function delimitedTable(text, delimiter) {
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  let truncated = false
  const input = String(text || '')
  const finishCell = () => {
    if (row.length < 100) row.push(cell)
    else truncated = true
    cell = ''
  }
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]
    if (char === '"') {
      if (quoted && input[index + 1] === '"') { cell += '"'; index += 1 }
      else quoted = !quoted
    } else if (char === delimiter && !quoted) {
      finishCell()
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && input[index + 1] === '\n') index += 1
      finishCell()
      rows.push(row)
      row = []
      if (rows.length === 2_000) {
        if (index + 1 < input.length) truncated = true
        break
      }
    } else if (row.length < 100) cell += char
    else truncated = true
  }
  if (cell || row.length) {
    finishCell()
    rows.push(row)
  }
  return { rows, truncated }
}

export function parseDelimitedPreview(text, delimiter = ',') {
  return delimitedTable(text, delimiter).rows
}

function fileTooLarge() {
  return Object.assign(new Error('File is too large to preview safely'), { code: 'PREVIEW_TOO_LARGE' })
}

export function decodePreviewText(bytes) {
  const data = new Uint8Array(bytes)
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data)
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    // Windows text and spreadsheet exports commonly use GBK without a BOM.
    return new TextDecoder('gb18030').decode(data)
  }
}

export async function loadDirectFilePreview({ file = {}, url = '', signal, fetchImpl = fetch } = {}) {
  const kind = classifyDirectFile(file)
  if (['pdf', 'image', 'audio', 'video', 'unsupported'].includes(kind)) return { kind, url }
  const response = await fetchImpl(url, { credentials: 'same-origin', cache: 'no-store', signal })
  if (!response.ok) throw new Error(`Could not load file preview (${response.status})`)
  const office = ['docx', 'xlsx', 'pptx'].includes(kind)
  const bytes = await readPreviewBytes(response, office ? OFFICE_PREVIEW_LIMIT : TEXT_PREVIEW_LIMIT, fileTooLarge, signal)
  const buffer = bytes.buffer
  if (file.workspaceFile && ['docx', 'xlsx'].includes(kind)) await assertWorkspaceOfficeArchive(buffer)
  if (kind === 'docx') return { kind, ...(await parseDocxPreview(buffer, file.filename || file.title)), bytes: buffer }
  if (kind === 'xlsx') return { kind, ...(await parseXlsxPreview(buffer, signal)) }
  if (kind === 'pptx') return { kind, ...(await parsePptxPreview(buffer, file.filename || file.title)) }
  let text = decodePreviewText(buffer)
  if (kind === 'json') {
    try { text = JSON.stringify(JSON.parse(text), null, 2) } catch { /* show the original invalid JSON */ }
  }
  if (kind === 'csv') {
    const separator = /^sep=([,;\t|])\r?\n/i.exec(text)
    const header = text.split(/\r?\n/, 1)[0].replace(/"(?:[^"]|"")*"/g, '')
    let delimiter = directFileExtension(file) === 'tsv' ? '\t' : ','
    if (separator) delimiter = separator[1]
    else if (delimiter === ',' && !header.includes(',')) {
      if (header.includes('\t')) delimiter = '\t'
      else if (header.includes(';')) delimiter = ';'
    }
    return { kind, text, ...delimitedTable(text.slice(separator?.[0].length || 0), delimiter) }
  }
  return { kind, text, html: kind === 'html' ? text : undefined }
}
