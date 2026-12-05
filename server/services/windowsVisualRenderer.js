import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createCanvas } from '@napi-rs/canvas'
import { loadPdfJs, PDFJS_STANDARD_FONT_DATA_URL } from '../adapters/pdfToolSupport.js'
import { sanitizeChildEnv } from '../utils/sensitiveEnv.js'
import { resolveAuthorizedLocalPath } from './localFileAccessService.js'
import { resolveVisionFeedbackMaxBytes } from './loop/heuristics/generatedArtifactExecutor.js'

const execFileAsync = promisify(execFile)

const PPTX_EXPORT_SCRIPT = `
$ErrorActionPreference = 'Stop'
$inputPath = [Environment]::GetEnvironmentVariable('GUGO_RENDER_INPUT', 'Process')
$outPath = [Environment]::GetEnvironmentVariable('GUGO_RENDER_OUT', 'Process')
$pageNo = [int][Environment]::GetEnvironmentVariable('GUGO_RENDER_PAGE', 'Process')
$width = [int][Environment]::GetEnvironmentVariable('GUGO_RENDER_WIDTH', 'Process')
$progId = [Environment]::GetEnvironmentVariable('GUGO_RENDER_PROGID', 'Process')
if ([String]::IsNullOrWhiteSpace($inputPath) -or [String]::IsNullOrWhiteSpace($outPath)) { throw 'Missing render paths' }
$app = New-Object -ComObject $progId
$pres = $null
try {
  $pres = $app.Presentations.Open($inputPath, -1, 0, 0)
  $total = [int]$pres.Slides.Count
  if ($total -lt 1) { throw 'Presentation has no slides' }
  $clamped = [Math]::Max(1, [Math]::Min($pageNo, $total))
  $slide = $pres.Slides.Item($clamped)
  $slideW = [double]$pres.PageSetup.SlideWidth
  $slideH = [double]$pres.PageSetup.SlideHeight
  $height = if ($slideW -gt 0 -and $slideH -gt 0) { [int][Math]::Round($width * ($slideH / $slideW)) } else { [int][Math]::Round($width * 9 / 16) }
  $slide.Export($outPath, 'PNG', $width, $height)
  Write-Output ("GUGO_META:" + $clamped + ":" + $total + ":" + $width + ":" + $height)
} finally {
  if ($pres -ne $null) { try { $pres.Close() } catch {} }
  try { $app.Quit() } catch {}
}
`.trim()

const DOCX_EXPORT_PDF_SCRIPT = `
$ErrorActionPreference = 'Stop'
$inputPath = [Environment]::GetEnvironmentVariable('GUGO_RENDER_INPUT', 'Process')
$pdfPath = [Environment]::GetEnvironmentVariable('GUGO_RENDER_OUT', 'Process')
$progId = [Environment]::GetEnvironmentVariable('GUGO_RENDER_PROGID', 'Process')
if ([String]::IsNullOrWhiteSpace($inputPath) -or [String]::IsNullOrWhiteSpace($pdfPath)) { throw 'Missing render paths' }
$app = New-Object -ComObject $progId
$app.Visible = $false
$doc = $null
try {
  $doc = $app.Documents.Open($inputPath, $false, $true)
  $doc.ExportAsFixedFormat($pdfPath, 17)
} finally {
  if ($doc -ne $null) { try { $doc.Close($false) } catch {} }
  try { $app.Quit() } catch {}
}
`.trim()

const PPTX_SCRIPT_B64 = Buffer.from(PPTX_EXPORT_SCRIPT, 'utf16le').toString('base64')
const DOCX_SCRIPT_B64 = Buffer.from(DOCX_EXPORT_PDF_SCRIPT, 'utf16le').toString('base64')

let cachedCapabilities = null

