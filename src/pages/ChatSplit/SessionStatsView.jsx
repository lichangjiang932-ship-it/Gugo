import { useEffect, useMemo, useState } from 'react'
import { Check, ChevronDown, FileDiff, Undo2 } from 'lucide-react'
import SessionStatsSections, { StatsListMore } from './SessionStatsSections.jsx'
import './sessionStats/dshStats.css'
import { computeSessionStats, deduplicateLatestSnapshots } from '../../lib/sessionStats.js'
import {
  getSnapshotDiffApi,
  listSessionSnapshotsApi,
  restoreSingleSnapshotApi,
} from '../../lib/fileSnapshotClient.js'

function formatCompact(value) {
  const num = Number(value) || 0
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`
  return String(Math.round(num))
}

function basename(filePath) {
  const parts = String(filePath || '').replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] || String(filePath || '')
}

function SnapshotDiffRow({ snapshot, t }) {
  const [open, setOpen] = useState(false)
  const [diffState, setDiffState] = useState({ loading: false, data: null, error: '' })
  const [undoState, setUndoState] = useState({ phase: 'idle', message: '' })

  const toggleDiff = async () => {
    const nextOpen = !open
    setOpen(nextOpen)
    if (!nextOpen || diffState.data || diffState.loading) return
    setDiffState({ loading: true, data: null, error: '' })
    try {
      const res = await getSnapshotDiffApi(snapshot.id)
      setDiffState({ loading: false, data: res?.diff || null, error: '' })
    } catch (err) {
      setDiffState({ loading: false, data: null, error: err?.message || t('chatMessages.statsDiffFailed') })
    }
  }

  const runRestore = async () => {
    setUndoState({ phase: 'working', message: '' })
    try {
      const res = await restoreSingleSnapshotApi(snapshot.id)
      const msg = res?.action === 'deleted'
        ? t('chatMessages.statsUndoDeleted')
        : t('chatMessages.statsUndoRestored')
      setUndoState({ phase: 'done', message: msg })
      setDiffState({ loading: false, data: null, error: '' })
    } catch (err) {
      setUndoState({ phase: 'error', message: err?.message || t('chatMessages.rewindFailed') })
    }
  }

  const diff = diffState.data

  return (
    <div className="chat-stats-file-card" data-testid="stats-snapshot-row">
      <div className="chat-stats-file-head">
        <button
          type="button"
          onClick={toggleDiff}
          aria-expanded={open}
          data-testid="stats-snapshot-toggle-diff"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-ink-fade transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
          <FileDiff className="h-3.5 w-3.5 shrink-0 text-ink-fade" aria-hidden="true" />
          <span className="truncate text-xs font-medium text-ink" title={snapshot.filePath}>
            {basename(snapshot.filePath)}
          </span>
          <span className="hidden truncate font-mono text-xs text-ink-fade sm:inline">
            {snapshot.filePath}
          </span>
          {diff && !diff.binary && (
            <span className="ml-auto shrink-0 font-mono text-xs tabular-nums">
              <span className="text-success">+{diff.additions}</span>
              {' '}
              <span className="text-danger">−{diff.deletions}</span>
            </span>
          )}
        </button>
        <div className="ml-2 flex shrink-0 items-center gap-1.5 text-xs">
          {undoState.phase === 'confirm' ? (
            <>
              <button
                type="button"
                onClick={runRestore}
                data-testid="stats-snapshot-undo-confirm"
                className="rounded px-1.5 py-0.5 text-danger hover:bg-danger/10"
              >
                {t('chatMessages.rewindConfirm')}
              </button>
              <button
                type="button"
                onClick={() => setUndoState({ phase: 'idle', message: '' })}
                className="text-ink-fade hover:text-ink"
              >
                {t('chatMessages.rewindCancel')}
              </button>
            </>
          ) : undoState.phase === 'done' || undoState.phase === 'error' ? (
            <span className={`inline-flex items-center gap-1 ${undoState.phase === 'error' ? 'text-danger' : 'text-success'}`}>
              {undoState.phase === 'done' && <Check className="h-3 w-3" aria-hidden="true" />}
              {undoState.message}
            </span>
          ) : (
            <button
              type="button"
              disabled={undoState.phase === 'working'}
              onClick={() => setUndoState({ phase: 'confirm', message: '' })}
              data-testid="stats-snapshot-undo"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-fade hover:bg-ink/5 hover:text-ink"
            >
              <Undo2 className="h-3 w-3" aria-hidden="true" />
              {undoState.phase === 'working' ? t('chatMessages.rewindingFiles') : t('chatMessages.statsUndoFile')}
            </button>
          )}
        </div>
      </div>

      {open && (
        <div className="chat-stats-diff-body" data-testid="stats-snapshot-diff">
          {diffState.loading && <div className="px-3 py-2 text-xs text-ink-fade">{t('common.loading')}</div>}
          {diffState.error && <div className="px-3 py-2 text-xs text-danger">{diffState.error}</div>}
          {diff?.binary && (
            <div className="px-3 py-2 font-mono text-xs text-ink-fade">
              {t('chatMessages.statsBinaryFileDiff', {
                before: formatCompact(diff.beforeBytes),
                after: formatCompact(diff.afterBytes),
              })}
            </div>
          )}
          {diff && !diff.binary && diff.lines.length === 0 && (
            <div className="px-3 py-2 text-xs text-ink-fade">{t('chatMessages.statsNoTextDiff')}</div>
          )}
          {diff && !diff.binary && diff.lines.length > 0 && (
            <pre className="chat-stats-diff-pre">
              {diff.lines.map((line, idx) => (
                <div key={idx} className={`chat-stats-diff-line is-${line.type}`}>
                  <span className="chat-stats-diff-sign">
                    {line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}
                  </span>
                  <span className="chat-stats-diff-text">{line.text}</span>
                </div>
              ))}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

const SNAPSHOT_PAGE_SIZE = 10
const EMPTY_MESSAGES = []

function SnapshotList({ sessionId, messageCount, lastTurnCompletedAt, t }) {
  const [result, setResult] = useState(null)
  const [shown, setShown] = useState(SNAPSHOT_PAGE_SIZE)

  useEffect(() => {
    let current = true
    listSessionSnapshotsApi(sessionId)
      .then((res) => {
        if (current) setResult({ snapshots: deduplicateLatestSnapshots(res?.snapshots), failed: false })
      })
      .catch(() => {
        if (current) setResult({ snapshots: [], failed: true })
      })
    return () => { current = false }
  }, [sessionId, messageCount, lastTurnCompletedAt])

  const snapshots = result?.snapshots ?? []
  return <section className="lc-card">
    <div className="lc-card-title">
      <span className="lc-card-title-text">
        <FileDiff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <h3>{t('chatMessages.statsFileSnapshotsTitle')}</h3>
      </span>
    </div>
    {!result && <p className="chat-stats-note" role="status">{t('common.loading')}</p>}
    {result?.failed && <p className="chat-stats-note" role="status">{t('chatMessages.statsSnapshotsFailed')}</p>}
    {result && !result.failed && snapshots.length === 0 && <p className="chat-stats-note">{t('chatMessages.statsSnapshotsEmpty')}</p>}
    {snapshots.length > 0 && <div className="flex flex-col gap-2">
      {snapshots.slice(0, shown).map((snapshot) => <SnapshotDiffRow key={snapshot.id} snapshot={snapshot} t={t} />)}
    </div>}
    <StatsListMore shown={shown} total={snapshots.length} onMore={() => setShown(shown + SNAPSHOT_PAGE_SIZE)} t={t} />
  </section>
}

export default function SessionStatsView({
  messages = EMPTY_MESSAGES,
  sessionId = '',
  recoveryOwnerScope = '',
  contextUsage = null,
  selectedModel = '',
  t,
}) {
  const stats = useMemo(
    () => computeSessionStats(messages, { contextUsage, activeModel: selectedModel }),
    [messages, contextUsage, selectedModel],
  )
  const scope = JSON.stringify([recoveryOwnerScope, sessionId])
  const list = Array.isArray(messages) ? messages : EMPTY_MESSAGES
  return (
    <div key={scope} className="chat-stats-view lc-root flex-1 overflow-y-auto px-4 py-4 sm:px-6" data-testid="session-stats-view">
      <div className="mx-auto flex max-w-[980px] flex-col gap-2.5">
        <SessionStatsSections stats={stats} t={t} files={sessionId ? (
          <SnapshotList sessionId={sessionId} messageCount={list.length} lastTurnCompletedAt={list.at(-1)?.meta?.turnCompletedAt} t={t} />
        ) : null} />
      </div>
    </div>
  )
}
