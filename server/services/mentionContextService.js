import fs from 'node:fs'
import path from 'node:path'
import { getDb } from '../db.js'
import { resolveAuthorizedLocalPath } from './localFileAccessService.js'

const MAX_MENTIONS = 5
const MAX_FILE_CHARS = 6_000
const MAX_SESSION_CHARS = 3_500
const MAX_TOTAL_CHARS = 12_000
const MAX_DIR_ENTRIES = 30
const MAX_SESSION_MESSAGES = 8
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '__pycache__', '.venv'])

const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.csv', '.tsv',
  '.html', '.htm', '.css', '.scss', '.less', '.js', '.mjs', '.cjs', '.jsx',
  '.ts', '.tsx', '.py', '.rb', '.go', '.rs', '.java', '.c', '.cpp', '.h',
  '.sql', '.xml', '.toml', '.ini', '.cfg', '.conf', '.sh', '.ps1', '.bat',
  '.rst', '.tex', '.log', '.svg', '.env', '.gitignore',
])

function truncateText(text, limit) {
  const str = String(text || '')
  if (str.length <= limit) return { text: str, truncated: false }
  return { text: `${str.slice(0, limit)}\n... [truncated, ${str.length} chars total]`, truncated: true }
}

function isLikelyPathToken(token) {
  const raw = String(token || '').trim()
  if (!raw || raw.length > 260) return false
  return /[\\/]/.test(raw) || /\.[a-z0-9]{1,8}$/i.test(raw)
}