function windowsPowerShellPath() {
  const root = String(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows').trim()
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

async function findExecutable(candidates) {
  const probe = process.platform === 'win32' ? 'where' : 'which'
  for (const name of candidates) {
    try {
      const { stdout } = await execFileAsync(probe, [name], {
        env: sanitizeChildEnv(),
        timeout: 4000,
        windowsHide: true,
      })
      const first = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean)
      if (first) return first
    } catch { /* try next */ }
  }
  return null
}

async function detectWindowsComProgId(progIds) {
  if (process.platform !== 'win32') return null
  for (const progId of progIds) {
    try {
      await execFileAsync('reg', ['query', `HKCR\\${progId}\\CLSID`], {
        env: sanitizeChildEnv(),
        timeout: 3000,
        windowsHide: true,
      })
      return progId
    } catch { /* try next */ }
  }
  return null
}

function findLocalChromiumSync() {
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  return candidates.find((candidate) => fs.existsSync(candidate)) || null
}

export async function detectVisualRenderers({ refresh = false } = {}) {
  if (cachedCapabilities && !refresh) return cachedCapabilities
  const [libreOfficePath, pdftoppmPath, powerPointProgId, wordProgId, pathBrowser] = await Promise.all([
    findExecutable(['libreoffice', 'soffice']),
    findExecutable(['pdftoppm']),
    detectWindowsComProgId(['PowerPoint.Application', 'KWPP.Application']),
    detectWindowsComProgId(['Word.Application', 'KWPS.Application']),
    findExecutable(['msedge', 'chrome', 'google-chrome', 'chromium']),
  ])
  const chromiumPath = findLocalChromiumSync() || pathBrowser || null
  cachedCapabilities = {
    libreOfficePath,
    pdftoppmPath,
    powerPointProgId,
    wordProgId,
    chromiumPath,
    pdfBuiltin: true,
    pptxAvailable: Boolean(powerPointProgId || libreOfficePath),
    docxAvailable: Boolean(wordProgId || libreOfficePath),
    htmlAvailable: Boolean(chromiumPath),
    pdfAvailable: true,
  }
  return cachedCapabilities
}

export async function renderPdfBytesPageToPng({ bytes, page = 1, dpi = 144, signal = null } = {}) {
  const pdfjs = await loadPdfJs()
  const rawData = Buffer.isBuffer(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
  const loadingTask = pdfjs.getDocument({
    data: rawData,
    disableWorker: true,
    isEvalSupported: false,
    standardFontDataUrl: PDFJS_STANDARD_FONT_DATA_URL,
    useWorkerFetch: false,
  })
  const doc = await loadingTask.promise
  try {
    const totalPages = Math.max(1, Number(doc.numPages) || 1)
    const pageNo = Math.max(1, Math.min(Math.floor(Number(page) || 1), totalPages))
    const pdfPage = await doc.getPage(pageNo)
    try {
      const viewport = pdfPage.getViewport({ scale: Math.max(72, Math.min(200, dpi)) / 72 })
      const width = Math.max(1, Math.ceil(viewport.width))
      const height = Math.max(1, Math.ceil(viewport.height))
      const canvas = createCanvas(width, height)
      const context = canvas.getContext('2d')
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, width, height)
      const task = pdfPage.render({ canvasContext: context, viewport, background: 'rgb(255,255,255)' })
      if (signal) signal.addEventListener('abort', () => task.cancel(), { once: true })
      await task.promise
      const buffer = canvas.toBuffer('image/png')
      return { buffer, page: pageNo, totalPages, width, height, renderer: 'pdfjs-builtin' }
    } finally {
      pdfPage.cleanup()
    }
  } finally {
    await doc.destroy().catch(() => {})
  }
}

async function convertOfficeWithLibreOffice({ inputPath, libreOfficePath, tmpDir, signal }) {
  const profileDir = path.join(tmpDir, 'lo-profile')
  fs.mkdirSync(profileDir, { recursive: true })
  await execFileAsync(libreOfficePath, [
    `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
    '--headless', '--nologo', '--nofirststartwizard',
    '--convert-to', 'pdf', '--outdir', tmpDir, inputPath,
  ], { env: sanitizeChildEnv(), timeout: 60000, maxBuffer: 4 * 1024 * 1024, ...(signal ? { signal } : {}), windowsHide: true })
  const candidate = path.join(tmpDir, `${path.basename(inputPath, path.extname(inputPath))}.pdf`)
  if (fs.existsSync(candidate)) return candidate
  const fallback = fs.readdirSync(tmpDir).find((name) => name.toLowerCase().endsWith('.pdf'))
  if (fallback) return path.join(tmpDir, fallback)
  throw new Error('LibreOffice did not produce a PDF preview source')
}

export async function renderPptxPageToPng({ inputPath, page = 1, width = 1280, signal = null } = {}) {
  const caps = await detectVisualRenderers()
  const safeWidth = Math.max(480, Math.min(1920, Math.floor(Number(width) || 1280)))
  const safePage = Math.max(1, Math.floor(Number(page) || 1))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-vis-pptx-'))
  try {
    if (caps.powerPointProgId) {
      const outPath = path.join(tmpDir, `slide-${safePage}.png`)
      const { stdout } = await execFileAsync(windowsPowerShellPath(), [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', PPTX_SCRIPT_B64,
      ], {
        env: sanitizeChildEnv({
          GUGO_RENDER_INPUT: path.resolve(inputPath),
          GUGO_RENDER_OUT: outPath,
          GUGO_RENDER_PAGE: String(safePage),
          GUGO_RENDER_WIDTH: String(safeWidth),
          GUGO_RENDER_PROGID: caps.powerPointProgId,
        }),
        timeout: 45000,
        shell: false,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      })
      if (!fs.existsSync(outPath)) throw new Error('PowerPoint COM did not produce PNG output')
      const metaMatch = String(stdout || '').match(/GUGO_META:(\d+):(\d+):(\d+):(\d+)/)
      const buffer = fs.readFileSync(outPath)
      return {
        buffer,
        page: metaMatch ? Number(metaMatch[1]) : safePage,
        totalPages: metaMatch ? Number(metaMatch[2]) : safePage,
        width: metaMatch ? Number(metaMatch[3]) : safeWidth,
        height: metaMatch ? Number(metaMatch[4]) : Math.round(safeWidth * 9 / 16),
        renderer: caps.powerPointProgId.toLowerCase().includes('kwpp') ? 'wps-com' : 'powerpoint-com',
      }
    }
    if (caps.libreOfficePath) {
      const pdfPath = await convertOfficeWithLibreOffice({
        inputPath, libreOfficePath: caps.libreOfficePath, tmpDir, signal,
      })
      const rendered = await renderPdfBytesPageToPng({
        bytes: fs.readFileSync(pdfPath), page: safePage, dpi: 144, signal,
      })
      return { ...rendered, renderer: 'libreoffice+pdfjs' }
    }
    const err = new Error('No PPTX renderer available (install PowerPoint, WPS, or LibreOffice)')
    err.statusCode = 503
    throw err
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function renderDocxPageToPng({ inputPath, page = 1, dpi = 144, signal = null } = {}) {
  const caps = await detectVisualRenderers()
  const safePage = Math.max(1, Math.floor(Number(page) || 1))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-vis-docx-'))
  try {
    let pdfPath = null
    let renderer = 'libreoffice+pdfjs'
    if (caps.wordProgId) {
      pdfPath = path.join(tmpDir, 'document.pdf')
      await execFileAsync(windowsPowerShellPath(), [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', DOCX_SCRIPT_B64,
      ], {
        env: sanitizeChildEnv({
          GUGO_RENDER_INPUT: path.resolve(inputPath),
          GUGO_RENDER_OUT: pdfPath,
          GUGO_RENDER_PROGID: caps.wordProgId,
        }),
        timeout: 45000,
        shell: false,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      })
      renderer = caps.wordProgId.toLowerCase().includes('kwps') ? 'wps-word-com+pdfjs' : 'word-com+pdfjs'
    } else if (caps.libreOfficePath) {
      pdfPath = await convertOfficeWithLibreOffice({
        inputPath, libreOfficePath: caps.libreOfficePath, tmpDir, signal,
      })
    } else {
      const err = new Error('No DOCX renderer available (install Word, WPS, or LibreOffice)')
      err.statusCode = 503
      throw err
    }
    if (!pdfPath || !fs.existsSync(pdfPath)) throw new Error('DOCX to PDF conversion produced no file')
    const rendered = await renderPdfBytesPageToPng({
      bytes: fs.readFileSync(pdfPath), page: safePage, dpi, signal,
    })
    return { ...rendered, renderer }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function renderHtmlFileToPng({ inputPath, width = 1280, height = 800, signal = null } = {}) {
  const caps = await detectVisualRenderers()
  if (!caps.chromiumPath) {
    const err = new Error('No local Chromium/Edge browser found for HTML screenshot rendering')
    err.statusCode = 503
    throw err
  }
  const safeW = Math.max(480, Math.min(1920, Math.floor(Number(width) || 1280)))
  const safeH = Math.max(360, Math.min(2400, Math.floor(Number(height) || 800)))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-vis-html-'))
  try {
    const outPath = path.join(tmpDir, 'page.png')
    const userDataDir = path.join(tmpDir, 'profile')
    await execFileAsync(caps.chromiumPath, [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${safeW},${safeH}`,
      '--virtual-time-budget=3000',
      `--screenshot=${outPath}`,
      pathToFileURL(path.resolve(inputPath)).href,
    ], { env: sanitizeChildEnv(), timeout: 30000, shell: false, windowsHide: true, ...(signal ? { signal } : {}) })
    if (!fs.existsSync(outPath)) throw new Error('Headless browser did not produce screenshot output')
    return {
      buffer: fs.readFileSync(outPath),
      page: 1,
      totalPages: 1,
      width: safeW,
      height: safeH,
      renderer: path.basename(caps.chromiumPath).toLowerCase(),
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function resolveVisualTargetPath({ userId, rawPath }) {
  const artifactsRoot = path.resolve(process.cwd(), '.artifacts')
  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(process.cwd(), rawPath)
  const relToArtifacts = path.relative(artifactsRoot, candidate)
  if (relToArtifacts && !relToArtifacts.startsWith('..') && !path.isAbsolute(relToArtifacts) && fs.existsSync(candidate)) {
    return candidate
  }
  const resolved = resolveAuthorizedLocalPath({
    userId,
    rawPath,
    write: false,
    allowMissing: false,
    allowWorkspace: true,
  })
  return resolved.fullPath
}

function buildVisionImagePayload(buffer, mimeType) {
  const maxBytes = resolveVisionFeedbackMaxBytes()
  if (!buffer || buffer.length <= 0 || buffer.length > maxBytes) return null
  return { data: buffer.toString('base64'), mimeType, bytes: buffer.length }
}

export async function inspectVisualArtifact({
  path: rawPath,
  page = 1,
  width = 1280,
  height = 800,
  userId = null,
  signal = null,
} = {}) {
  const inputStr = String(rawPath || '').trim()
  if (!inputStr) {
    const err = new Error('path is required')
    err.statusCode = 400
    throw err
  }
  const fullPath = resolveVisualTargetPath({ userId, rawPath: inputStr })
  const ext = path.extname(fullPath).toLowerCase()
  let rendered
  if (ext === '.pptx' || ext === '.ppt') {
    rendered = await renderPptxPageToPng({ inputPath: fullPath, page, width, signal })
  } else if (ext === '.docx' || ext === '.doc') {
    rendered = await renderDocxPageToPng({ inputPath: fullPath, page, dpi: 144, signal })
  } else if (ext === '.pdf') {
    rendered = await renderPdfBytesPageToPng({ bytes: fs.readFileSync(fullPath), page, dpi: 144, signal })
  } else if (ext === '.html' || ext === '.htm') {
    rendered = await renderHtmlFileToPng({ inputPath: fullPath, width, height, signal })
  } else if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    const buffer = fs.readFileSync(fullPath)
    const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }
    const image = buildVisionImagePayload(buffer, mimeMap[ext])
    return {
      ok: true,
      path: fullPath,
      ext,
      renderer: 'direct-image',
      page: 1,
      totalPages: 1,
      bytes: buffer.length,
      ...(image ? { image } : { imageOmittedReason: 'exceeds_vision_max_bytes' }),
    }
  } else {
    const err = new Error(`Unsupported file format for visual inspection: ${ext || '(none)'}. Supported: .pptx, .docx, .pdf, .html, .png, .jpg`)
    err.statusCode = 400
    throw err
  }

  const image = buildVisionImagePayload(rendered.buffer, 'image/png')
  return {
    ok: true,
    path: fullPath,
    ext,
    renderer: rendered.renderer,
    page: rendered.page,
    totalPages: rendered.totalPages,
    width: rendered.width,
    height: rendered.height,
    bytes: rendered.buffer.length,
    ...(image ? { image } : { imageOmittedReason: 'exceeds_vision_max_bytes' }),
  }
}
