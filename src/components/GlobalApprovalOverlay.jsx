import { useCallback, useEffect, useState } from 'react'
import { useLocation } from '../lib/router.jsx'
import { useAppContext } from '../store/AppContext'
import { getAuthToken } from '../lib/accountClient.js'
import { decideApproval, fetchApprovals, subscribeToApprovalEvents } from '../lib/approvalClient.js'
import { useT } from '../i18n/I18nProvider.jsx'
import ToolApprovalCard from './ToolApprovalCard.jsx'

const defaultHasAuthToken = () => Boolean(getAuthToken())

function toCardRequest(approval) {
  return {
    id: approval.id,
    name: approval.toolName,
    args: approval.args ?? {},
    risk: approval.risk || 'medium',
    metadataSource: approval.metadataSource,
    reason: approval.reason || '',
    preview: approval.preview || null,
  }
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
  const { state } = useAppContext()
  const { t } = useT()
  const [approvals, setApprovals] = useState([])
  const [busyId, setBusyId] = useState(null)
  const [errorText, setErrorText] = useState('')
  const isLoggedIn = Boolean(state?.isLoggedIn)
  const activeSessionId = state?.activeSessionId || null

  const reload = useCallback(async () => {
    if (!hasAuthTokenImpl()) {
      setApprovals([])
      return
    }
    try {
      const list = await fetchApprovalsImpl({ status: 'pending' })
      setApprovals(Array.isArray(list) ? list : [])
    } catch {
      // Keep existing state on transient poll failure.
    }
  }, [fetchApprovalsImpl, hasAuthTokenImpl])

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
      window.removeEventListener('gugo:approvals-changed', refresh)
      try { closeSse?.() } catch { /* noop */ }
    }
  }, [hasAuthTokenImpl, isLoggedIn, location.pathname, reload, subscribeImpl])

  const onChatRoute = location.pathname === '/chat' || location.pathname === '/'
  const onApprovalsPage = location.pathname === '/approvals'
  const visibleQueue = onApprovalsPage
    ? []
    : approvals.filter((item) => !(
      onChatRoute
      && item?.origin === 'chat'
      && (!item?.sessionId || item.sessionId === activeSessionId)
    ))

  const current = visibleQueue[0] || null
  if (!current) return null

  const handleDecide = async (decision) => {
    if (busyId) return false
    setBusyId(current.id)
    setErrorText('')
    try {
      await decideApprovalImpl(
        current.id,
        decision?.approved ? 'approve' : 'deny',
        null,
        { remember: !!decision?.remember },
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
  }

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
          request={toCardRequest(current)}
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
