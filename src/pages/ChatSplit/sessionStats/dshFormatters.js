/**
 * Color tokens and compact formatters adapted from bowenliang123/dsh-context
 * (Apache-2.0) using Gugo's theme-scoped CSS variables.
 */

export const DSH_CAT_COLOR = Object.freeze({
  system: 'var(--dsh-indigo)',
  tools: 'var(--dsh-amber)',
  user: 'var(--dsh-green)',
  inject: 'var(--dsh-purple)',
  skill: 'var(--dsh-orange)',
  assistant: 'var(--dsh-blue)',
  tool: 'var(--dsh-teal)',
  toolCalls: 'var(--dsh-teal)',
  thinking: 'var(--dsh-violet)',
  answers: 'var(--dsh-pink)',
})

export const DSH_TIMING_COLOR = Object.freeze({
  ttft: 'var(--dsh-blue)',
  reasoning: 'var(--dsh-violet)',
  text: 'var(--dsh-pink)',
  toolarg: 'var(--dsh-amber)',
  tools: 'var(--dsh-teal)',
  other: 'var(--dsh-slate)',
})

export const DSH_IO_COLOR = Object.freeze({
  user: 'var(--dsh-green)',
  read: 'var(--dsh-blue)',
  write: 'var(--dsh-emerald)',
  search: 'var(--dsh-amber)',
  image: 'var(--dsh-pink)',
})

export function dshToolShade(rank) {
  return `color-mix(in srgb, var(--dsh-teal) ${Math.max(42, 100 - rank * 18)}%, transparent)`
}

export function formatCompact(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  const num = Number(value)
  const abs = Math.abs(num)
  const sign = num < 0 ? '-' : ''
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}k`
  return `${sign}${Math.round(abs)}`
}

export function formatDurationShort(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—'
  const val = Math.max(0, Number(ms))
  if (val === 0) return '0ms'
  if (val < 1_000) return `${Math.round(val)}ms`
  const sec = val / 1_000
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
  const min = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  if (min < 60) return rem > 0 ? `${min}m${rem}s` : `${min}m`
  const hr = Math.floor(min / 60)
  return `${hr}h${min % 60}m`
}

export function formatShare(value, total) {
  if (!total || total <= 0 || !value || value <= 0) return '0%'
  const pct = (value / total) * 100
  if (pct < 0.1) return '<0.1%'
  if (pct < 10) return `${pct.toFixed(1)}%`
  return `${Math.round(pct * 10) / 10}%`
}

export function buildTimingStripBands(spans = [], labels = {}) {
  const valid = spans.filter((span) => span.durationMs > 0 && Object.hasOwn(DSH_TIMING_COLOR, span.kind))
  const total = valid.reduce((sum, span) => sum + span.durationMs, 0)
  if (!valid.length || total <= 0) return { bands: [], total: 0 }
  const bands = []
  let cursor = 0
  for (let idx = 0; idx < valid.length; idx += 1) {
    const span = valid[idx]
    const leftPct = (cursor / total) * 100
    const widthPct = (span.durationMs / total) * 100
    cursor += span.durationMs
    bands.push({
      key: idx,
      kind: span.kind,
      leftPct,
      widthPct,
      tip: `${labels[span.kind] || span.kind} · ${formatDurationShort(span.durationMs)} (#${span.turnIndex})`,
    })
  }
  return { bands, total }
}
