/**
 * Side-by-side Token Stats & Timing Stats Donut cards adapted from
 * bowenliang123/dsh-context (Apache-2.0).
 */
import { useState } from 'react'
import { Clock, Database } from 'lucide-react'
import {
  DshDonut,
  DshSliceList,
  DshTimingStrip,
} from './DshPrimitives.jsx'
import {
  DSH_CAT_COLOR,
  DSH_TIMING_COLOR,
  formatCompact,
  formatDurationShort,
  formatShare,
} from './dshFormatters.js'

const unknown = (t) => t('usage.diagnosticUnknown')

function numberText(value, t) {
  return value === null || value === undefined ? unknown(t) : value.toLocaleString()
}

function durationDetailText(value, t) {
  if (value === null || value === undefined) return unknown(t)
  if (value < 1000) return t('chatMessages.statsMilliseconds', { value: Math.round(value * 10) / 10 })
  const seconds = Math.floor(value / 100) / 10
  if (seconds < 60) return t('chatMessages.durationSeconds', { seconds })
  return t('chatMessages.durationMinutesSeconds', { minutes: Math.floor(seconds / 60), seconds: Math.floor(seconds) % 60 })
}

export default function DshTokenAndTimingCards({ stats, t }) {
  const [tokenHover, setTokenHover] = useState(null)
  const [timingHover, setTimingHover] = useState(null)

  const tokenLabels = {
    system: t('chatMessages.dshCatSystem'),
    tools: t('chatMessages.dshCatTools'),
    user: t('chatMessages.dshCatUser'),
    inject: t('chatMessages.dshCatInject'),
    toolCalls: t('chatMessages.dshCatToolCalls'),
    thinking: t('chatMessages.dshCatThinking'),
    answers: t('chatMessages.dshCatAnswers'),
  }
  const timingLabels = {
    ttft: t('chatMessages.dshTimeTtft'),
    reasoning: t('chatMessages.dshTimeReasoning'),
    text: t('chatMessages.dshTimeAnswers'),
    tools: t('chatMessages.dshTimeTools'),
    other: t('chatMessages.dshTimeOther'),
  }

  const tokenSegments = stats.tokenBreakdown.map((item) => ({
    key: item.key,
    color: DSH_CAT_COLOR[item.key],
    value: item.value,
  }))
  const tokenTotal = stats.totalTokens ?? 0
  const tokenRows = tokenSegments.map((seg) => ({
    key: seg.key,
    color: seg.color,
    label: tokenLabels[seg.key] || seg.key,
    pct: formatShare(seg.value, tokenTotal),
    sub: `≈${formatCompact(seg.value)}`,
  }))

  const { totalMs, slices, spans } = stats.timingBreakdown
  const timingSegments = slices
    .filter((slice) => slice.ms > 0)
    .map((slice) => ({
      key: slice.key,
      color: DSH_TIMING_COLOR[slice.key],
      value: slice.ms,
    }))
  const timingRows = slices.map((slice) => {
    const dur = totalMs > 0 ? formatDurationShort(slice.ms) : '—'
    const countLabel = slice.count > 0 ? ` · ${t('chatMessages.dshCountTimes', { count: slice.count })}` : ''
    return {
      key: slice.key,
      color: DSH_TIMING_COLOR[slice.key],
      label: timingLabels[slice.key] || slice.key,
      pct: formatShare(slice.ms, totalMs),
      sub: slice.ms > 0 ? `${dur}${countLabel}` : '—',
      dim: slice.ms === 0,
    }
  })

  return (
    <div className="lc-cols">
      <section className="lc-card lc-col-donut" data-testid="dsh-token-stats-card">
        <div className="lc-card-title">
          <span className="lc-card-title-text">
            <Database className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <h3>{t('chatMessages.statsReportedUsage')}</h3>
          </span>
          {stats.cacheHitPercent !== null ? (
            <span className="lc-card-rate">
              {t('chatMessages.dshCacheHit', { percent: stats.cacheHitPercent })}
            </span>
          ) : null}
        </div>

        <div className="lc-donut-row">
          <DshDonut
            segments={tokenSegments}
            size={96}
            centerTop={stats.totalTokens === null ? '—' : formatCompact(stats.totalTokens)}
            centerSub={t('chatMessages.dshTotalTokens')}
            hoverKey={tokenHover}
            onHoverKey={setTokenHover}
          />
          {tokenRows.length > 0 ? (
            <DshSliceList rows={tokenRows} hoverKey={tokenHover} onHoverKey={setTokenHover} />
          ) : (
            <p className="chat-stats-note">{t('chatMessages.statsUsageCoverage', { ...stats.coverage, total: stats.turnCount })}</p>
          )}
        </div>

        <dl className="lc-compact-dl">
          <div>
            <dt>{t('chatMessages.statsInputTokens')}</dt>
            <dd>{numberText(stats.totalInputTokens, t)}</dd>
          </div>
          <div>
            <dt>{t('chatMessages.statsOutputTokens')}</dt>
            <dd>{numberText(stats.totalOutputTokens, t)}</dd>
          </div>
          <div>
            <dt>{t('chatMessages.statsCacheReadTokens')}</dt>
            <dd>{numberText(stats.totalCacheHitTokens, t)}</dd>
          </div>
        </dl>
        <p className="chat-stats-note mt-1.5">
          {t('chatMessages.statsUsageCoverage', { ...stats.coverage, total: stats.turnCount })}
        </p>
      </section>

      <section className="lc-card lc-col-donut" data-testid="dsh-timing-stats-card">
        <div className="lc-card-title">
          <span className="lc-card-title-text">
            <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <h3>{t('chatMessages.statsTiming')}</h3>
          </span>
          {stats.tps !== null ? (
            <span className="lc-card-rate">{t('chatMessages.dshTps', { tps: stats.tps })}</span>
          ) : null}
        </div>

        <div className="lc-donut-row">
          <DshDonut
            segments={timingSegments}
            size={96}
            centerTop={stats.totalDurationMs !== null ? formatDurationShort(stats.totalDurationMs) : '—'}
            centerSub={t('chatMessages.dshActiveTime')}
            hoverKey={timingHover}
            onHoverKey={setTimingHover}
          />
          <DshSliceList rows={timingRows} hoverKey={timingHover} onHoverKey={setTimingHover} />
        </div>

        <DshTimingStrip
          spans={spans}
          hoverKey={timingHover}
          onHoverKey={setTimingHover}
          labels={timingLabels}
        />

        <dl className="lc-compact-dl">
          <div>
            <dt>{t('chatMessages.statsTotalDuration')}</dt>
            <dd>{durationDetailText(stats.totalDurationMs, t)}</dd>
          </div>
          <div>
            <dt>{t('chatMessages.statsAverageFirstReply')}</dt>
            <dd>{durationDetailText(stats.averageFirstReplyMs, t)}</dd>
          </div>
        </dl>
        <p className="chat-stats-note mt-1.5">
          {t('chatMessages.statsTimingCoverage', { ...stats.coverage, total: stats.turnCount })}
        </p>
      </section>
    </div>
  )
}