export function extractMentionsFromPrompt(prompt) {
  const text = String(prompt || '')
  if (!text.includes('@')) return []
  const results = []
  const seen = new Set()
  const pushUnique = (entry, key) => {
    if (results.length >= MAX_MENTIONS) return
    const norm = String(key || '').toLowerCase()
    if (!norm || seen.has(norm)) return
    seen.add(norm)
    results.push(entry)
  }

  // 1. Conversation references: @[对话: 标题] or @[Conversation: Title]
  const sessionRe = /@\[(?:对话|Conversation)\s*[:：]\s*([^\]]{1,120})\]/gi
  for (const match of text.matchAll(sessionRe)) {
    const title = String(match[1] || '').trim()
    if (title) pushUnique({ kind: 'session', title }, `session:${title}`)
  }

  // 2. Quoted path references: @"D:/my docs/spec.md"
  const quotedRe = /(?:^|[\s(（])@"([^"\r\n]{1,260})"/g
  for (const match of text.matchAll(quotedRe)) {
    const rawPath = String(match[1] || '').trim()
    if (rawPath) pushUnique({ kind: 'path', rawPath }, `path:${rawPath}`)
  }

  // 3. Bare path references: @D:/work/spec.docx or @README.md
  const bareRe = /(?:^|[\s(（])@([^\s@"'`[\]）)，。；：！？、]{2,260})/g
  for (const match of text.matchAll(bareRe)) {
    const rawPath = String(match[1] || '').replace(/[.,;:!?]+$/, '').trim()
    if (isLikelyPathToken(rawPath)) {
      pushUnique({ kind: 'path', rawPath }, `path:${rawPath}`)
    }
  }
  return results
}

function resolveSafeMentionPath({ userId, rawPath }) {
  const artifactsRoot = path.resolve(process.cwd(), '.artifacts')
  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(process.cwd(), rawPath)
  const rel = path.relative(artifactsRoot, candidate)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(candidate)) {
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

function renderPathMention({ userId, rawPath }) {
  let fullPath
  try {
    fullPath = resolveSafeMentionPath({ userId, rawPath })
  } catch {
    return null
  }
  let stat
  try {
    stat = fs.statSync(fullPath)
  } catch {
    return null
  }
  const label = path.basename(fullPath) || fullPath
  if (stat.isDirectory()) {
    let entries
    try {
      entries = fs.readdirSync(fullPath, { withFileTypes: true })
        .filter((e) => e.name && !IGNORED_DIRS.has(e.name))
        .slice(0, MAX_DIR_ENTRIES)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    } catch {
      entries = []
    }
    return {
      kind: 'directory',
      label: `@${label}/`,
      path: fullPath,
      block: `[MENTIONED DIRECTORY: ${fullPath}]\nEntries (${entries.length}): ${entries.join(', ') || '(empty)'}`,
    }
  }

  const ext = path.extname(fullPath).toLowerCase()
  const isText = TEXT_EXTENSIONS.has(ext)
  if (isText && stat.size <= 512 * 1024) {
    try {
      const content = fs.readFileSync(fullPath, 'utf8')
      if (!content.includes('\u0000')) {
        const { text } = truncateText(content, MAX_FILE_CHARS)
        return {
          kind: 'file',
          label: `@${label}`,
          path: fullPath,
          block: `[MENTIONED FILE: ${fullPath} (${stat.size} bytes)]\n\`\`\`\n${text}\n\`\`\``,
        }
      }
    } catch {
      // fall through to metadata hint
    }
  }

  return {
    kind: 'file',
    label: `@${label}`,
    path: fullPath,
    block: `[MENTIONED BINARY/OFFICE FILE: ${fullPath} (ext=${ext || 'none'}, size=${stat.size} bytes)]\nVerified on disk. Read, convert, or visually inspect this exact path directly without searching for it.`,
  }
}

function extractSessionFilesFromContextJson(rawJson) {
  if (!rawJson) return []
  try {
    const ctx = JSON.parse(rawJson)
    const files = []
    for (const group of [ctx?.verifiedLocalFiles, ctx?.retainedLocalFiles, ctx?.referencedLocalFiles]) {
      if (!Array.isArray(group)) continue
      for (const f of group) {
        const p = String(f?.path || f?.fullPath || '').trim()
        if (p) files.push(p)
      }
    }
    return files
  } catch {
    return []
  }
}

function renderSessionMention({ userId, currentSessionId, title }) {
  if (!userId || !title) return null
  const db = getDb()
  const candidates = db.prepare(`
    SELECT token, title, workspace_path, updated_at
    FROM sessions
    WHERE user_id = ? AND (id IS NOT NULL OR title IS NOT NULL)
    ORDER BY updated_at DESC
    LIMIT 100
  `).all(userId)

  const targetLower = title.toLowerCase()
  const filtered = candidates.filter((row) => row.token !== currentSessionId && typeof row.title === 'string')
  const matched = filtered.find((row) => row.title.trim().toLowerCase() === targetLower)
    || filtered.find((row) => row.title.toLowerCase().includes(targetLower))
  if (!matched) return null

  const rows = db.prepare(`
    SELECT role, content, model_context_json
    FROM messages
    WHERE session_id = ? AND role IN ('user', 'assistant')
    ORDER BY rowid DESC
    LIMIT ?
  `).all(matched.token, MAX_SESSION_MESSAGES).reverse()

  const lines = []
  const filePaths = new Set()
  for (const row of rows) {
    for (const p of extractSessionFilesFromContextJson(row.model_context_json)) filePaths.add(p)
    const snippet = String(row.content || '').replace(/\s+/g, ' ').trim().slice(0, 420)
    if (!snippet) continue
    lines.push(`${row.role === 'user' ? 'User' : 'Assistant'}: ${snippet}`)
  }
  const filesLine = filePaths.size > 0
    ? `\nReferenced/Verified files: ${[...filePaths].slice(0, 8).join(', ')}`
    : ''
  const body = truncateText(`${lines.join('\n')}${filesLine}`, MAX_SESSION_CHARS).text
  return {
    kind: 'session',
    label: `@${matched.title.trim().slice(0, 40)}`,
    sessionId: matched.token,
    block: `[MENTIONED CONVERSATION: "${matched.title.trim()}"${matched.workspace_path ? ` | workspace=${matched.workspace_path}` : ''}]\n${body || '(no messages yet)'}`,
  }
}

export function prepareMentionInjectionContext({
  userId,
  sessionId = null,
  query = '',
} = {}) {
  const mentions = extractMentionsFromPrompt(query)
  if (!mentions.length || !userId) {
    return { text: '', items: [], diagnostics: null }
  }
  const resolved = []
  let totalChars = 0
  for (const mention of mentions) {
    const item = mention.kind === 'session'
      ? renderSessionMention({ userId, currentSessionId: sessionId, title: mention.title })
      : renderPathMention({ userId, rawPath: mention.rawPath })
    if (!item?.block) continue
    if (totalChars + item.block.length > MAX_TOTAL_CHARS && resolved.length > 0) break
    resolved.push(item)
    totalChars += item.block.length
  }
  if (!resolved.length) {
    return { text: '', items: [], diagnostics: null }
  }
  const text = [
    '[USER @MENTIONED CONTEXT — PRE-LOADED BY HOST]',
    'The user explicitly referenced the following local files/directories or prior conversations via @mentions. Use this pre-loaded context directly.',
    '',
    ...resolved.map((item) => item.block),
  ].join('\n\n')
  return {
    text,
    items: resolved.map(({ kind, label, path: p, sessionId: sid }) => ({
      kind,
      label,
      ...(p ? { path: p } : {}),
      ...(sid ? { sessionId: sid } : {}),
    })),
    diagnostics: {
      count: resolved.length,
      labels: resolved.map((item) => String(item.label).slice(0, 120)).slice(0, 8),
    },
  }
}
