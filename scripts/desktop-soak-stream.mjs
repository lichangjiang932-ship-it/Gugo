import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

const model = 'gugo-soak-local'

export function streamChunks(seconds) {
  return seconds * 10
}

export function isCompleteStream(text, marker, chunks) {
  if (typeof text !== 'string' || !text.startsWith(marker + '\n') || !text.endsWith(marker + 'End')) return false
  const tokens = text.trim().split(/\s+/)
  if (tokens.length !== chunks + 2) return false
  for (let i = 1; i <= chunks; i++) {
    if (tokens[i] !== 'item' + i) return false
  }
  return true
}

// Pace against an absolute deadline. A delayed timer must not extend every
// subsequent interval, or the two heap configurations receive different loads.
export async function startSoakStream(seconds, marker) {
  const chunks = streamChunks(seconds)
  const stats = { chunks: 0, requests: 0, finished: false }
  const controller = new AbortController()
  const server = createServer((req, res) => {
    serve(req, res).catch(() => res.destroy())
  })

  async function serve(req, res) {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }))
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization) {
      return res.writeHead(403).end()
    }
    let raw = ''
    for await (const part of req.setEncoding('utf8')) {
      raw += part
      if (raw.length > 4 * 1024 * 1024) return res.writeHead(413).end()
    }
    const body = JSON.parse(raw)
    const user = body.messages?.findLast(message => message.role === 'user')
    if (body.model !== model || body.stream !== true || !JSON.stringify(user?.content ?? '').includes(marker)) {
      return res.writeHead(400).end()
    }
    if (++stats.requests > 1) return res.writeHead(409).end()
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    const send = (delta, finish_reason = null) => {
      const frame = { id: marker, model, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }
      res.write('data: ' + JSON.stringify(frame) + '\n\n')
    }
    const started = performance.now()
    send({ role: 'assistant', content: marker + '\n\n' })
    for (let i = 1; i <= chunks; i++) {
      const due = started + i * seconds * 1000 / chunks
      await delay(Math.max(0, due - performance.now()), undefined, { signal: controller.signal })
      if (res.destroyed) return
      send({ content: 'item' + i + (i % 20 ? ' ' : '\n\n') })
      stats.chunks++
    }
    send({ content: '\n\n' + marker + 'End' })
    send({}, 'stop')
    res.end('data: [DONE]\n\n')
    stats.finished = true
    stats.durationMs = Math.round(performance.now() - started)
  }

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    env: {
      MODEL_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
      MODEL_NAME: model, MODEL_NAMES: model,
    },
    stats,
    close() {
      controller.abort()
      server.close()
      server.closeAllConnections()
    },
  }
}
