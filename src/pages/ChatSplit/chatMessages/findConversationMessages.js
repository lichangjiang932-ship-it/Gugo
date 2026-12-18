import { assistantExecutionPresentation } from './messageRow/timelinePresentation.js'
import { extractMessageText } from '../../../lib/localSessionSearchIndex.js'
import { copyableMessageText } from './messageContent.js'

function searchableText(msg, cache) {
  const content = extractMessageText(msg.content)
  if (msg.role === 'user') return content
  const cached = cache?.get(msg)
  if (cached?.content === msg.content && cached?.meta === msg.meta) return cached.text
  const { sections, presentation } = assistantExecutionPresentation({ ...msg, content }, Boolean(msg.meta?.streaming))
  const text = copyableMessageText(sections.hasMarkers ? sections.report : presentation.answer)
  if (!msg.meta?.streaming) cache?.set(msg, { content: msg.content, meta: msg.meta, text })
  return text
}

// Search text only, never serialized metadata, reasoning, tool payloads or
// hidden link destinations. Retain full-array indices for the windowed view.
export function findConversationMessages(messages, query, role = 'all', limit = 30, cache) {
  const needle = query.trim()
  if (!needle) return []
  const results = []
  const literal = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'iu')
  for (let index = messages.length - 1; index >= 0 && results.length < limit; index--) {
    const msg = messages[index]
    if (!['user', 'assistant'].includes(msg?.role) || (role !== 'all' && role !== msg.role)) continue
    const text = searchableText(msg, cache)
    const match = literal.exec(text)
    if (!match) continue
    const start = Math.max(0, match.index - 48)
    const end = match.index + match[0].length
    results.push({
      index, role: msg.role, timestamp: msg.timestamp,
      before: (start ? '…' : '') + text.slice(start, match.index),
      match: match[0], after: text.slice(end, end + 72) + (text.length > end + 72 ? '…' : ''),
    })
  }
  return results
}
