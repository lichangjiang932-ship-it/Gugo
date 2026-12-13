/**
 * Request context, reported input timeline, and turn inspector
 * adapted from bowenliang123/dsh-context (Apache-2.0).
 */
import { useState } from 'react'
import { BarChart3, Gauge, Scissors } from 'lucide-react'
import { formatCompact, formatDurationShort } from './dshFormatters.js'

const ROWS_PER_PAGE = 10
const CHART_PLOT_HEIGHT = 112
const BAR_STEP_PX = 32
const unknown = (t) => t('usage.diagnosticUnknown')

function numberText(value, t) {
  return value === null || value === undefined ? unknown(t) : value.toLocaleString()
}

function percentText(ratio) {
  const format = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 })
  return ratio > 0 && ratio < 0.001 ? `<${format.format(0.001)}` : format.format(ratio)
}

export function DshCurrentContextCard({ composition, t }) {
  const title = t('chatMessages.statsLatestContext')
  if (!composition) {
    return (
      <section className="lc-card" data-testid="dsh-current-context-card">
        <div className="lc-card-title">
          <span className="lc-card-title-text">
            <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <h3>{title}</h3>
          </span>
        </div>
        <p className="chat-stats-note">{t('chatMessages.statsContextEmpty')}</p>
      </section>
    )
  }

  const occupancyText = composition.pct === null ? unknown(t) : percentText(composition.pct / 100)

  return (
    <section className="lc-card" data-testid="dsh-current-context-card">
      <div className="lc-card-title">
        <span className="lc-card-title-text">
          <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <h3>{title}</h3>
        </span>
        <span className="lc-card-sub">
          {t('chatMessages.statsRoundNumber', { value: composition.turnIndex })}
          {composition.modelName ? <> · <bdi>{composition.modelName}</bdi></> : null}
        </span>
      </div>

      {composition.pct !== null ? (
        <div className="lc-stacked" style={{ height: 16 }} aria-hidden="true">
          <div style={{ width: `${Math.min(100, composition.pct)}%`, background: 'var(--dsh-blue)' }} />
        </div>
      ) : null}

      <dl className="lc-compact-dl">
        <div>
          <dt>{t('chatMessages.statsContextReportedInput')}</dt>
          <dd>{numberText(composition.reportedInputTokens, t)}</dd>
        </div>
        <div>
          <dt>{t('chatMessages.statsContextEstimatedInput')}</dt>
          <dd>{numberText(composition.estimatedInputTokens, t)}</dd>
        </div>
        <div>
          <dt>{t('chatMessages.statsContextWindow')}</dt>
          <dd>{numberText(composition.window, t)}</dd>
        </div>
        <div>
          <dt>{t(composition.isEstimated ? 'chatMessages.statsContextEstimatedOccupancy' : 'chatMessages.statsContextOccupancy')}</dt>
          <dd>{occupancyText}</dd>
        </div>
      </dl>

      <p className="chat-stats-note mt-1.5">
        {composition.wireCounts ? t('chatMessages.statsRequestShape', {
          messages: numberText(composition.wireCounts.messages, t),
          tools: numberText(composition.wireCounts.toolDefinitions, t),
        }) : t('chatMessages.statsRequestShapeUnknown')}
        {' '}{t('chatMessages.statsRequestBreakdownUnknown')}
      </p>
    </section>
  )
}

function turnStatus(turn, t) {
  if (turn.approvalDenied) return <span className="lc-turn-row-badge">{t('chatMessages.statsTurnApprovalDenied')}</span>
  return turn.failed ? <span className="text-xs text-danger">{t('chatMessages.statsTurnFailed')}</span> : null
}

function durationSegments(points, maxDuration) {
  const segments = []
  let segment = null
  points.forEach((point, index) => {
    if (point.durationMs === null) {
      segment = null
      return
    }
    if (segment === null) {
      segment = []
      segments.push(segment)
    }
    const x = index * BAR_STEP_PX + (BAR_STEP_PX - 4) / 2
    const y = CHART_PLOT_HEIGHT - (point.durationMs / maxDuration) * (CHART_PLOT_HEIGHT - 8)
    segment.push({ x, y: y.toFixed(1) })
  })
  return segments
}

