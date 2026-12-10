import DshContextStatsCard from './sessionStats/DshContextStatsCard.jsx'
import DshTokenAndTimingCards from './sessionStats/DshTokenAndTimingCards.jsx'
import { DshCurrentContextCard, DshTimelineCard } from './sessionStats/DshCurrentAndTimelineCards.jsx'

export function StatsListMore({ shown, total, onMore, t }) {
  if (shown >= total) return null
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-fade">
      <span>{t('chatMessages.statsRowsShown', { shown, total })}</span>
      <button type="button" onClick={onMore} className="chat-stats-more">
        {t('chatMessages.statsShowMore')}
      </button>
    </div>
  )
}

export default function SessionStatsSections({ stats, files, t }) {
  if (!stats.turnCount) {
    return (
      <>
        <p className="py-8 text-center text-sm text-ink-fade">{t('chatMessages.statsEmpty')}</p>
        {files}
      </>
    )
  }
  return (
    <>
      <DshContextStatsCard stats={stats} t={t} />
      <DshTokenAndTimingCards stats={stats} t={t} />
      <DshCurrentContextCard composition={stats.currentComposition} t={t} />
      <DshTimelineCard stats={stats} t={t} />
      {files}
    </>
  )
}
