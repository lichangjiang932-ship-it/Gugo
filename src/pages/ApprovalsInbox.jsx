import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { motion } from '../lib/hostMotion.js'
import { RefreshCw, ShieldAlert, Check, X, Pencil, Terminal, FilePen, FileText, Globe, MousePointerClick, ExternalLink } from 'lucide-react'
import AppLayout from '../components/AppLayout.jsx'
import { useT } from '../i18n/I18nProvider.jsx'
import { useNavigate, useSearchParams } from '../lib/router.jsx'
import { useAppContext } from '../store/AppContext'
import { decideApproval, fetchApprovals, subscribeToApprovalEvents } from '../lib/approvalClient'
import { approvalDecisionNoticeKey, approvalErrorKey } from '../lib/approvalErrorPresentation.js'

const RISK_TONE = {
  high: { dot: 'bg-danger', text: 'text-danger', border: 'border-danger/40' },
  medium: { dot: 'bg-warning', text: 'text-warning', border: 'border-warning/40' },
  low: { dot: 'bg-ink-fade', text: 'text-ink-fade', border: 'border-ink-fade/40' },
}

const TOOL_ICON = {
  bash_exec: Terminal,
  write_file: FilePen,
  edit_file: FileText,
  apply_patch: FileText,
  fetch_url: Globe,
  browser_click: MousePointerClick,
  browser_type: MousePointerClick,
}

function formatTime(ts) {
  if (!ts) return ''
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return ''
  }
}

