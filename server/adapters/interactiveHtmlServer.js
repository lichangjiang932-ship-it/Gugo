import fs from 'node:fs'
import http from 'node:http'
import { pipeline } from 'node:stream'
import { randomBytes } from 'node:crypto'

const IDLE_MS = 5 * 60_000

// Keep executable documents off the application origin. A sandboxed script
// has an opaque origin, so module imports also need an explicit CORS response.
function headers(origin, prefix, file) {
  const assets = origin + prefix
  return {
    'Content-Type': file.mimeType,
    'Content-Length': file.size,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Access-Control-Allow-Origin': 'null',
    'Content-Security-Policy': [
      'sandbox allow-scripts',
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "script-src 'unsafe-inline' " + assets,
      "style-src 'unsafe-inline' " + assets,
      'img-src data: blob: ' + assets,
      'media-src data: blob: ' + assets,
      'font-src data: ' + assets,
      'connect-src ' + assets,
      'frame-src ' + assets,
    ].join('; '),
  }
}

export async function startInteractiveHtmlServer({ entry, read, revoke, signal, previewLifetime, onClose }) {
  const prefix = '/' + randomBytes(24).toString('base64url') + '/'
  let origin
  let timer
  let closed = false
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, origin)
      if (closed || req.headers.host !== url.host || url.origin !== origin
        || !url.pathname.startsWith(prefix) || !['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(403).end()
        return
      }
      const file = read(url.pathname.slice(prefix.length))
      timer.refresh()
      res.writeHead(200, headers(origin, prefix, file))
      if (req.method === 'HEAD' || file.body) {
        if (file.fileDescriptor !== undefined) fs.closeSync(file.fileDescriptor)
        res.end(req.method === 'HEAD' ? undefined : file.body)
        return
      }
      pipeline(fs.createReadStream(file.fullPath, { fd: file.fileDescriptor }), res, () => {})
    } catch (error) {
      if (res.headersSent) res.destroy()
      else res.writeHead(error.statusCode === 403 ? 403 : 404).end()
    }
  })
  function close() {
    if (closed) return
    closed = true
    previewLifetime?.removeEventListener('abort', close)
    clearTimeout(timer)
    server.close()
    server.closeAllConnections()
    revoke()
    onClose?.()
  }
  try {
    signal?.throwIfAborted()
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    signal?.throwIfAborted()
    previewLifetime?.throwIfAborted()
    previewLifetime?.addEventListener('abort', close, { once: true })
    server.unref()
    origin = 'http://127.0.0.1:' + server.address().port
    timer = setTimeout(close, IDLE_MS).unref()
    return {
      url: origin + prefix + entry,
      close,
      accepts(url) {
        return !closed && url.origin === origin && !url.username && !url.password && url.pathname.startsWith(prefix)
      },
    }
  } catch (error) {
    close()
    throw error
  }
}
