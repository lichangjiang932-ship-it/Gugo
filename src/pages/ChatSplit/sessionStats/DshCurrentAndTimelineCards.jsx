/**
 * Current Context stacked-bar card & Context Timeline chart + Turn Inspector
 * adapted from bowenliang123/dsh-context (Apache-2.0).
 */
import { useState } from 'react'
import { BarChart3, Gauge, Scissors } from 'lucide-react'
import {
  DshLegend,
  DshStackedBar,
} from './DshPrimitives.jsx'
import {
  DSH_CAT_COLOR,
  formatCompact,
  formatDurationShort,
} from './dshFormatters.js'

const ROWS_PER_PAGE = 10
const CHART_PLOT_HEIGHT = 112
const BAR_STEP_PX = 18
const unknown = (t) => t('usage.diagnosticUnknown')

function numberText(value, t) {
  return value === null || value === undefined ? unknown(t) : value.toLocaleString()
}

function percentText(ratio) {
  const format = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 })
  return ratio > 0 && ratio < 0.001 ? `<${format.format(0.001)}` : format.format(ratio)
}

export function DshCurrentContextCard({ composition, t }) {
  const [hoverKey, setHoverKey] = useState(null)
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

  const labels = {
    system: t('chatMessages.dshCatSystem'),
    tools: t('chatMessages.dshCatTools'),
    user: t('chatMessages.dshCatUser'),
    inject: t('chatMessages.dshCatInject'),
    assistant: t('chatMessages.dshCatAssistant'),
    tool: t('chatMessages.dshCatToolResults'),
  }
  const occupancyText = composition.window === null
    ? unknown(t)
    : percentText(composition.tokens / composition.window)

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

      <div className="lc-overview-num">
        <b>{formatCompact(composition.tokens)}</b>
        <span>
          {composition.window
            ? `/ ${formatCompact(composition.window)} tokens`
            : t('chatMessages.statsContextScope')}
        </span>
        {composition.pct !== null ? (
          <span className="lc-overview-pct">
            <b>{`${composition.pct.toFixed(1)}%`}</b>
            {t('chatMessages.dshOfContextUsed')}
          </span>
        ) : null}
      </div>

      <DshStackedBar
        parts={composition.parts}
        max={composition.window}
        height={16}
        hoverKey={hoverKey}
        onHoverKey={setHoverKey}
        reserve={composition.reserve}
        labels={labels}
        t={t}
      />
      <DshLegend parts={composition.parts} hoverKey={hoverKey} onHoverKey={setHoverKey} labels={labels} />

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

      {composition.wireCounts ? (
        <p className="chat-stats-note mt-1.5">
          {t('chatMessages.statsRequestShape', {
            messages: numberText(composition.wireCounts.messages, t),
            tools: numberText(composition.wireCounts.toolDefinitions, t),
          })}
        </p>
      ) : null}
    </section>
  )
}