export function ApprovalCard({ approval, onDecide, onOpenOrigin = null, highlighted = false, busy, t }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(() => JSON.stringify(approval.args ?? {}, null, 2))
  const [jsonError, setJsonError] = useState(null)

  const tone = RISK_TONE[approval.risk] || RISK_TONE.low
  const Icon = TOOL_ICON[approval.toolName] || ShieldAlert
  const metadataSource = approval.metadataSource === 'declared' ? 'declared' : 'fallback'
  const editable = approval.toolName !== 'permission_mode_change'
  const hasOriginLink = Boolean(onOpenOrigin && (approval.jobId || approval.sessionId))

  const submitEdit = () => {
    let parsed
    try {
      parsed = JSON.parse(draft)
    } catch {
      setJsonError(t('approvals.errors.invalidArguments'))
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setJsonError(t('approvals.inbox.jsonMustBeObject'))
      return
    }
    setJsonError(null)
    onDecide(approval.id, 'edit', parsed)
  }

  return (
    <motion.div
      id={`approval-card-${approval.id}`}
      data-approval-id={approval.id}
      data-highlighted={highlighted ? 'true' : undefined}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      className={`p-4 border rounded-md bg-paper ${tone.border} ${highlighted ? 'ring-2 ring-focus/40' : ''}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <Icon className={`w-4 h-4 mt-1 shrink-0 ${tone.text}`} />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-[0.8125rem] text-ink truncate">{approval.toolName}</span>
              <span className={`inline-flex items-center gap-1 font-mono text-[0.5625rem] tracking-wider uppercase ${tone.text}`}>
                <span className={`w-1.5 h-1.5 rounded-full ${tone.dot}`} />
                {t(`approvals.risk.${approval.risk}`)}
              </span>
              <span
                data-testid="approval-risk-source"
                className="font-mono text-[0.5625rem] text-ink-fade"
              >
                {t('approvals.source.label')}: {t(`approvals.source.${metadataSource}`)}
              </span>
            </div>
            {approval.reason && (
              <p className="font-semibold text-sm text-ink-soft mt-1">{approval.reason}</p>
            )}
            <p className="font-mono text-[0.625rem] text-ink-fade mt-1">
              {t(`approvals.origin.${approval.origin}`)} · {formatTime(approval.createdAt)}
            </p>
          </div>
        </div>
        {hasOriginLink && (
          <button
            type="button"
            data-testid="approval-open-origin"
            onClick={() => onOpenOrigin(approval)}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-ink/15 px-2.5 text-xs text-ink-soft transition-colors hover:border-ink/30 hover:text-ink"
          >
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
            {approval.jobId ? t('approvals.inbox.openJob') : t('approvals.inbox.openSession')}
          </button>
        )}
      </div>

      {editing ? (
        <div className="mt-3">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={Math.min(14, Math.max(4, draft.split('\n').length))}
            spellCheck={false}
            className="w-full font-mono text-xs p-2.5 border border-ink/30 rounded bg-paper text-ink resize-y"
          />
          {jsonError && (
            <p className="font-semibold text-sm text-danger mt-1">{jsonError}</p>
          )}
        </div>
      ) : (
        <pre className="mt-3 p-2.5 border border-ink/20 rounded bg-paper/60 font-mono text-xs text-ink-soft overflow-x-auto max-h-48">
          {JSON.stringify(approval.args ?? {}, null, 2)}
        </pre>
      )}

      <div className="flex items-center gap-2 mt-3">
        {editing ? (
          <>
            <button
              type="button"
              onClick={submitEdit}
              disabled={busy}
              className="h-8 px-3 border border-success/60 rounded-md font-semibold text-sm text-success hover:bg-success/10 transition-colors flex items-center gap-1.5 disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5" />
              {t('approvals.inbox.approveEdited')}
            </button>
            <button
              type="button"
              onClick={() => { setEditing(false); setJsonError(null); setDraft(JSON.stringify(approval.args ?? {}, null, 2)) }}
              disabled={busy}
              className="h-8 px-3 border border-dashed border-ink-fade/60 rounded-md font-semibold text-sm text-ink-soft hover:border-ink-fade transition-colors disabled:opacity-50"
            >
              {t('approvals.inbox.cancelEdit')}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => onDecide(approval.id, 'approve')}
              disabled={busy}
              className="h-8 px-3 border border-success/60 rounded-md font-semibold text-sm text-success hover:bg-success/10 transition-colors flex items-center gap-1.5 disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5" />
              {t('approvals.inbox.approve')}
            </button>
            <button
              type="button"
              onClick={() => onDecide(approval.id, 'deny')}
              disabled={busy}
              className="h-8 px-3 border border-danger/60 rounded-md font-semibold text-sm text-danger hover:bg-danger/10 transition-colors flex items-center gap-1.5 disabled:opacity-50"
            >
              <X className="w-3.5 h-3.5" />
              {t('approvals.inbox.deny')}
            </button>
            {editable && (
              <button
                type="button"
                onClick={() => setEditing(true)}
                disabled={busy}
                className="h-8 px-3 border border-dashed border-ink-fade/60 rounded-md font-semibold text-sm text-ink-soft hover:border-ink-fade transition-colors flex items-center gap-1.5 disabled:opacity-50"
              >
                <Pencil className="w-3.5 h-3.5" />
                {t('approvals.inbox.edit')}
              </button>
            )}
          </>
        )}
      </div>
    </motion.div>
  )
}

export default function ApprovalsInbox() {
  const { t } = useT()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { dispatch } = useAppContext()
  const focusedApprovalId = String(searchParams.get('id') || '').trim()
  const scrolledFocusRef = useRef('')
  const [approvals, setApprovals] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [busyIds, setBusyIds] = useState(() => new Set())

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const list = await fetchApprovals({ status: 'pending' })
      setApprovals(list)
      setError(null)
    } catch (err) {
      setError(approvalErrorKey(err))
    } finally {
      setLoading(false)
    }
  }, [])

  // 首次加载 + 订阅 SSE。SSE 只当作「该刷新了」的信号,数据仍走 REST 拉取。
  useEffect(() => {
    let alive = true
    const refresh = () => { if (alive) load() }
    // 推迟到 microtask,避免在 effect 体里同步 setState 触发级联渲染
    Promise.resolve().then(refresh)
    let source
    try {
      source = { close: subscribeToApprovalEvents(refresh) }
    } catch {
      // SSE 不可用时退化为手动刷新,不阻断页面
    }
    return () => {
      alive = false
      try { source?.close() } catch { /* noop */ }
    }
  }, [load])

  useEffect(() => {
    if (!focusedApprovalId || scrolledFocusRef.current === focusedApprovalId) return
    if (!approvals.some((item) => String(item.id) === focusedApprovalId)) return
    scrolledFocusRef.current = focusedApprovalId
    document.getElementById(`approval-card-${focusedApprovalId}`)?.scrollIntoView?.({
      behavior: 'smooth',
      block: 'center',
    })
  }, [approvals, focusedApprovalId])

  const handleOpenOrigin = useCallback((approval) => {
    if (approval?.jobId) {
      navigate(`/tasks?job=${encodeURIComponent(approval.jobId)}`)
      return
    }
    if (approval?.sessionId) {
      dispatch({ type: 'SWITCH_SESSION', payload: approval.sessionId })
      navigate('/chat')
    }
  }, [dispatch, navigate])

  const handleDecide = useCallback(async (id, decision, args) => {
    setBusyIds((prev) => {
      const next = new Set(prev)
      next.add(id)
      return next
    })
    let removedItem = null
    let removedIndex = -1
    setApprovals((prev) => {
      removedIndex = prev.findIndex((a) => a.id === id)
      removedItem = removedIndex >= 0 ? prev[removedIndex] : null
      return prev.filter((a) => a.id !== id)
    })
    try {
      const result = await decideApproval(id, decision, args)
      setError(approvalDecisionNoticeKey(result))
    } catch (err) {
      if (removedItem) {
        setApprovals((prev) => {
          if (prev.some((a) => a.id === id)) return prev
          const next = [...prev]
          const insertAt = removedIndex >= 0 ? Math.min(removedIndex, next.length) : 0
          next.splice(insertAt, 0, removedItem)
          return next
        })
      }
      setError(approvalErrorKey(err))
    } finally {
      setBusyIds((prev) => {
        if (!prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }, [])

  const counts = useMemo(() => ({
    total: approvals.length,
    high: approvals.filter((a) => a.risk === 'high').length,
  }), [approvals])

  return (
    <AppLayout className="h-screen flex bg-paper overflow-hidden" mainAs="main" mainClassName="flex-1 p-8 overflow-y-auto">
        <div className="flex items-end justify-between mb-6">
          <div>
            <span className="font-mono text-[0.5625rem] tracking-[0.22em] uppercase text-ink-fade">APPROVALS</span>
            <h1 className="font-semibold text-page text-ink mt-1.5">{t('approvals.inbox.title')}</h1>
            <p className="font-semibold text-base text-ink-soft mt-1">{t('approvals.inbox.subtitle')}</p>
          </div>
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="h-9 px-4 border border-dashed border-ink-fade/60 rounded-md font-semibold text-sm text-ink-soft hover:border-ink-fade transition-colors flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            {t('approvals.inbox.refresh')}
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3.5 mb-5 max-w-md">
          <div className="p-3.5 border border-ink/30 rounded-md bg-paper">
            <span className="font-mono text-[0.5625rem] tracking-wider text-ink-fade">{t('approvals.inbox.statPending')}</span>
            <div className="font-semibold text-[1.625rem] text-ink mt-1.5">{counts.total}</div>
          </div>
          <div className="p-3.5 border border-ink/30 rounded-md bg-paper">
            <span className="font-mono text-[0.5625rem] tracking-wider text-danger">{t('approvals.inbox.statHighRisk')}</span>
            <div className="font-semibold text-[1.625rem] text-ink mt-1.5">{counts.high}</div>
          </div>
        </div>

        {error && (
          <div className="mb-4 px-4 py-2.5 border border-dashed border-accent/60 rounded-md font-semibold text-sm text-accent-ink">
            {t(error)}
          </div>
        )}

        {approvals.length === 0 && !loading ? (
          <div className="py-16 text-center">
            <ShieldAlert className="w-8 h-8 text-ink-fade mx-auto mb-3" />
            <p className="font-semibold text-base text-ink-soft">{t('approvals.inbox.empty')}</p>
            <p className="font-semibold text-sm text-ink-fade mt-1">{t('approvals.inbox.emptyHint')}</p>
          </div>
        ) : (
          <div className="flex flex-col gap-3 max-w-3xl">
            {approvals.map((approval) => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                onDecide={handleDecide}
                onOpenOrigin={handleOpenOrigin}
                highlighted={focusedApprovalId === String(approval.id)}
                busy={busyIds.has(approval.id)}
                t={t}
              />
            ))}
          </div>
        )}
    </AppLayout>
  )
}
