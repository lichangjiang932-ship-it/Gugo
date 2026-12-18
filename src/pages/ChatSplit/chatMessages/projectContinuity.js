import { projectWorkspaceKey } from '../../../../shared/projectWorkspaceKey.js'
import { redactSensitiveText } from '../../../../shared/sensitiveText.js'
import { resolveSessionTodos } from '../../../lib/sessionTodos.js'
import { sessionFileChanges } from '../../../lib/sessionChanges.js'
import { formatMessageDateTime } from '../../../lib/messageTime.js'

function short(value, max = 140) {
  if (typeof value !== 'string') return ''
  const text = redactSensitiveText(value).replace(/[\p{Cc}\s]+/gu, ' ').trim()
  return text.length > max ? text.slice(0, max) + '…' : text
}

export function recentProjectSessions(history, workspacePath) {
  const key = projectWorkspaceKey(workspacePath)
  if (!key || !history?.ownerScope || !history.userId || !Array.isArray(history.sessions)) return []
  return history.sessions.filter(session => (
    session?.id && session.id !== history.activeSessionId && !session.archived && !session.deletedAt
    && (!session.userId || session.userId === history.userId)
    && (session.agentId || null) === (history.agentId || null)
    && Array.isArray(session.messages) && session.messages.length
    && projectWorkspaceKey(session.workspacePath) === key
  )).sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0)).slice(0, 8)
}

export function historyTitle(session, t) {
  return short(session.title, 90) || t('welcome.previousChat')
}

function continuityStatus(last) {
  const meta = last?.meta || {}
  const failure = meta.serverFailure
  if (meta.serverRecoveryBlocked || meta.serverConnectionState === 'blocked' || failure?.requiresUserVerification
    || /outcome_unknown/iu.test(failure?.incompleteReason) || /outcome_unknown/iu.test(failure?.code)) return 'blocked'
  if (meta.streaming || meta.pendingServerSync || last?.role !== 'assistant'
    || ['running', 'reconnecting', 'cancelling'].includes(meta.serverConnectionState)) return 'active'
  if (meta.cancelled || meta.interrupted || meta.paused
    || ['cancelled', 'interrupted', 'paused'].includes(meta.serverConnectionState)) return 'stopped'
  if (meta.failed || failure) return 'incomplete'
  return 'history'
}

// On demand only. No extra storage, raw chat content, tool output, commands,
// external absolute paths or authorizations enter a new conversation.
export function projectBrief(session, t, lang) {
  const messages = session.messages
  const last = messages.at(-1)
  const status = continuityStatus(last)
  const todos = resolveSessionTodos({ messages, storedTodos: session.todos })
  const open = todos.filter(item => item.status !== 'completed')
  const focus = open.find(item => item.status === 'in_progress')
  const ordered = focus ? [focus, ...open.filter(item => item !== focus)] : open
  const changes = sessionFileChanges(messages.slice(-80), { workspacePath: session.workspacePath })
  const files = changes.files.map(file => file.displayPath)
    .filter(path => path && !/^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/iu.test(path))
    .slice(-6).map(path => short(path))
  const checks = last?.meta?.serverFailure?.taskVerification?.checks
  const unresolved = Array.isArray(checks) ? checks.filter(check =>
    ['failed', 'indeterminate', 'rerun_required', 'stale'].includes(check?.status)).length : 0
  const date = formatMessageDateTime(session.updatedAt || session.createdAt, lang)
  const title = historyTitle(session, t)
  const lines = [
    t('welcome.historySource', { title }), date,
    t(`welcome.historyState_${status}`),
    todos.length && t('welcome.historyTodos', { done: todos.length - open.length, total: todos.length }),
    ...ordered.slice(0, 5).map(item => '• ' + short(item.content)),
    open.length > 5 && t('welcome.historyMore', { count: open.length - 5 }),
    files.length && t('welcome.historyFiles', { files: files.join(' · ') }),
    unresolved && t('welcome.historyChecks', { count: unresolved }),
  ].filter(Boolean)
  const canDraft = status === 'history' || status === 'incomplete'
  if (canDraft) lines.push('', t('welcome.historyInstruction'))
  return { title, status, canDraft, text: lines.join('\n') }
}
