import { randomBytes } from 'node:crypto'
import { getSessionByToken } from './db.js'
import { logger } from './utils/logger.js'
import { resolveClientId } from './utils/loginGuard.js'
import { createRateLimiter } from './utils/rateLimiter.js'
import { toPublicRuntimeConfigHttpError } from './utils/runtimeConfigErrors.js'
import { z } from 'zod'
import { isPureLocalModeEnabled } from './utils/pureLocalMode.js'

/* ── CORS ── */

// 解析允许源:
//   · ALLOWED_ORIGINS=https://a.example.com,https://b.example.com  → 精确匹配
//   · 没设 + NODE_ENV=production → 同源 only (不发 CORS 头,浏览器同源仍走得通)
//   · 没设 + NODE_ENV!=production → 本地默认列表
function getAllowedOrigins() {
  if (process.env.ALLOWED_ORIGINS) {
    return process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
  }
  if (process.env.NODE_ENV === 'production') {
    // 生产没显式配 → 不允许任何跨域 (返回空数组,下面的 allowedOrigins.includes(origin) 永假)
    return []
  }
  return ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:5175', 'http://127.0.0.1:5175']
}

export function corsMiddleware(req, res, next) {
  const origin = req.headers.origin
  const allowedOrigins = getAllowedOrigins()

  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Vary', 'Origin')
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')

  if (req.method === 'OPTIONS') {
    // 预检请求:同源(没 origin 头)放行,跨源且不在白名单 → 403
    if (origin && !allowedOrigins.includes(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'CORS origin not allowed' }))
      return
    }
    res.writeHead(204)
    res.end()
    return
  }
  next()
}

/* ── 安全头 ── */

export function securityHeaders(req, res, next) {
  const nonce = randomBytes(16).toString('base64')
  res.locals = res.locals || {}
  res.locals.cspNonce = nonce

  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-XSS-Protection', '1; mode=block')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()')
  // HSTS:仅 HTTPS 上才发
  if (process.env.NODE_ENV === 'production' && (req.headers['x-forwarded-proto'] === 'https' || req.connection?.encrypted)) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains')
  }
  // CSP:
  //   · script-src 不再放 unsafe-eval (Vite 构建的产物不需要)
  //   · script-src 使用每请求 nonce + strict-dynamic,不再允许 unsafe-inline
  //   · style-src 仍保留 unsafe-inline:React JSX style={{...}} 会落到 DOM style 属性,
  //     CSP3 style-src-attr 兼容性不足,暂不能用 nonce 覆盖这个现实
  //   · connect-src 默认只放 self + DeepSeek;额外模型端点通过 ALLOWED_MODEL_ENDPOINTS 注入
  //   · connect-src 不放裸 ws:/wss: scheme-source —— 那是「任意主机 WebSocket」。
  //     实时通道按 globalThis.location 拼 URL(见 turnTransport.js),同源由 'self' 覆盖。
  const extraConnect = (process.env.ALLOWED_MODEL_ENDPOINTS || '')
    .split(',').map((s) => s.trim()).filter(Boolean).join(' ')
  const pureLocal = isPureLocalModeEnabled()
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' blob:`,
      "worker-src 'self' blob:",
      pureLocal ? "style-src 'self' 'unsafe-inline'" : "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com",
      pureLocal ? "font-src 'self'" : "font-src 'self' https://fonts.gstatic.com",
      pureLocal ? "img-src 'self' data: blob:" : "img-src 'self' data: blob: https:",
      pureLocal ? "connect-src 'self'" : `connect-src 'self' https://api.deepseek.com ${extraConnect}`.trim(),
      "frame-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  )
  next()
}

/* ── 错误边界 ── */

function sendBoundaryError(res, error) {
  const runtimeConfigError = toPublicRuntimeConfigHttpError(error)
  if (runtimeConfigError) {
    res.writeHead(runtimeConfigError.statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(JSON.stringify(runtimeConfigError.body))
    return
  }
  res.writeHead(500, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error',
  }))
}

function logBoundaryError(error) {
  if (toPublicRuntimeConfigHttpError(error)) {
    logger.warn('[runtime-config] request rejected:', error?.code || 'RUNTIME_CONFIG_INVALID')
    return
  }
  console.error('[ERROR]', error)
}

export function errorBoundary(req, res, next) {
  try {
    const result = next()
    // 捕获异步 Promise rejection
    if (result && typeof result.catch === 'function') {
      result.catch((err) => {
        logBoundaryError(err)
        if (!res.headersSent) {
          sendBoundaryError(res, err)
        }
      })
    }
  } catch (err) {
    logBoundaryError(err)
    if (!res.headersSent) {
      sendBoundaryError(res, err)
    }
  }
}

