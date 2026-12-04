function normalizeQuery(value) {
  return String(value || '').trim().toLowerCase()
}

function fileBasename(filePath) {
  const parts = String(filePath || '').replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] || String(filePath || '')
}

export function parseMentionQuery(input, caretIndex = null) {
  const text = String(input || '')
  const end = Number.isInteger(caretIndex) && caretIndex >= 0 && caretIndex <= text.length
    ? caretIndex
    : text.length
  const prefix = text.slice(0, end)
  const atIndex = prefix.lastIndexOf('@')
  if (atIndex === -1) return null
  if (atIndex > 0 && !/\s/.test(prefix[atIndex - 1])) return null
  const token = prefix.slice(atIndex + 1)
  if (/[\s@]/.test(token)) return null
  return { start: atIndex, end, query: token }
}

export function extractSessionMentionFiles(messages = []) {
  const seen = new Set()
  const items = []
  const pushFile = (entry) => {
    const rawPath = String(entry?.path || entry?.fullPath || entry?.localPath || '').trim()
    if (!rawPath) return
    const key = rawPath.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    const name = String(entry?.filename || entry?.name || fileBasename(rawPath)).trim()
    items.push({
      kind: 'file',
      name,
      relativePath: String(entry?.relativePath || name),
      path: rawPath,
      source: 'session',
    })
  }
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0 && items.length < 24; i -= 1) {
    const meta = list[i]?.meta
    if (!meta || typeof meta !== 'object') continue
    for (const group of [meta.verifiedLocalFiles, meta.retainedLocalFiles, meta.referencedLocalFiles]) {
      if (!Array.isArray(group)) continue
      for (const entry of group) pushFile(entry)
    }
  }
  return items
}

function scoreMatch(query, primary, secondary) {
  if (!query) return 1
  const p = String(primary || '').toLowerCase()
  const s = String(secondary || '').toLowerCase()
  if (p.startsWith(query)) return 4
  if (p.includes(query)) return 3
  if (s.startsWith(query)) return 2
  if (s.includes(query)) return 1
  return 0
}

export function buildMentionItems({
  query = '',
  workspaceFiles = [],
  referencedFiles = [],
  sessions = [],
  activeSessionId = null,
  maxItems = 18,
} = {}) {
  const normalized = normalizeQuery(query)
  const seenPaths = new Set()
  const fileCandidates = []

  const addFileCandidate = (entry) => {
    const fullPath = String(entry?.path || '').trim()
    if (!fullPath) return
    const dedupKey = fullPath.toLowerCase()
    if (seenPaths.has(dedupKey)) return
    seenPaths.add(dedupKey)
    const name = String(entry?.name || fileBasename(fullPath))
    const relativePath = String(entry?.relativePath || name)
    const score = scoreMatch(normalized, name, `${relativePath} ${fullPath}`)
    if (score <= 0) return
    fileCandidates.push({
      id: `path:${fullPath}`,
      group: 'files',
      kind: entry?.kind === 'directory' ? 'directory' : 'file',
      label: name,
      detail: relativePath !== name ? relativePath : fullPath,
      path: fullPath,
      score,
    })
  }

  for (const item of (Array.isArray(referencedFiles) ? referencedFiles : [])) addFileCandidate(item)
  for (const item of (Array.isArray(workspaceFiles) ? workspaceFiles : [])) addFileCandidate(item)

  fileCandidates.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))

  const sessionCandidates = []
  for (const session of (Array.isArray(sessions) ? sessions : [])) {
    if (!session?.id || session.id === activeSessionId) continue
    const title = String(session.title || '').trim()
    if (!title) continue
    const score = scoreMatch(normalized, title, session.id)
    if (score <= 0) continue
    sessionCandidates.push({
      id: `session:${session.id}`,
      group: 'sessions',
      kind: 'session',
      label: title,
      detail: session.workspacePath ? fileBasename(session.workspacePath) : '',
      sessionId: session.id,
      title,
      score,
    })
  }
  sessionCandidates.sort((a, b) => b.score - a.score)

  const fileSlice = fileCandidates.slice(0, Math.max(1, maxItems - Math.min(5, sessionCandidates.length)))
  const remaining = Math.max(0, maxItems - fileSlice.length)
  return [...fileSlice, ...sessionCandidates.slice(0, remaining)]
}

export function applyMentionSelection(input, match, item, { conversationPrefix = 'Conversation' } = {}) {
  const text = String(input || '')
  if (!match || !item) return { nextInput: text, nextCaret: text.length }
  const rawPath = String(item.path || item.label || '').trim()
  const replacement = item.kind === 'session'
    ? `@[${conversationPrefix}: ${item.title || item.label}] `
    : (/\s/.test(rawPath) ? `@"${rawPath}" ` : `@${rawPath} `)
  const nextInput = `${text.slice(0, match.start)}${replacement}${text.slice(match.end)}`
  const nextCaret = match.start + replacement.length
  return { nextInput, nextCaret }
}

export function resolveMentionMenuKey(key, selectedIndex, itemCount) {
  if (key === 'Escape') return { handled: true, dismiss: true }
  if (itemCount <= 0) return { handled: false }
  if (key === 'ArrowDown') {
    return { handled: true, selectedIndex: (selectedIndex + 1) % itemCount }
  }
  if (key === 'ArrowUp') {
    return { handled: true, selectedIndex: (selectedIndex - 1 + itemCount) % itemCount }
  }
  if (key === 'Enter' || key === 'Tab') {
    return { handled: true, selectIndex: Math.min(selectedIndex, itemCount - 1) }
  }
  return { handled: false }
}
