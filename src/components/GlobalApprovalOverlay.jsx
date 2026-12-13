import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from '../lib/router.jsx'
import { useAppContext } from '../store/AppContext'
import { getAuthToken } from '../lib/accountClient.js'
import { decideApproval, fetchApproval, fetchApprovals, subscribeToApprovalEvents } from '../lib/approvalClient.js'
import { approvalRequest } from '../lib/turnClient/turnApprovalEvents.js'
import { useT } from '../i18n/I18nProvider.jsx'
import ToolApprovalCard from './ToolApprovalCard.jsx'

const defaultHasAuthToken = () => Boolean(getAuthToken())

function useRecheckApprovals(sessions, dispatch, reload) {
  // A restored connection only proves transport liveness. Recheck each stale
  // request against its own durable record, without advancing the SSE cursor.
  const pending = JSON.stringify((sessions || []).flatMap(session => (session.messages || [])
    .filter(msg => msg.meta?.serverConnectionState === 'connected' && msg.meta?.pendingApprovals)
    .flatMap(msg => Object.entries(msg.meta.pendingApprovals).filter(([, entry]) => entry.unverified)
      .map(([id]) => [session.id, msg.id, id]))))
  useEffect(() => {
    let active = true
    for (const [sessionId, messageId, approvalId] of JSON.parse(pending)) {
      fetchApproval(approvalId).then(record => {
        if (!active || record?.id !== approvalId || (record.sessionId && record.sessionId !== sessionId)) return
        dispatch({ type: 'UPDATE_TOOL_CALL_APPROVAL', sessionId, messageId,
          payload: { approvalId, pending: record.status === 'pending' ? 'verified' : 'closed' } })
        if (record.status !== 'pending') void reload()
      }).catch(() => { /* A later reconnect can retry this unverified record. */ })
    }
    return () => { active = false }
  }, [pending, dispatch, reload])
}

/**
 * Codex / Claude Code style inline floating approval overlay for unattended
 * background/job/subagent approvals (or chat approvals when viewing another
 * route or another session). Active-session chat approvals while on `/chat`
 * are owned by ChatSplit's composer-docked ToolApprovalCard so no duplicate
 * card appears.
 */
export default function GlobalApprovalOverlay({
  fetchApprovalsImpl = fetchApprovals,
  decideApprovalImpl = decideApproval,
  subscribeImpl = subscribeToApprovalEvents,
  hasAuthTokenImpl = defaultHasAuthToken,
} = {}) {
  const location = useLocation()
  const { state, dispatch } = useAppContext()
  const { t } = useT()
  const [approvals, setApprovals] = useState([])
  const [busyId, setBusyId] = useState(null)
  const [errorText, setErrorText] = useState('')
  const isLoggedIn = Boolean(state?.isLoggedIn)
  const activeSessionId = state?.activeSessionId || null
  const loadSequence = useRef(0)

  const reload = useCallback(async () => {
    const sequence = ++loadSequence.current
    if (!hasAuthTokenImpl()) {
      setApprovals([])
      return
    }
    try {
      const list = await fetchApprovalsImpl({ status: 'pending' })
      if (sequence === loadSequence.current) setApprovals(Array.isArray(list) ? list : [])
    } catch {
      // Keep existing state on transient poll failure.
    }
  }, [fetchApprovalsImpl, hasAuthTokenImpl])
  useRecheckApprovals(state.sessions, dispatch, reload)

  useEffect(() => {
    let alive = true
    if (!hasAuthTokenImpl()) {
      Promise.resolve().then(() => { if (alive) setApprovals([]) })
      return () => { alive = false }
    }
    const refresh = () => { if (alive) void reload() }
    Promise.resolve().then(refresh)
    window.addEventListener('gugo:approvals-changed', refresh)
    let closeSse
    try {
      closeSse = subscribeImpl(refresh)
    } catch {
      // SSE optional
    }
    return () => {
      alive = false
      loadSequence.current += 1
      window.removeEventListener('gugo:approvals-changed', refresh)
      try { closeSse?.() } catch { /* noop */ }
    }
  }, [hasAuthTokenImpl, isLoggedIn, reload, subscribeImpl])

  const onChatRoute = location.pathname === '/chat' || location.pathname === '/'
  const onApprovalsPage = location.pathname === '/approvals'
  const activeSession = state.sessions?.find(session => session.id === activeSessionId)
  const visibleQueue = onApprovalsPage
    ? []
    : approvals.filter((item) => !(
      onChatRoute
      && item?.origin === 'chat'
      && (!item?.sessionId || (item.sessionId === activeSessionId && activeSession?.messages?.some(message =>
        message.meta?.streaming && message.meta.pendingApprovals?.[item.id])))
    ))

  const current = visibleQueue[0] || null
  const request = useMemo(() => current && approvalRequest({ ...current, approvalId: current.id }), [current])

  const handleDecide = useCallback(async (decision) => {
    if (!current || busyId) return false
    setBusyId(current.id)
    setErrorText('')
    try {
      await decideApprovalImpl(
        current.id,
        decision?.approved ? 'approve' : 'deny',
        null,
        { remember: !!decision?.remember, ...(decision?.feedback ? { feedback: decision.feedback } : {}) },
      )
      setApprovals((prev) => prev.filter((item) => item.id !== current.id))
      window.dispatchEvent(new CustomEvent('gugo:approvals-changed'))
      return true
    } catch (error) {
      setErrorText(String(error?.message || t('approvals.errors.unknown')))
      return false
    } finally {
      setBusyId(null)
    }
  }, [busyId, current, decideApprovalImpl, t])

  if (!current) return null

  return (
    <div
      data-testid="global-inline-approval-overlay"
      role="region"
      aria-label={t('toolApproval.title')}
      className="pointer-events-none fixed inset-x-0 bottom-5 z-50 flex justify-center px-4"
    >
      <div className="pointer-events-auto w-full max-w-[640px] space-y-1.5">
        {visibleQueue.length > 1 && (
          <div className="flex justify-end">
            <span className="rounded-pill border border-ink/10 bg-surface px-2.5 py-0.5 font-mono text-xs text-ink-soft shadow-sm">
              1 / {visibleQueue.length}
            </span>
          </div>
        )}
        <ToolApprovalCard
          open
          key={current.id}
          request={request}
          busy={busyId === current.id}
          onDecide={handleDecide}
        />
        {errorText && (
          <p role="alert" className="rounded-control border border-danger/30 bg-surface px-3 py-1.5 text-xs text-danger shadow-sm">
            {errorText}
          </p>
        )}
      </div>
    </div>
  )
}