export function DshTimelineCard({ stats, t }) {
  const [mode, setMode] = useState('total')
  const [showDuration, setShowDuration] = useState(true)
  const [selectedIndex, setSelectedIndex] = useState(null)
  const [hoverIndex, setHoverIndex] = useState(null)
  const [shownRows, setShownRows] = useState(ROWS_PER_PAGE)

  const points = stats.timelinePoints
  const signed = mode === 'delta'
  const chartValue = (point) => mode === 'delta' ? point.deltaTokens : point.displayTokens
  const maxTokens = points.reduce((best, point) => {
    const value = chartValue(point)
    return value === null ? best : Math.max(best ?? 0, Math.abs(value))
  }, null)
  const maxDuration = points.reduce((best, point) => Math.max(best, point.durationMs || 0), 0)
  const activePoint = (hoverIndex !== null ? points[hoverIndex] : null)
    || (selectedIndex !== null ? points[selectedIndex] : null)
    || points[points.length - 1]
    || null

  const chartWidth = Math.max(points.length * BAR_STEP_PX, 120)
  const durationLines = showDuration && maxDuration > 0 ? durationSegments(points, maxDuration) : []

  return (
    <section className="lc-card" data-testid="dsh-context-timeline-card">
      <div className="lc-card-title">
        <span className="lc-card-title-text">
          <BarChart3 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <h3>{t('chatMessages.statsTurnRecords')}</h3>
        </span>
        <div className="lc-timeline-ctl">
          <div className="lc-gran" role="group" aria-label={t('chatMessages.dshTimelineMode')}>
            <button
              type="button"
              className={`lc-gran-btn${mode === 'total' ? ' lc-gran-on' : ''}`}
              aria-pressed={mode === 'total'}
              onClick={() => setMode('total')}
            >
              {t('chatMessages.dshModeTotal')}
            </button>
            <button
              type="button"
              className={`lc-gran-btn${mode === 'delta' ? ' lc-gran-on' : ''}`}
              aria-pressed={mode === 'delta'}
              onClick={() => setMode('delta')}
            >
              {t('chatMessages.dshModeDelta')}
            </button>
          </div>
          {maxDuration > 0 ? (
            <button
              type="button"
              className={`lc-gran-btn lc-gran-single${showDuration ? ' lc-gran-on' : ''}`}
              onClick={() => setShowDuration((on) => !on)}
            >
              {t('chatMessages.dshDurationOverlay')}
            </button>
          ) : null}
        </div>
      </div>

      <p className="chat-stats-note">{t('chatMessages.statsTimelineScope')}</p>
      {maxTokens !== null ? (
        <div className="lc-chartrow" data-testid="dsh-timeline-chart">
          <div className="lc-axis" aria-hidden="true">
            <span className="lc-axis-top">{formatCompact(maxTokens)}</span>
            <span className="lc-axis-mid">{signed ? 0 : formatCompact(maxTokens / 2)}</span>
            <span className="lc-axis-bot">{signed ? formatCompact(-maxTokens) : 0}</span>
          </div>
          <div className="lc-chart-wrap">
            <div className="lc-chart-scroll">
              <div className="lc-chart" style={{ minWidth: `${chartWidth}px` }}>
                <div className="lc-grid lc-grid-top" />
                <div className="lc-grid lc-grid-mid" style={signed ? { borderTopStyle: 'solid' } : undefined} />
                <div className="lc-grid lc-grid-zero" />
                {points.map((point, idx) => {
                  const value = chartValue(point)
                  const heightPct = value ? Math.max(2, Math.abs(value) / maxTokens * (signed ? 50 : 100)) : 0
                  const placement = signed ? { position: 'absolute', [value < 0 ? 'top' : 'bottom']: '50%' } : {}
                  const isSelected = activePoint?.id === point.id
                  const color = value < 0 ? 'var(--dsh-danger)' : point.usageSource === 'legacy' ? 'var(--dsh-slate)' : 'var(--dsh-blue)'
                  return (
                    <button
                      key={point.id}
                      type="button"
                      className={`lc-bar${isSelected ? ' lc-bar-selected' : ''}`}
                      aria-label={`#${point.index} ${numberText(value, t)}${point.usageSource === 'legacy' ? ` · ${t('chatMessages.statsLastRequestOnly')}` : ''}`}
                      onClick={() => setSelectedIndex(idx)}
                      onMouseEnter={() => setHoverIndex(idx)}
                      onMouseLeave={() => setHoverIndex(null)}
                    >
                      {point.compactedBefore ? (
                        <span className="lc-compact-flag" title={t('chatMessages.dshEventCompact')}>
                          <Scissors className="h-3 w-3" aria-hidden="true" />
                        </span>
                      ) : null}
                      {value !== null ? (
                        <span className="lc-bar-stack" style={{ ...placement, height: `${heightPct}%`, background: color }} />
                      ) : null}
                    </button>
                  )
                })}
                {durationLines.length > 0 ? (
                  <svg
                    className="lc-duration"
                    width={chartWidth}
                    height={CHART_PLOT_HEIGHT}
                    viewBox={`0 0 ${chartWidth} ${CHART_PLOT_HEIGHT}`}
                    aria-hidden="true"
                  >
                    {durationLines.map(line => {
                      const [first] = line
                      if (line.length === 1) return <circle key={first.x} cx={first.x} cy={first.y} r="3" fill="var(--color-ink-soft)" />
                      const coords = line.map(({ x, y }) => `${x},${y}`).join(' ')
                      return <g key={first.x}>
                        <polyline className="lc-dur-halo" points={coords} />
                        <polyline points={coords} />
                      </g>
                    })}
                  </svg>
                ) : null}
              </div>
              <div className="lc-turns" style={{ minWidth: `${chartWidth}px` }}>
                {points.map((point, idx) => (
                  <button
                    key={point.id}
                    type="button"
                    className={`lc-turn${activePoint?.id === point.id ? ' lc-turn-on' : ''}`}
                    onClick={() => setSelectedIndex(idx)}
                  >
                    {point.index}
                  </button>
                ))}
              </div>
            </div>
          </div>
          {showDuration && maxDuration > 0 ? (
            <div className="lc-axis lc-axis-r" aria-hidden="true">
              <span className="lc-axis-top">{formatDurationShort(maxDuration)}</span>
              <span className="lc-axis-mid">{formatDurationShort(maxDuration / 2)}</span>
              <span className="lc-axis-bot">0</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {activePoint ? (
        <div className="lc-turn-inspector" data-testid="dsh-turn-inspector">
          <div className="lc-turn-inspector-head">
            <strong>{t('chatMessages.statsRoundNumber', { value: activePoint.index })}</strong>
            {activePoint.modelName ? <span className="lc-card-sub"><bdi>{activePoint.modelName}</bdi></span> : null}
            {activePoint.usageSource === 'legacy' ? <span className="lc-turn-row-badge">{t('chatMessages.statsLastRequestOnly')}</span> : null}
            {turnStatus(activePoint, t)}
          </div>
          <div className="lc-turn-pills">
            <span className="lc-turn-pill">
              {t('chatMessages.statsInputTokens')} <b>{numberText(activePoint.inputTokens, t)}</b>
            </span>
            <span className="lc-turn-pill">
              {t('chatMessages.statsOutputTokens')} <b>{numberText(activePoint.outputTokens, t)}</b>
            </span>
            {activePoint.cachePct !== null ? (
              <span className="lc-turn-pill">
                {t('chatMessages.dshCacheHit', { percent: activePoint.cachePct })}
              </span>
            ) : null}
            <span className="lc-turn-pill">
              {t('chatMessages.statsTurnDuration')} <b>{formatDurationShort(activePoint.durationMs)}</b>
            </span>
            <span className="lc-turn-pill">
              {t('chatMessages.statsToolCalls')} <b>{activePoint.toolCount}</b>
            </span>
          </div>
          {activePoint.prompt ? (
            <div className="lc-turn-prompt">
              <span className="lc-turn-prompt-tag">{t('chatMessages.dshIoUser')}</span>
              <bdi className="truncate">{activePoint.prompt}</bdi>
            </div>
          ) : null}
        </div>
      ) : null}

      <p className="chat-stats-note mt-3">{t('chatMessages.statsTurnCount', { count: stats.turnCount })}</p>
      <ol className="lc-turn-list" reversed start={stats.turnCount}>
        {stats.turns.slice(-shownRows).reverse().map((turn) => (
          <li
            key={turn.id}
            className={`lc-turn-row${activePoint?.id === turn.id ? ' is-active' : ''}`}
            onClick={() => setSelectedIndex(turn.index - 1)}
          >
            <span className="lc-turn-row-idx">#{turn.index}</span>
            <bdi className="lc-turn-row-prompt">{turn.prompt || turn.modelName || '—'}</bdi>
            {turn.usageSource === 'legacy' ? (
              <span className="lc-turn-row-badge">{t('chatMessages.statsLastRequestOnly')}</span>
            ) : null}
            {turnStatus(turn, t)}
            <span className="lc-turn-row-meta">
              {formatCompact(turn.inputTokens)} / {formatCompact(turn.outputTokens)} · {formatDurationShort(turn.durationMs)}
            </span>
          </li>
        ))}
      </ol>
      {shownRows < stats.turnCount ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-fade">
          <span>{t('chatMessages.statsRowsShown', { shown: shownRows, total: stats.turnCount })}</span>
          <button
            type="button"
            onClick={() => setShownRows((current) => current + ROWS_PER_PAGE)}
            className="chat-stats-more"
          >
            {t('chatMessages.statsShowMore')}
          </button>
        </div>
      ) : null}
    </section>
  )
}
