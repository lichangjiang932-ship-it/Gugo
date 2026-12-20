import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sanitizeChildEnv } from '../utils/sensitiveEnv.js'

const HTML_RENDER_TIMEOUT_MS = 30_000
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex')
const EDGE_BREAKPOINT = 0x80000003

export function htmlRenderError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, retryable: false, ...details })
}

function canceledError() {
  return htmlRenderError('ABORT_ERR', 'HTML rendering was canceled.', { name: 'AbortError' })
}

export function checkHtmlRenderCancellation(signal) {
  if (signal?.aborted) throw canceledError()
}

// Never forward browser logs, page text or local paths to tool diagnostics.
export function assertHtmlRenderConsole(stderr) {
  const match = /:CONSOLE:(\d{1,8})\]\s*"Uncaught(?: \(in promise\))?(?: (TypeError|ReferenceError|RangeError|SyntaxError|Error))?\b/.exec(String(stderr || ''))
  if (match) {
    const description = (match[2] || 'script exception') + ' at line ' + match[1]
    throw htmlRenderError('HTML_RENDER_SCRIPT_ERROR', 'Chromium: uncaught ' + description + '. Check element IDs and script initialization.')
  }
}

function sanitizedBrowserName(chromiumPath) {
  const name = path.win32.basename(chromiumPath).toLowerCase()
  return /^(?:msedge|microsoft edge|chrome|google[ -]chrome(?:-stable)?|chromium(?:-browser)?)(?:\.exe)?$/u.test(name)
    ? name : 'Chromium'
}

function htmlBrowserError(error, chromiumPath, outputPresent, signal) {
  if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    return canceledError()
  }
  const browser = sanitizedBrowserName(chromiumPath)
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return htmlRenderError('HTML_RENDER_BROWSER_OUTPUT_LIMIT', browser + ' exceeded the browser diagnostic output limit.')
  }
  // execFile kills the child on timeout (overflow and explicit abort were handled above).
  if (error?.killed === true) {
    return htmlRenderError('HTML_RENDER_BROWSER_TIMEOUT', browser + ' did not finish rendering within 30 seconds.')
  }
  if (['ENOENT', 'EACCES', 'EPERM'].includes(error?.code)) {
    const detail = error.code === 'ENOENT' ? 'not found' : 'launch not permitted'
    return htmlRenderError('HTML_RENDER_BROWSER_UNAVAILABLE', browser + ' could not start (' + detail + ').', { statusCode: 503 })
  }
  const exitCode = Number.isSafeInteger(error?.code) ? ' (exit code ' + error.code + ')' : ''
  const note = outputPresent ? ' A screenshot file was written, but was not accepted.' : ''
  return htmlRenderError('HTML_RENDER_BROWSER_EXIT', browser + ' exited before rendering completed' + exitCode + '.' + note)
}

// Edge can hit STATUS_BREAKPOINT after its headless command has already
// completed. A file alone is insufficient: require Edge's own completion
// line for this unique output, then validate the actual bytes below.
function isEdgeBreakpoint(error, chromiumPath) {
  if (path.win32.basename(chromiumPath).toLowerCase() !== 'msedge.exe' || error.signal) return false
  return error.code === EDGE_BREAKPOINT || error.code === EDGE_BREAKPOINT - 2 ** 32
}

async function readHtmlScreenshot(outPath) {
  try {
    return await fs.promises.readFile(outPath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw htmlRenderError('HTML_RENDER_OUTPUT_MISSING', 'Headless browser completed without writing a screenshot.')
    }
    throw htmlRenderError('HTML_RENDER_OUTPUT_UNREADABLE', 'Headless browser output could not be read.')
  }
}

async function validateHtmlScreenshot(buffer, width, height) {
  const invalid = htmlRenderError('HTML_RENDER_OUTPUT_INVALID', 'Headless browser output was not a PNG screenshot of the requested size.')
  if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) || !buffer.subarray(-PNG_END.length).equals(PNG_END)) {
    throw invalid
  }
  // Metadata alone accepts corrupt IDAT data. Decode with a viewport-sized pixel limit.
  const { default: sharp } = await import('sharp')
  let image
  try {
    image = await sharp(buffer, { limitInputPixels: width * height }).raw().toBuffer({ resolveWithObject: true })
  } catch {
    throw invalid
  }
  if (image.info.width !== width || image.info.height !== height) throw invalid
}

async function createHtmlRenderScratch() {
  try {
    return await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gugo-vis-html-'))
  } catch {
    throw htmlRenderError('HTML_RENDER_SCRATCH_FAILED', 'The temporary HTML rendering directory could not be created.')
  }
}

async function executeHtmlScreenshot({ chromiumPath, inputPath, width, height, signal, execBrowser }, tmpDir) {
  const outPath = path.join(tmpDir, 'page.png')
  const args = [
    '--headless=new',
    '--enable-logging=stderr',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--force-device-scale-factor=1',
    '--user-data-dir=' + path.join(tmpDir, 'profile'),
    '--window-size=' + width + ',' + height,
    '--virtual-time-budget=3000',
    '--screenshot=' + outPath,
    pathToFileURL(path.resolve(inputPath)).href,
  ]
  let stderr
  let browserFailure
  let browserExitCode
  checkHtmlRenderCancellation(signal)
  try {
    const output = await execBrowser(chromiumPath, args, {
      env: sanitizeChildEnv(), timeout: HTML_RENDER_TIMEOUT_MS, shell: false, windowsHide: true, ...(signal ? { signal } : {}),
    })
    stderr = output.stderr
  } catch (error) {
    const outputPresent = fs.existsSync(outPath)
    browserFailure = htmlBrowserError(error, chromiumPath, outputPresent, signal)
    if (browserFailure.code !== 'HTML_RENDER_BROWSER_EXIT' || !outputPresent || !isEdgeBreakpoint(error, chromiumPath)) {
      throw browserFailure
    }
    browserExitCode = error.code
    stderr = error.stderr
  }
  checkHtmlRenderCancellation(signal)
  assertHtmlRenderConsole(stderr)
  const buffer = await readHtmlScreenshot(outPath)
  if (browserFailure) {
    const receipt = buffer.length + ' bytes written to file ' + outPath
    if (!String(stderr || '').split(/\r?\n/u).includes(receipt)) throw browserFailure
  }
  await validateHtmlScreenshot(buffer, width, height)
  return { buffer, ...(browserFailure ? { browserExitCode } : {}) }
}

export async function captureHtmlScreenshot(options) {
  const tmpDir = await createHtmlRenderScratch()
  let result
  let cleanupError
  try {
    result = await executeHtmlScreenshot(options, tmpDir)
  } finally {
    try {
      // Edge helpers may briefly hold profile files after the main process exits.
      await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      cleanupError = htmlRenderError('HTML_RENDER_CLEANUP_FAILED', 'The HTML rendering directory could not be cleaned up.')
    }
  }
  // Report cleanup only if rendering succeeded and cancellation did not take precedence.
  checkHtmlRenderCancellation(options.signal)
  if (cleanupError) throw cleanupError
  return result
}