/* ── 请求日志 ── */

const SENSITIVE_LOG_QUERY_KEYS = new Set([
  'apikey',
  'auth',
  'authorization',
  'clientsecret',
  'code',
  'key',
  'password',
  'secret',
  'ticket',
  'token',
])

function isSensitiveLogQueryKey(value) {
  const key = String(value || '').trim().toLowerCase().replace(/[-_]/g, '')
  return SENSITIVE_LOG_QUERY_KEYS.has(key)
    || key.endsWith('token')
    || key.endsWith('secret')
    || key.endsWith('password')
}

export function redactUrlForLog(value = '') {
  const raw = String(value || '')
  const redactPathCapabilities = (url) => url.replace(
    /(\/api\/(?:local-files\/workspace-file|(?:local-files|artifacts)\/previews)\/)[^/?#]+/gi,
    '$1[REDACTED]',
  )
  if (!raw.includes('?')) return redactPathCapabilities(raw)
  try {
    const parsed = new URL(raw, 'http://localhost')
    for (const key of new Set(parsed.searchParams.keys())) {
      if (isSensitiveLogQueryKey(key)) parsed.searchParams.set(key, '[REDACTED]')
    }
    return redactPathCapabilities(`${parsed.pathname}${parsed.search}${parsed.hash}`)
      .replaceAll('%5BREDACTED%5D', '[REDACTED]')
  } catch {
    return raw.replace(
      /([?&](?:api[_-]?key|auth(?:orization)?|client[_-]?secret|code|key|password|secret|(?:[a-z0-9_-]*token))=)[^&#]*/gi,
      '$1[REDACTED]',
    )
  }
}

export function requestLogger(req, res, next) {
  const start = Date.now()
  const originalEnd = res.end.bind(res)
  res.end = (...args) => {
    const duration = Date.now() - start
    if (process.env.NODE_ENV !== 'production') {
      logger.info(`${req.method} ${redactUrlForLog(req.url)} ${res.statusCode || 200} ${duration}ms`)
    }
    originalEnd(...args)
  }
  next()
}

/* ── Auth 验证 ── */

/**
 * 直接从请求里同步解析出用户 id,不写响应。
 * 给非中间件风格的 (req, res) 路由用,例如 jobRoutes/skillRoutes/artifactGen。
 * 命中即把 `req.userId / req.token` 也带上,方便后续就近读取。
 */
export function authenticateRequest(req) {
  const auth = req.headers?.authorization
  if (!auth || !auth.startsWith('Bearer ')) return null
  const token = auth.slice(7)
  const session = getSessionByToken(token)
  if (!session) return null
  req.userId = session.user_id
  req.token = token
  req.mobileSessionToken = session.mobile_access_key_id ? token : null
  return session.user_id
}

export function requireAuth(req, res, next) {
  const auth = req.headers.authorization
  if (!auth || !auth.startsWith('Bearer ')) {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Unauthorized' }))
    return
  }
  const token = auth.slice(7)
  const session = getSessionByToken(token)
  if (!session) {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Session expired or invalid' }))
    return
  }
  req.userId = session.user_id
  req.token = token
  req.mobileSessionToken = session.mobile_access_key_id ? token : null
  next()
}

/* ── Rate Limit ── */

function positiveInt(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback
}

function requestRateLimitIdentity(req, env) {
  const auth = req.headers?.authorization
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice(7)
    const session = getSessionByToken(token)
    if (session?.user_id) return `user:${session.user_id}`
  }
  return `client:${resolveClientId(req, env)}`
}

function localHtmlPreviewTicket(req) {
  if (!['GET', 'HEAD'].includes(req.method)) return ''
  let pathname
  try {
    pathname = new URL(String(req.url || ''), 'http://localhost').pathname
  } catch {
    return ''
  }
  const match = pathname.match(/^\/api\/local-files\/previews\/([^/]+)\/.+$/)
  if (!match) return ''
  try {
    return decodeURIComponent(match[1])
  } catch {
    return ''
  }
}

export function createApiRateLimitMiddleware({
  env = process.env,
  now,
  isActiveLocalHtmlPreviewTicket = () => false,
} = {}) {
  const readPerMinute = positiveInt(env.API_RATE_LIMIT_READ_PER_MINUTE, 600)
  const writePerMinute = positiveInt(env.API_RATE_LIMIT_WRITE_PER_MINUTE, 180)
  const anonymousPerMinute = positiveInt(env.API_RATE_LIMIT_ANONYMOUS_PER_MINUTE, 120)
  // One validated HTML document may declare up to 2,000 local resources. Keep
  // its unguessable capability ticket out of the generic anonymous 30-request
  // burst while retaining a separate per-ticket ceiling for abusive reloads.
  const localHtmlPreviewPerMinute = positiveInt(env.API_RATE_LIMIT_LOCAL_HTML_PREVIEW_PER_MINUTE, 2_100)
  const readLimiter = createRateLimiter({
    capacity: readPerMinute,
    refillPerMin: readPerMinute,
    burstCap: Math.min(readPerMinute, positiveInt(env.API_RATE_LIMIT_READ_BURST, 120)),
    now,
  })
  const writeLimiter = createRateLimiter({
    capacity: writePerMinute,
    refillPerMin: writePerMinute,
    burstCap: Math.min(writePerMinute, positiveInt(env.API_RATE_LIMIT_WRITE_BURST, 60)),
    now,
  })
  const anonymousLimiter = createRateLimiter({
    capacity: anonymousPerMinute,
    refillPerMin: anonymousPerMinute,
    burstCap: Math.min(anonymousPerMinute, positiveInt(env.API_RATE_LIMIT_ANONYMOUS_BURST, 30)),
    now,
  })
  const localHtmlPreviewLimiter = createRateLimiter({
    capacity: localHtmlPreviewPerMinute,
    refillPerMin: localHtmlPreviewPerMinute,
    burstCap: Math.min(
      localHtmlPreviewPerMinute,
      positiveInt(env.API_RATE_LIMIT_LOCAL_HTML_PREVIEW_BURST, 2_100),
    ),
    now,
  })

  if (env.NODE_ENV !== 'test' && !env.VITEST && !env.NODE_TEST_CONTEXT) {
    readLimiter.startSweep()
    writeLimiter.startSweep()
    anonymousLimiter.startSweep()
    localHtmlPreviewLimiter.startSweep()
  }

  const middleware = (req, res, next) => {
    if (req.method === 'OPTIONS' || !req.url?.startsWith('/api/')) {
      next()
      return
    }
    const previewTicket = localHtmlPreviewTicket(req)
    let activePreviewTicket = false
    if (previewTicket) {
      try {
        activePreviewTicket = isActiveLocalHtmlPreviewTicket(previewTicket) === true
      } catch {
        activePreviewTicket = false
      }
    }
    const identity = activePreviewTicket
      ? `local-html-preview:${previewTicket}`
      : requestRateLimitIdentity(req, env)
    const authenticated = identity.startsWith('user:')
    const isRead = req.method === 'GET' || req.method === 'HEAD'
    const limiter = activePreviewTicket
      ? localHtmlPreviewLimiter
      : (authenticated ? (isRead ? readLimiter : writeLimiter) : anonymousLimiter)
    const bucket = activePreviewTicket ? 'resource' : (isRead ? 'read' : 'write')
    if (limiter.tryConsume(identity, bucket)) {
      next()
      return
    }
    res.setHeader('Retry-After', '60')
    res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }))
  }

  middleware.close = () => {
    readLimiter.stopSweep()
    writeLimiter.stopSweep()
    anonymousLimiter.stopSweep()
    localHtmlPreviewLimiter.stopSweep()
  }
  return middleware
}