export function DshTimelineCard({ stats, t }) {
  const [mode, setMode] = useState('total')
  const [showDuration, setShowDuration] = useState(true)
  const [selectedIndex, setSelectedIndex] = useState(null)
  const [hoverIndex, setHoverIndex] = useState(null)
  const [barHoverKey, setBarHoverKey] = useState(null)
  const [shownRows, setShownRows] = useState(ROWS_PER_PAGE)

  const points = stats.timelinePoints || []
  const labels = {
    system: t('chatMessages.dshCatSystem'),
    tools: t('chatMessages.dshCatTools'),
    user: t('chatMessages.dshCatUser'),
    assistant: t('chatMessages.dshCatAssistant'),
    tool: t('chatMessages.dshCatToolResults'),
  }

  const maxTokens = points.reduce((best, point) => {
    const val = mode === 'delta' ? Math.abs(point.deltaTokens) : point.displayTokens
    return Math.max(best, val)
  }, 0)
  const maxDuration = points.reduce((best, point) => Math.max(best, point.durationMs || 0), 0)
  const activePoint = (hoverIndex !== null ? points[hoverIndex] : null)
    || (selectedIndex !== null ? points[selectedIndex] : null)
    || points[points.length - 1]
    || null

  const chartWidth = Math.max(points.length * BAR_STEP_PX, 120)
  const durationPolyline = showDuration && maxDuration > 0 && points.length > 0
    ? points
      .map((point, idx) => {
        const x = idx * BAR_STEP_PX + 7
        const y = CHART_PLOT_HEIGHT - ((point.durationMs || 0) / maxDuration) * (CHART_PLOT_HEIGHT - 8)
        return `${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')
    : ''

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
              onClick={() => setMode('total')}
            >
              {t('chatMessages.dshModeTotal')}
            </button>
            <button
              type="button"
              className={`lc-gran-btn${mode === 'delta' ? ' lc-gran-on' : ''}`}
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

      {points.length > 0 && maxTokens > 0 ? (
        <div className="lc-chartrow" data-testid="dsh-timeline-chart">
          <div className="lc-axis" aria-hidden="true">
            <span className="lc-axis-top">{formatCompact(maxTokens)}</span>
            <span className="lc-axis-mid">{formatCompact(maxTokens / 2)}</span>
            <span className="lc-axis-bot">0</span>
          </div>
          <div className="lc-chart-wrap">
            <div className="lc-chart-scroll">
              <div className="lc-chart" style={{ minWidth: `${chartWidth}px` }}>
                <div className="lc-grid lc-grid-top" />
                <div className="lc-grid lc-grid-mid" />
                <div className="lc-grid lc-grid-zero" />
                {points.map((point, idx) => {
                  const val = mode === 'delta' ? Math.abs(point.deltaTokens) : point.displayTokens
                  const heightPct = maxTokens > 0 ? Math.max(val > 0 ? 4 : 0, (val / maxTokens) * 100) : 0
                  const isSelected = activePoint?.id === point.id
                  const isNegativeDelta = mode === 'delta' && point.deltaTokens < 0
                  return (
                    <button
                      key={point.id}
                      type="button"
                      className={`lc-bar${isSelected ? ' lc-bar-selected' : ''}`}
                      aria-label={`#${point.index} ${formatCompact(val)}`}
                      onClick={() => setSelectedIndex(idx)}
                      onMouseEnter={() => setHoverIndex(idx)}
                      onMouseLeave={() => setHoverIndex(null)}
                    >
                      {point.compactedBefore ? (
                        <span className="lc-compact-flag" title={t('chatMessages.dshEventCompact')}>
                          <Scissors className="h-3 w-3" aria-hidden="true" />
                        </span>
                      ) : null}
                      <span className="lc-bar-stack" style={{ height: `${heightPct}%` }}>
                        {isNegativeDelta ? (
                          <span style={{ height: '100%', background: 'var(--dsh-danger)' }} />
                        ) : point.parts.length > 0 ? (
                          point.parts.map((part) => (
                            <span
                              key={part.key}
                              style={{
                                height: `${point.displayTokens > 0 ? (part.value / point.displayTokens) * 100 : 0}%`,
                                background: DSH_CAT_COLOR[part.key],
                              }}
                            />
                          ))
                        ) : (
                          <span style={{ height: '100%', background: 'var(--dsh-blue)' }} />
                        )}
                      </span>
                    </button>
                  )
                })}
                {durationPolyline ? (
                  <svg
                    className="lc-duration"
                    width={chartWidth}
                    height={CHART_PLOT_HEIGHT}
                    viewBox={`0 0 ${chartWidth} ${CHART_PLOT_HEIGHT}`}
                    aria-hidden="true"
                  >
                    <polyline className="lc-dur-halo" points={durationPolyline} />
                    <polyline points={durationPolyline} />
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
            {activePoint.failed ? <span className="text-xs text-danger">{t('chatMessages.statsTurnFailed')}</span> : null}
          </div>
          <div className="lc-turn-pills">
            <span className="lc-turn-pill">
              {t('chatMessages.statsInputTokens')} <b>{formatCompact(activePoint.inputTokens)}</b>
            </span>
            <span className="lc-turn-pill">
              {t('chatMessages.statsOutputTokens')} <b>{formatCompact(activePoint.outputTokens)}</b>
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
          {activePoint.parts.length > 0 ? (
            <div className="mt-2">
              <DshStackedBar
                parts={activePoint.parts}
                height={10}
                hoverKey={barHoverKey}
                onHoverKey={setBarHoverKey}
                labels={labels}
                t={t}
              />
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
            {turn.failed ? <span className="text-xs text-danger">{t('chatMessages.statsTurnFailed')}</span> : null}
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
