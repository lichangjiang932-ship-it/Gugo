/**
 * Context Stats card adapted from bowenliang123/dsh-context (Apache-2.0):
 * 6-column KPI tiles (Turns / Steps / Skill Loads / Answers / Context Events)
 * plus 2-column ledger (Input/Output, Tool Calls, Command Executions, Agents).
 */
import { useState } from 'react'
import { Activity, Terminal, Wrench } from 'lucide-react'
import { DSH_IO_COLOR, dshToolShade, formatCompact } from './dshFormatters.js'

const DEFAULT_CHIP_LIMIT = 5

export default function DshContextStatsCard({ stats, t }) {
  const [showAllTools, setShowAllTools] = useState(false)
  const [showAllCommands, setShowAllCommands] = useState(false)

  const ioItems = [
    { key: 'user', label: t('chatMessages.dshIoUser'), count: stats.ioCounts.user },
    { key: 'read', label: t('chatMessages.dshIoRead'), count: stats.ioCounts.read },
    { key: 'write', label: t('chatMessages.dshIoWrite'), count: stats.ioCounts.write },
    { key: 'search', label: t('chatMessages.dshIoSearch'), count: stats.ioCounts.search },
    { key: 'image', label: t('chatMessages.dshIoImage'), count: stats.ioCounts.image },
  ]

  const visibleTools = showAllTools ? stats.tools : stats.tools.slice(0, DEFAULT_CHIP_LIMIT)
  const extraTools = Math.max(0, stats.tools.length - DEFAULT_CHIP_LIMIT)

  const visibleCommands = showAllCommands
    ? stats.commandExecutions.top
    : stats.commandExecutions.top.slice(0, DEFAULT_CHIP_LIMIT)
  const extraCommands = Math.max(0, stats.commandExecutions.top.length - DEFAULT_CHIP_LIMIT)

  const costLabel = stats.subagentSummary.totalCostUsd !== null
    ? `$${stats.subagentSummary.totalCostUsd.toFixed(stats.subagentSummary.totalCostUsd >= 0.1 ? 3 : 4)}`
    : null

  return (
    <section className="lc-card" data-testid="dsh-context-stats-card">
      <div className="lc-card-title">
        <span className="lc-card-title-text">
          <Activity className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <h3>{t('chatMessages.dshContextStatsTitle')}</h3>
        </span>
        {stats.failedToolCalls > 0 ? (
          <span className="lc-card-sub text-danger">
            {t('chatMessages.statsToolSummary', { calls: stats.totalToolCalls, errors: stats.failedToolCalls })}
          </span>
        ) : null}
      </div>

      <div className="lc-stats">
        <div className="lc-ledger">
          <div className="lc-core">
            <div className="lc-core-kv lc-core-kv-turns">
              <b>{stats.turnCount}</b>
              <i>{t('chatMessages.dshTurns')}</i>
            </div>
            <div className="lc-core-kv lc-core-kv-steps">
              <b>{stats.stepCount}</b>
              <i>{t('chatMessages.dshSteps')}</i>
            </div>
            <div className="lc-core-kv lc-core-kv-skills">
              <b>{stats.skillLoadCount}</b>
              <i>{t('chatMessages.dshSkillLoads')}</i>
            </div>
            <div className="lc-core-kv lc-core-kv-answers">
              <b>{stats.answerCount}</b>
              <i>{t('chatMessages.dshAnswers')}</i>
            </div>
            <div className="lc-core-kv lc-core-kv-events">
              <i>{t('chatMessages.dshContextEvents')}</i>
              <div className="lc-core-kv-events-list">
                <span className="lc-kind lc-kind-inject">
                  {t('chatMessages.dshEventInject')} <b>{stats.contextEvents.injects}</b>
                </span>
                <span className="lc-core-kv-sep" aria-hidden="true">/</span>
                <span className="lc-kind lc-kind-compaction">
                  {t('chatMessages.dshEventCompact')} <b>{stats.contextEvents.compactions}</b>
                </span>
                <span className="lc-core-kv-sep" aria-hidden="true">/</span>
                <span className="lc-kind lc-kind-prune">
                  {t('chatMessages.dshEventPrune')} <b>{stats.contextEvents.prunes}</b>
                </span>
              </div>
            </div>
          </div>

          <div className="lc-ledger-in-head lc-ledger-head">
            <span className="lc-ledger-label">{t('chatMessages.dshInputOutput')}</span>
            <span className="lc-ledger-total">{stats.ioCounts.total}</span>
          </div>
          <div className="lc-ledger-in-chips lc-ledger-chips">
            {ioItems.map((item) => (
              <span key={item.key} className={`lc-ledger-chip${item.count === 0 ? ' lc-ledger-chip-dim' : ''}`}>
                <i style={{ background: DSH_IO_COLOR[item.key] }} aria-hidden="true" />
                <span className="lc-ledger-chip-label">{item.label}</span>
                <b>{item.count}</b>
              </span>
            ))}
          </div>

          <div className="lc-ledger-out-head lc-ledger-head">
            <span className="lc-ledger-label">
              <Wrench className="lc-pi-labelicon h-3 w-3" aria-hidden="true" />
              {t('chatMessages.statsToolBreakdown')}
            </span>
            <span className="lc-ledger-total">{stats.totalToolCalls}</span>
          </div>
          <div className="lc-ledger-out-chips lc-ledger-chips" data-testid="dsh-tool-chips">
            {stats.tools.length === 0 ? (
              <span className="lc-ledger-chip lc-ledger-chip-dim">{t('chatMessages.dshNone')}</span>
            ) : (
              <>
                {visibleTools.map((tool, index) => (
                  <span
                    key={tool.name}
                    className="lc-ledger-chip"
                    title={tool.errors > 0
                      ? t('chatMessages.statsToolSummary', { calls: tool.count, errors: tool.errors })
                      : `${tool.name} × ${tool.count}`}
                  >
                    <i style={{ background: dshToolShade(index) }} aria-hidden="true" />
                    <bdi className="lc-ledger-chip-label">{tool.name}</bdi>
                    <b>{tool.count}</b>
                    {tool.errors > 0 ? <em className="text-danger">({tool.errors})</em> : null}
                  </span>
                ))}
                {extraTools > 0 ? (
                  <button
                    type="button"
                    className="lc-ledger-chip lc-ledger-chip-btn lc-ledger-chip-more"
                    onClick={() => setShowAllTools((open) => !open)}
                  >
                    {showAllTools ? t('chatMessages.dshShowLess') : `+${extraTools}`}
                  </button>
                ) : null}
              </>
            )}
          </div>

          <div className="lc-ledger-in-head2 lc-ledger-head">
            <span className="lc-ledger-label">
              <Terminal className="lc-pi-labelicon h-3 w-3" aria-hidden="true" />
              {t('chatMessages.dshCommands')}
            </span>
            <span className="lc-ledger-total">{stats.commandExecutions.runs}</span>
          </div>
          <div className="lc-ledger-in-body2 lc-ledger-chips">
            {visibleCommands.length === 0 ? (
              <span className="lc-ledger-chip lc-ledger-chip-dim">{t('chatMessages.dshNone')}</span>
            ) : (
              <>
                {visibleCommands.map(([program, count], index) => (
                  <span key={program} className="lc-ledger-chip">
                    <i
                      style={{ background: index % 2 === 0 ? 'var(--dsh-blue)' : 'var(--dsh-orange)' }}
                      aria-hidden="true"
                    />
                    <bdi className="lc-ledger-chip-label">{program}</bdi>
                    <b>{count}</b>
                  </span>
                ))}
                {extraCommands > 0 ? (
                  <button
                    type="button"
                    className="lc-ledger-chip lc-ledger-chip-btn lc-ledger-chip-more"
                    onClick={() => setShowAllCommands((open) => !open)}
                  >
                    {showAllCommands ? t('chatMessages.dshShowLess') : `+${extraCommands}`}
                  </button>
                ) : null}
              </>
            )}
          </div>

          <div className="lc-ledger-team">
            <div className="lc-ledger-head">
              <span className="lc-ledger-label">{t('chatMessages.dshSessionFleet')}</span>
              <span className="lc-ledger-total">
                {formatCompact(stats.totalTokens)}
                {costLabel ? ` / ${costLabel}` : ''}
              </span>
            </div>
            <div className="lc-ledger-out-body2">
              <div className="lc-strip-cell">
                <i>{t('chatMessages.dshCurrentAgent')}</i>
                <span className="lc-strip-pair">
                  <b>{formatCompact(stats.totalTokens)}</b>
                  {stats.cacheHitPercent !== null ? <i>· {stats.cacheHitPercent}%</i> : null}
                </span>
              </div>
              <div className="lc-strip-cell">
                <i>{t('chatMessages.dshSubagents', { count: stats.subagentSummary.count })}</i>
                <span className="lc-strip-pair">
                  <b>{stats.subagentSummary.count > 0 ? stats.subagentSummary.count : '—'}</b>
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
