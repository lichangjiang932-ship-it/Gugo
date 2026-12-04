import { useEffect, useMemo, useState } from 'react'
import { Check, ChevronDown, Clock, Cpu, FileDiff, Layers, Undo2, Wrench } from 'lucide-react'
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

function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0)
  if (n < 1000) return `${Math.round(n)}ms`
  const sec = n / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}m ${s}s`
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

export default function SessionStatsView({ messages = [], sessionId = '', t }) {
  const stats = useMemo(() => computeSessionStats(messages), [messages])
  const [snapshots, setSnapshots] = useState([])
  const [snapLoading, setSnapLoading] = useState(false)

  useEffect(() => {
    if (!sessionId) return undefined
    let cancelled = false
    Promise.resolve()
      .then(() => {
        if (!cancelled) setSnapLoading(true)
        return listSessionSnapshotsApi(sessionId)
      })
      .then((res) => {
        if (cancelled) return
        setSnapshots(deduplicateLatestSnapshots(res?.snapshots || []))
        setSnapLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        setSnapshots([])
        setSnapLoading(false)
      })
    return () => { cancelled = true }
  }, [sessionId, messages.length])

  const maxTurnDuration = Math.max(1, ...stats.turns.map((item) => item.durationMs))
  const maxToolCount = Math.max(1, ...stats.tools.map((item) => item.count))

  if (stats.turnCount === 0) {
    return (
      <div className="chat-stats-view flex-1 overflow-y-auto px-4 py-8 sm:px-6" data-testid="session-stats-view">
        <div className="mx-auto max-w-[820px] py-12 text-center text-sm text-ink-fade">
          {t('chatMessages.statsEmpty')}
        </div>
      </div>
    )
  }

  return (
    <div className="chat-stats-view flex-1 overflow-y-auto px-4 py-4 sm:px-6" data-testid="session-stats-view">
      <div className="mx-auto flex max-w-[820px] flex-col gap-5">
        <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
          <div className="chat-stats-kpi">
            <div className="chat-stats-kpi-label"><Layers className="h-3.5 w-3.5" aria-hidden="true" />{t('chatMessages.statsTurns')}</div>
            <div className="chat-stats-kpi-value">{stats.turnCount}</div>
          </div>
          <div className="chat-stats-kpi">
            <div className="chat-stats-kpi-label"><Clock className="h-3.5 w-3.5" aria-hidden="true" />{t('chatMessages.statsTotalDuration')}</div>
            <div className="chat-stats-kpi-value">{formatDuration(stats.totalDurationMs)}</div>
          </div>
          <div className="chat-stats-kpi">
            <div className="chat-stats-kpi-label"><Wrench className="h-3.5 w-3.5" aria-hidden="true" />{t('chatMessages.statsToolCalls')}</div>
            <div className="chat-stats-kpi-value">
              {stats.totalToolCalls}
              {stats.toolSuccessRate !== null && (
                <span className="ml-1.5 text-xs font-normal text-ink-fade">{stats.toolSuccessRate}%</span>
              )}
            </div>
          </div>
          <div className="chat-stats-kpi">
            <div className="chat-stats-kpi-label"><Cpu className="h-3.5 w-3.5" aria-hidden="true" />{t('chatMessages.statsTokens')}</div>
            <div className="chat-stats-kpi-value">
              {formatCompact(stats.totalInputTokens)} / {formatCompact(stats.totalOutputTokens)}
            </div>
          </div>
          <div className="chat-stats-kpi">
            <div className="chat-stats-kpi-label"><Check className="h-3.5 w-3.5" aria-hidden="true" />{t('chatMessages.statsCacheHit')}</div>
            <div className="chat-stats-kpi-value">
              {stats.cacheHitRate !== null ? (
                <>
                  <span className="text-success">{stats.cacheHitRate}%</span>
                  <span className="ml-1.5 text-xs font-normal text-ink-fade">
                    {formatCompact(stats.totalCacheHitTokens)}
                  </span>
                </>
              ) : '—'}
            </div>
          </div>
        </section>

        {(snapLoading || snapshots.length > 0) && (
          <section className="chat-stats-section">
            <h3 className="chat-stats-section-title">
              {t('chatMessages.statsFileSnapshotsTitle', { count: snapshots.length })}
            </h3>
            {snapLoading && snapshots.length === 0 ? (
              <div className="text-xs text-ink-fade">{t('common.loading')}</div>
            ) : (
              <div className="flex flex-col gap-2">
                {snapshots.map((snapshot) => (
                  <SnapshotDiffRow key={snapshot.id} snapshot={snapshot} t={t} />
                ))}
              </div>
            )}
          </section>
        )}

        {stats.tools.length > 0 && (
          <section className="chat-stats-section">
            <h3 className="chat-stats-section-title">{t('chatMessages.statsToolBreakdown')}</h3>
            <div className="flex flex-col gap-2">
              {stats.tools.slice(0, 12).map((tool) => (
                <div key={tool.name} className="chat-stats-bar-row">
                  <span className="w-36 shrink-0 truncate font-mono text-xs text-ink">{tool.name}</span>
                  <div className="chat-stats-bar-track">
                    <div
                      className="chat-stats-bar-fill"
                      style={{ width: `${Math.max(6, Math.round((tool.count / maxToolCount) * 100))}%` }}
                    />
                  </div>
                  <span className="w-24 shrink-0 text-right font-mono text-xs text-ink-fade tabular-nums">
                    {tool.count}×{tool.errors > 0 ? ` (${tool.errors}!)` : ''}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="chat-stats-section">
          <h3 className="chat-stats-section-title">{t('chatMessages.statsTurnLatency')}</h3>
          <div className="flex flex-col gap-2">
            {stats.turns.map((turn) => (
              <div key={turn.id} className="chat-stats-bar-row">
                <span className="w-10 shrink-0 font-mono text-xs text-ink-fade">#{turn.index}</span>
                <span className="w-40 shrink-0 truncate text-xs text-ink-soft" title={turn.prompt}>
                  {turn.prompt || turn.modelName || '—'}
                </span>
                <div className="chat-stats-bar-track">
                  <div
                    className={`chat-stats-bar-fill ${turn.failed ? 'is-error' : ''}`}
                    style={{ width: `${Math.max(4, Math.round((turn.durationMs / maxTurnDuration) * 100))}%` }}
                  />
                </div>
                <span className="w-36 shrink-0 text-right font-mono text-xs text-ink-fade tabular-nums">
                  {formatDuration(turn.durationMs)} · {turn.toolCount}t
                  {turn.cacheHitRate !== null && (
                    <span className="ml-1.5 text-success">{turn.cacheHitRate}%</span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  )
}
