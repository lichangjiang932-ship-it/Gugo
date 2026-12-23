import path from 'node:path'
import { getDb } from '../db.js'
import { randomUUID } from 'node:crypto'
import { openCredentialObject, sealCredentialObject } from '../utils/credentialVault.js'

const ALLOWED_EVENTS = ['user_prompt_submit', 'pre_tool_use', 'post_tool_use', 'stop', 'pre_compact', 'session_start', 'session_end', 'subagent_stop', 'notification']
const HOOK_HEADERS_PURPOSE = 'hook-headers'
const MAX_ARGUMENT_MATCHER_BYTES = 8 * 1024
const MAX_ARGUMENT_MATCHER_DEPTH = 8
const MAX_ARGUMENT_MATCHER_KEYS = 128
export const PERMISSION_DECISION_PRIORITY = Object.freeze({ allow: 1, ask: 2, deny: 3 })
export const HOOK_EXECUTION_UNTRUSTED = 'HOOK_EXECUTION_UNTRUSTED'
export const HOOK_DENIED = 'HOOK_DENIED'

function sameExecutable(left, right) {
  const a = path.normalize(left)
  const b = path.normalize(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function shellCommandAllowlist(env = process.env) {
  return String(env.HOOKS_SHELL_ALLOWED_COMMANDS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

export function assertShellCommandAllowed(command, env = process.env) {
  if (env.HOOKS_SHELL_ENABLED !== '1') {
    throw new Error('shell hook is disabled')
  }
  const executable = String(command?.[0] || '').trim()
  const allowed = shellCommandAllowlist(env)
  if (!executable || !allowed.length) {
    throw new Error('shell hook executable must be listed in HOOKS_SHELL_ALLOWED_COMMANDS')
  }
  const executableBase = path.basename(executable)
  const accepted = allowed.some((entry) => {
    if (path.isAbsolute(entry) || entry.includes('/') || entry.includes('\\')) {
      if (!path.isAbsolute(executable)) return false
      return sameExecutable(path.resolve(executable), path.resolve(entry))
    }
    return sameExecutable(executableBase, entry)
  })
  if (!accepted) throw new Error(`shell hook executable is not allowed: ${executableBase}`)
}

function readHookHeaders(row) {
  if (!row?.headers_json) return null
  const decoded = openCredentialObject(row.headers_json, {
    purpose: HOOK_HEADERS_PURPOSE,
    legacyDecoder: (raw) => safeParseJson(raw) || {},
  })
  if (decoded.legacy && row.id && Object.keys(decoded.value).length) {
    getDb().prepare('UPDATE hooks SET headers_json = ? WHERE id = ?')
      .run(sealCredentialObject(decoded.value, { purpose: HOOK_HEADERS_PURPOSE }), row.id)
  }
  return decoded.value
}

function row2hook(row) {
  if (!row) return null
  const storedMatcher = parseStoredArgumentMatcher(row.argument_matcher_json)
  return {
    id: row.id,
    userId: row.user_id,
    event: row.event,
    toolPattern: row.tool_pattern || null,
    argumentMatcher: storedMatcher.value,
    ...(storedMatcher.invalid ? { argumentMatcherInvalid: true } : {}),
    kind: row.kind,
    command: row.command || null,
    url: row.url || null,
    headers: readHookHeaders(row),
    enabled: !!row.enabled,
    blocking: !!row.blocking,
    timeoutMs: row.timeout_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function safeParseJson(s) {
  if (!s) return null
  try { return JSON.parse(s) } catch { return null }
}

export function matchPattern(pattern, name) {
  if (!pattern || pattern === '*') return true
  // 简易 glob: prefix*  / *suffix / *middle* / 精确
  if (pattern === name) return true
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(name)
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function validateMatcherValue(value, state, depth = 0) {
  if (depth > MAX_ARGUMENT_MATCHER_DEPTH) throw new Error(`argumentMatcher 最深 ${MAX_ARGUMENT_MATCHER_DEPTH} 层`)
  if (value === null || ['string', 'boolean'].includes(typeof value)) return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (Array.isArray(value)) {
    for (const item of value) validateMatcherValue(item, state, depth + 1)
    return
  }
  if (!isPlainObject(value)) throw new Error('argumentMatcher 只能包含 JSON 值')
  for (const [key, item] of Object.entries(value)) {
    state.keys += 1
    if (state.keys > MAX_ARGUMENT_MATCHER_KEYS) throw new Error(`argumentMatcher 最多 ${MAX_ARGUMENT_MATCHER_KEYS} 个字段`)
    if (!key) throw new Error('argumentMatcher 字段名不能为空')
    validateMatcherValue(item, state, depth + 1)
  }
}

export function normalizeArgumentMatcher(value) {
  if (value == null || value === '') return null
  if (!isPlainObject(value)) throw new Error('argumentMatcher 必须是 JSON 对象')
  validateMatcherValue(value, { keys: 0 })
  const serialized = JSON.stringify(value)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_ARGUMENT_MATCHER_BYTES) {
    throw new Error(`argumentMatcher 不能超过 ${MAX_ARGUMENT_MATCHER_BYTES} 字节`)
  }
  return JSON.parse(serialized)
}

export function parseStoredArgumentMatcher(raw) {
  if (raw == null) return { value: null, invalid: false }
  try {
    const parsed = JSON.parse(raw)
    if (!isPlainObject(parsed)) throw new Error('stored argumentMatcher is not an object')
    return { value: normalizeArgumentMatcher(parsed), invalid: false }
  } catch {
    return { value: null, invalid: true }
  }
}

function matchesArgumentValue(matcher, candidate) {
  if (Array.isArray(matcher)) {
    return Array.isArray(candidate)
      && matcher.length === candidate.length
      && matcher.every((value, index) => matchesArgumentValue(value, candidate[index]))
  }
  if (isPlainObject(matcher)) {
    if (!isPlainObject(candidate)) return false
    return Object.entries(matcher).every(([key, value]) => (
      Object.prototype.hasOwnProperty.call(candidate, key)
      && matchesArgumentValue(value, candidate[key])
    ))
  }
  return Object.is(matcher, candidate)
}

export function matchesArgumentMatcher(matcher, args) {
  return matcher == null || matchesArgumentValue(matcher, args)
}

export function normalizeBlockingHookOutcome(outcome) {
  const value = isPlainObject(outcome) ? outcome : {}
  if (value.allow === true) return { ...value, ok: true }
  const intentionalDenial = value.allow === false && !value.error
  return {
    ...value,
    ok: false,
    allow: false,
    code: value.code || (intentionalDenial ? HOOK_DENIED : HOOK_EXECUTION_UNTRUSTED),
    reason: value.reason || (intentionalDenial
      ? 'blocking hook denied the call'
      : 'blocking hook did not return a trusted allow decision'),
  }
}

export function listHooks({ userId, event = null }) {
  if (!userId) return []
  const db = getDb()
  let rows
  if (event) {
    rows = db.prepare('SELECT * FROM hooks WHERE user_id = ? AND event = ? ORDER BY created_at, id').all(userId, event)
  } else {
    rows = db.prepare('SELECT * FROM hooks WHERE user_id = ? ORDER BY event, created_at, id').all(userId)
  }
  return rows.map(row2hook)
}

export function getHook(userId, id) {
  if (!userId || !id) return null
  const db = getDb()
  const row = db.prepare('SELECT * FROM hooks WHERE user_id = ? AND id = ?').get(userId, id)
  return row2hook(row)
}

export function upsertHook({ id, userId, event, toolPattern, argumentMatcher, kind, command, url, headers, enabled, blocking, timeoutMs }) {
  if (!userId) throw new Error('userId 必填')
  if (!ALLOWED_EVENTS.includes(event)) throw new Error('event 非法')
  if (!['shell', 'http'].includes(kind)) throw new Error('kind 非法')
  if (kind === 'shell' && (!Array.isArray(command) || !command.length)) throw new Error('shell hook 需要 command:string[]')
  if (kind === 'http' && (!url || !/^https?:\/\//.test(url))) throw new Error('http hook 需要 https url')
  if (kind === 'http' && process.env.NODE_ENV === 'production' && !url.startsWith('https://')) {
    throw new Error('生产环境 hook url 必须 https')
  }
  if (kind === 'shell') assertShellCommandAllowed(command)
  const db = getDb()
  const now = Date.now()
  const hookId = id || randomUUID()
  const normalizedMatcher = normalizeArgumentMatcher(argumentMatcher)
  const argumentMatcherJson = normalizedMatcher ? JSON.stringify(normalizedMatcher) : null
  const cmdJson = kind === 'shell' ? JSON.stringify(command) : null
  const headersJson = kind === 'http' && headers
    ? sealCredentialObject(headers, { purpose: HOOK_HEADERS_PURPOSE })
    : null
  const existing = db.prepare('SELECT id FROM hooks WHERE user_id = ? AND id = ?').get(userId, hookId)
  if (existing) {
    db.prepare(
      `UPDATE hooks SET event=?, tool_pattern=?, argument_matcher_json=?, kind=?, command=?, url=?, headers_json=?, enabled=?, blocking=?, timeout_ms=?, updated_at=? WHERE id=?`
    ).run(event, toolPattern || null, argumentMatcherJson, kind, cmdJson, url || null, headersJson, enabled ? 1 : 0, blocking ? 1 : 0, Math.max(500, Math.min(60000, Number(timeoutMs) || 5000)), now, hookId)
  } else {
    db.prepare(
      `INSERT INTO hooks (id, user_id, event, tool_pattern, argument_matcher_json, kind, command, url, headers_json, enabled, blocking, timeout_ms, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(hookId, userId, event, toolPattern || null, argumentMatcherJson, kind, cmdJson, url || null, headersJson, enabled ? 1 : 0, blocking ? 1 : 0, Math.max(500, Math.min(60000, Number(timeoutMs) || 5000)), now, now)
  }
  return getHook(userId, hookId)
}

export function deleteHook(userId, id) {
  if (!userId || !id) return { deleted: 0 }
  const db = getDb()
  const result = db.prepare('DELETE FROM hooks WHERE user_id = ? AND id = ?').run(userId, id)
  return { deleted: result.changes }
}
