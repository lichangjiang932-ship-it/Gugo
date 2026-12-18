import { useRef, useState } from 'react'
import { Activity, ClipboardCheck, FileUp } from 'lucide-react'
import { reportedModelName } from '../../../shared/reportedModel.js'

const fmt = n => Number.isFinite(n) ? n.toLocaleString() : '—'
const duration = (ms, t) => Number.isFinite(ms) ? (ms / 1000).toFixed(1) + ' ' + t('usage.qualitySeconds') : '—'
const button = 'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium hover:bg-ink/5 aria-pressed:bg-accent/10 aria-pressed:text-accent-ink'

function Measure({ label, value }) {
  return <div className="min-w-0"><dt className="text-xs text-ink-fade">{label}</dt>
    <dd className="mt-0.5 break-words font-mono text-sm font-medium tabular-nums">{value}</dd></div>
}

function QualityRow({ row, t }) {
  const q = row.quality
  const rate = row.cacheCoverage ? row.cacheCoverage.hitRatePercent : row.cacheHitRatePercent
  return <article className="rounded-xl border border-ink/10 p-3">
    <div className="flex flex-wrap items-baseline justify-between gap-1">
      <div className="min-w-0">
        <h3 className="break-all text-sm font-semibold">{row.modelName || row.key}
          {row.providerId && <span className="ml-2 font-normal text-ink-fade">{row.providerId} · #{row.sourceIndex}</span>}</h3>
        <div className="break-all text-xs text-ink-soft">{t('usage.qualityRoute')} · {q.reportedModels?.join(', ') || t('usage.qualityUnknown')}</div>
      </div>
      <div className="text-xs text-ink-soft">{t('usage.qualityRate')} {q.completed}/{q.finished}
        <strong className="ml-2 text-base tabular-nums text-accent-ink">{q.completionRate == null ? '—' : q.completionRate + '%'}</strong></div>
    </div>
    <div className="my-3 h-1 overflow-hidden rounded-full bg-ink/10" aria-hidden="true">
      <div className="h-full rounded-full bg-accent" style={{ width: (q.completionRate || 0) + '%' }} />
    </div>
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
      <Measure label={t('usage.qualityDuration')} value={duration(q.avgDurationMs, t)} />
      <Measure label={t('usage.totalTokens')} value={q.tokensComplete === false ? t('usage.qualityPartial') : fmt(row.totalTokens)} />
      <Measure label={t('usage.qualityPrice')} value={q.costUsd == null ? '—' : '$' + q.costUsd.toFixed(6)} />
      <Measure label={t('usage.qualityHits')} value={rate == null ? '—' : rate + '%'} />
      <Measure label={t('usage.qualityRetries')} value={fmt(q.retries)} />
      <Measure label={t('usage.qualityStops')} value={fmt(q.reasoningStops)} />
    </dl>
  </article>
}

function assertionSite(run) {
  const failure = run?.verificationFailures?.find?.(item => item?.kind === 'assertion')
  if (!Number.isSafeInteger(failure?.check) || failure.check < 1 || failure.check > 128) return ''
  return '#' + failure.check + (Number.isSafeInteger(failure.line) && failure.line > 0 && failure.line < 10000000 ? ':L' + failure.line : '')
}

function checkChanges(run) {
  const diff = run.comparison || run.initialComparison
  if (!diff) return null
  if (diff.verdict === 'inconclusive') return { missing:true }
  const counts = [diff.fixed, diff.regressed, diff.unresolved]
  if (!counts.every(group => Array.isArray(group) && group.length <= 100)) return null
  return { fixed:counts[0].length, regressed:counts[1].length, unresolved:counts[2].length }
}

function parseReport(raw) {
  const data = JSON.parse(raw)
  if (!/^reliability-(?:suite|scoped|extended|long)$/u.test(data?.dataset)
    || !Array.isArray(data.runs) || !data.runs.length || data.runs.length > 128) throw new Error()
  if (data.inputsStable === false) return { unstable: true }
  const rows = data.runs.map(run => {
    if (typeof run.task !== 'string' || !/^[a-zA-Z0-9_.-]{1,120}$/u.test(run.task)
      || typeof run.passed !== 'boolean' || !Number.isFinite(run.durationMs) || run.durationMs < 0) throw new Error()
    const covered = stage => !Object.hasOwn(stage, 'probes') || stage.probes?.failed?.length === 0
    const first = run.passed && run.verified === true && covered(run)
    const repaired = !first && run.repair?.passed === true && run.repair?.verified === true && covered(run.repair)
      && run.comparison?.verdict !== 'inconclusive'
    const reported = Array.isArray(run.reportedModels) ? run.reportedModels.map(reportedModelName)
      .filter(name => name && name !== run.requestedModel).slice(0, 5) : []
    return { name: run.task, model: reportedModelName(run.requestedModel), reported, first, repaired,
      ms: run.durationMs + (Number.isFinite(run.repair?.durationMs) ? run.repair.durationMs : 0),
      changes:checkChanges(run), site: assertionSite(run), repairSite: assertionSite(run.repair), falseCompletion: run.falseCompletion === true }
  })
  return { rows, tokens: Number.isSafeInteger(data.totalTokens) && data.totalTokens >= 0 ? data.totalTokens : null }
}

function VerificationReport({ t }) {
  const [report, setReport] = useState(null)
  const version = useRef(0)
  async function load(event) {
    const file = event.target.files?.[0]
    if (!file) return
    const id = ++version.current
    event.target.value = ''
    try {
      if (file.size > 1048576) throw new Error()
      const next = parseReport(await file.text())
      if (id === version.current) setReport(next)
    } catch { if (id === version.current) setReport({ error:true }) }
  }
  const rows = report?.rows
  return <div className="space-y-3">
    <p className="text-xs text-ink-soft">{t('usage.qualityLocal')}</p>
    <div className="flex flex-wrap gap-2">
      <label className={button + ' cursor-pointer border border-ink/15 focus-within:ring-2 focus-within:ring-accent'}>
        <FileUp size={15} />{t('usage.qualityImport')}
        <input className="sr-only" type="file" accept=".json,application/json" onChange={load} />
      </label>
      {report && <button type="button" className={button} onClick={() => { version.current++; setReport(null) }}>{t('usage.qualityRemove')}</button>}
    </div>
    {report?.error && <p className="text-sm text-danger" role="alert">{t('usage.qualityInvalid')}</p>}
    {report?.unstable && <p className="text-sm text-warning" role="alert">{t('usage.qualityUnstable')}</p>}
    {rows && <>
      <dl className="grid grid-cols-2 gap-3 rounded-xl bg-ink/[0.035] p-3 sm:grid-cols-4">
        <Measure label={t('usage.qualityFirst')} value={rows.filter(r => r.first).length + '/' + rows.length} />
        <Measure label={t('usage.qualityFinal')} value={rows.filter(r => r.first || r.repaired).length + '/' + rows.length} />
        <Measure label={t('usage.qualityFalse')} value={rows.filter(r => r.falseCompletion).length} />
        <Measure label={t('usage.totalTokens')} value={report.tokens == null ? t('usage.qualityPartial') : fmt(report.tokens)} />
      </dl>
      {rows.map((row, index) => <div key={index} className="flex flex-wrap items-center justify-between gap-2 border-t border-ink/10 pt-2 text-sm">
        <div className="min-w-0 break-all">{row.name}<p className="text-xs text-ink-fade">{row.model || t('usage.qualityUnknown')}{row.reported.length > 0 && ' → ' + row.reported.join(', ')} · {duration(row.ms,t)}</p>
          {row.changes && <p className={row.changes.regressed ? 'quality-changes has-regression' : 'quality-changes'}>
            {row.changes.missing ? t('usage.probesUnknown') : t('usage.probeChanges', row.changes)}
          </p>}
          {row.site && <p className="text-xs text-ink-soft">{t('usage.qualityCheckSite')} {row.site}{row.repairSite && ' → ' + row.repairSite}</p>}
        </div>
        <span className={row.first || row.repaired ? 'text-accent-ink' : 'text-danger'}>{t(row.first ? 'usage.qualityPass' : row.repaired ? 'usage.qualityRepaired' : 'usage.qualityFail')}</span>
      </div>)}
    </>}
  </div>
}

export default function ModelQualityPanel({ rows, coverage, t }) {
  const [audit, setAudit] = useState(false)
  const [all, setAll] = useState(false)
  const models = rows.filter(row => row.quality)
  return <section className="mt-4 min-w-0 space-y-3 rounded-card border border-ink/10 bg-paper p-4" data-testid="model-quality">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-semibold">{t('usage.quality')}</h2>
      <div className="flex flex-wrap rounded-xl bg-ink/[0.035] p-1">
        <button type="button" className={button} aria-pressed={!audit} onClick={() => setAudit(false)}><Activity size={14}/>{t('usage.qualityRuntime')}</button>
        <button type="button" className={button} aria-pressed={audit} onClick={() => setAudit(true)} data-testid="quality-verification"><ClipboardCheck size={14}/>{t('usage.qualityAudit')}</button>
      </div>
    </div>
    {audit ? <VerificationReport t={t} /> : <>
      <p className="text-xs text-ink-soft">{t('usage.qualityScope')}</p>
      {!models.length && <p className="text-sm text-ink-fade">{t('usage.qualityNoRows')}</p>}
      {(all ? models : models.slice(0,3)).map(row => <QualityRow key={row.key} row={row} t={t}/>)}
      {models.length > 3 && <button type="button" className={button} onClick={() => setAll(!all)}>{t(all ? 'usage.qualityLess' : 'usage.qualityOpen')}</button>}
      {coverage && <div className="text-xs text-ink-fade">{t('usage.qualitySkipped', coverage)} · {t('usage.qualityTiming')}</div>}
    </>}
  </section>
}