/* ── 输入校验 ── */

export function validateBody(schema) {
  return (req, res, next) => {
    try {
      req.validatedBody = schema.parse(req.body)
      next()
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid input', details: err.errors }))
        return
      }
      throw err
    }
  }
}

/* ── 常用校验 Schema ── */

export const schemas = {
  email: z.object({
    email: z.string().email('请输入有效的邮箱地址'),
  }),

  verifyCode: z.object({
    email: z.string().email(),
    code: z.string().regex(/^\d{6}$/, '验证码必须是 6 位数字'),
  }),

  sendMessage: z.object({
    messages: z.array(z.object({
      role: z.enum(['user', 'assistant', 'system']),
      content: z.string().max(50000, '消息内容过长'),
    })).min(1),
    modelName: z.string().min(1).max(100),
  }),
}

/* ── Body Parser ── */

export function parseBody(req, res, next) {
  if (req.method !== 'POST' && req.method !== 'PATCH') {
    next()
    return
  }

  const contentType = req.headers['content-type'] || ''
  if (!contentType.includes('application/json')) {
    next()
    return
  }

  let body = ''
  let oversized = false
  req.on('data', (chunk) => {
    if (oversized) return
    body += chunk
    if (body.length > 1e6) {
      oversized = true
      req.destroy()
      if (!res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Payload too large' }))
      }
    }
  })
  req.on('end', () => {
    if (oversized) return
    try {
      req.body = body ? JSON.parse(body) : {}
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid JSON', details: err.message }))
      }
      return
    }
    next()
  })
  req.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Request body read error' }))
    }
  })
}
