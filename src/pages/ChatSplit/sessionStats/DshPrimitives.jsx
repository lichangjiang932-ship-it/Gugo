/**
 * Visual primitives adapted from bowenliang123/dsh-context (Apache-2.0)
 * for Gugo's session statistics workbench: segmented SVG Donut, SliceList,
 * horizontal StackedBar with auto-compact reserve overlay, Legend, and TimingStrip.
 */
import { useState } from 'react'
import {
  buildTimingStripBands,
  DSH_CAT_COLOR,
  DSH_TIMING_COLOR,
  formatCompact,
  formatDurationShort,
  formatShare,
} from './dshFormatters.js'

const SEG_GAP = 0.5
const TICK_FRACS = [0, 0.25, 0.5, 0.75, 1]

export function DshDonut({ segments = [], centerTop, centerSub, size = 96, hoverKey = null, onHoverKey }) {
  let total = 0
  for (const seg of segments) {
    if (Number.isFinite(seg.value) && seg.value > 0) total += seg.value
  }
  const arcs = []
  let acc = 0
  if (total > 0) {
    for (const seg of segments) {
      const val = Number.isFinite(seg.value) && seg.value > 0 ? seg.value : 0
      if (val <= 0) continue
      const pct = (val / total) * 100
      arcs.push({ key: seg.key, color: seg.color, len: pct, offset: 100 - acc + 25 })
      acc += pct
    }
  }
  if (arcs.length > 1) {
    for (const arc of arcs) {
      const cut = Math.min(SEG_GAP / 2, arc.len / 4)
      arc.len = Math.max(0.2, arc.len - cut * 2)
      arc.offset -= cut
    }
  }
  const hovering = hoverKey !== null && arcs.some((arc) => arc.key === hoverKey)
  return (
    <div
      className={`lc-donut${hovering ? ' lc-donut-dim' : ''}`}
      style={{ width: size, height: size }}
      onMouseLeave={() => onHoverKey?.(null)}
    >
      <svg viewBox="0 0 42 42" width={size} height={size} aria-hidden="true">
        {arcs.length === 0 ? (
          <circle className="lc-donut-track" cx="21" cy="21" r="15.9155" />
        ) : (
          arcs.map((arc) => (
            <circle
              key={arc.key}
              className={`lc-donut-seg${hoverKey === arc.key ? ' lc-donut-seg-on' : ''}`}
              cx="21"
              cy="21"
              r="15.9155"
              strokeDasharray={`${arc.len} ${100 - arc.len}`}
              strokeDashoffset={arc.offset}
              style={{ stroke: arc.color }}
              onMouseEnter={() => onHoverKey?.(arc.key)}
            />
          ))
        )}
      </svg>
      <div className="lc-donut-center">
        <b>{centerTop}</b>
        {centerSub ? <span>{centerSub}</span> : null}
      </div>
    </div>
  )
}

export function DshSliceList({ rows = [], hoverKey = null, onHoverKey }) {
  return (
    <div className="lc-sl" onMouseLeave={() => onHoverKey?.(null)}>
      {rows.map((row) => (
        <div
          key={row.key}
          className={`lc-sl-row${row.dim ? ' lc-sl-row-dim' : ''}${hoverKey === row.key ? ' lc-sl-row-on' : ''}`}
          title={row.tip || row.label}
          tabIndex={onHoverKey ? 0 : undefined}
          onMouseEnter={() => onHoverKey?.(row.key)}
          onFocus={() => onHoverKey?.(row.key)}
          onBlur={() => onHoverKey?.(null)}
        >
          <div className="lc-sl-main">
            <i className="lc-sl-dot" style={{ background: row.color }} aria-hidden="true" />
            <span className="lc-sl-label">{row.label}</span>
            <span className="lc-sl-pct">{row.pct}</span>
          </div>
          {row.sub ? <div className="lc-sl-sub">{row.sub}</div> : null}
        </div>
      ))}
    </div>
  )
}

export function DshStackedBar({
  parts = [],
  max = null,
  height = 16,
  hoverKey = null,
  onHoverKey,
  reserve = null,
  labels = {},
  t,
}) {
  const [reserveOn, setReserveOn] = useState(null)
  const visible = parts.filter((part) => Number.isFinite(part.value) && part.value > 0)
  const total = visible.reduce((sum, part) => sum + part.value, 0)
  const scale = max && max > total ? max : total
  const free = max && max > total ? max - total : 0
  const usedPct = scale > 0 ? Math.min(100, (total / scale) * 100) : 0
  const hovering = hoverKey !== null

  const masks = []
  if (reserve && max && max > 0) {
    const trackPct = (tokens) => Math.round(Math.max(0, Math.min(100, (tokens / scale) * 100)) * 10) / 10
    const maskStart = Math.max(0, max - reserve.output - reserve.headroom)
    const pieces = [
      { key: 'headroom', label: t('chatMessages.dshReserveHeadroom'), tokens: reserve.headroom, from: maskStart },
      { key: 'output', label: t('chatMessages.dshReserveOutput'), tokens: reserve.output, from: max - reserve.output },
    ]
    for (const piece of pieces) {
      const left = trackPct(piece.from)
      const width = trackPct(piece.from + piece.tokens) - left
      if (width > 0) masks.push({ ...piece, left, width })
    }
  }

  let tip = null
  if (reserveOn) {
    const m = masks.find((item) => item.key === reserveOn)
    if (m) {
      tip = {
        head: m.label,
        figure: `${formatCompact(m.tokens)} tok`,
        leftPct: Math.max(12, Math.min(88, m.left + m.width / 2)),
      }
    }
  } else if (hoverKey === 'free' && free > 0) {
    const pct = scale > 0 ? Math.round((free / scale) * 100) : 0
    tip = {
      head: t('chatMessages.dshFreeSpace'),
      figure: `${formatCompact(free)} · ${pct}%`,
      leftPct: Math.max(12, Math.min(88, usedPct + pct / 2)),
    }
  } else if (hoverKey) {
    let acc = 0
    for (const part of visible) {
      const w = scale > 0 ? (part.value / scale) * 100 : 0
      if (part.key === hoverKey) {
        tip = {
          head: labels[part.key] || part.key,
          color: part.color || DSH_CAT_COLOR[part.key],
          figure: `≈${formatCompact(part.value)} · ${formatShare(part.value, total)}`,
          leftPct: Math.max(12, Math.min(88, acc + w / 2)),
        }
        break
      }
      acc += w
    }
  }

  return (
    <div className="lc-stacked-wrap">
      <div
        className={`lc-stacked${hovering ? ' lc-stacked-dim' : ''}`}
        style={{ height: `${height}px` }}
        onMouseLeave={() => {
          onHoverKey?.(null)
          setReserveOn(null)
        }}
      >
        {visible.map((part) => {
          const width = scale > 0 ? (part.value / scale) * 100 : 0
          return (
            <div
              key={part.key}
              className={`lc-stacked-seg${hoverKey === part.key ? ' lc-stacked-seg-on' : ''}`}
              style={{ width: `${width}%`, backgroundColor: part.color || DSH_CAT_COLOR[part.key] }}
              onMouseEnter={() => {
                setReserveOn(null)
                onHoverKey?.(part.key)
              }}
            />
          )
        })}
        {free > 0 ? (
          <div
            className={`lc-stacked-free${hoverKey === 'free' ? ' lc-stacked-free-on' : ''}`}
            style={{ width: `${(free / scale) * 100}%` }}
            onMouseEnter={() => {
              setReserveOn(null)
              onHoverKey?.('free')
            }}
          />
        ) : null}
        {masks.map((mask) => (
          <div
            key={mask.key}
            className={`lc-reserve lc-reserve-${mask.key}`}
            style={{ left: `${mask.left}%`, width: `${mask.width}%` }}
            onMouseEnter={() => {
              onHoverKey?.(null)
              setReserveOn(mask.key)
            }}
            onMouseLeave={() => setReserveOn(null)}
          />
        ))}
        {free > 0 && hovering ? <div className="lc-occupied-box lc-occupied-box-on" style={{ width: `${usedPct}%` }} /> : null}
      </div>
      {tip ? (
        <div className="lc-tip lc-bar-tip lc-bar-tip-on" style={{ left: `${tip.leftPct}%` }}>
          <span className="lc-bar-tip-head">
            {tip.color ? <i className="lc-bar-tip-dot" style={{ background: tip.color }} /> : null}
            {tip.head}
          </span>
          <span className="lc-bar-tip-fig">{tip.figure}</span>
        </div>
      ) : null}
    </div>
  )
}

export function DshLegend({ parts = [], hoverKey = null, onHoverKey, labels = {} }) {
  const visible = parts.filter((part) => Number.isFinite(part.value) && part.value > 0)
  const total = visible.reduce((sum, part) => sum + part.value, 0)
  if (!visible.length) return null
  return (
    <div className="lc-legend" onMouseLeave={() => onHoverKey?.(null)}>
      {visible.map((part) => (
        <div
          key={part.key}
          className={`lc-chip${hoverKey === part.key ? ' lc-chip-on' : ''}`}
          tabIndex={onHoverKey ? 0 : undefined}
          onMouseEnter={() => onHoverKey?.(part.key)}
          onFocus={() => onHoverKey?.(part.key)}
          onBlur={() => onHoverKey?.(null)}
        >
          <i style={{ background: part.color || DSH_CAT_COLOR[part.key] }} aria-hidden="true" />
          <span className="lc-chip-label">{labels[part.key] || part.key}</span>
          <span className="lc-chip-nums">
            <span>≈{formatCompact(part.value)}</span>
            <em>{formatShare(part.value, total)}</em>
          </span>
        </div>
      ))}
    </div>
  )
}

export function DshTimingStrip({ spans = [], hoverKey = null, onHoverKey, labels = {} }) {
  const [tipIndex, setTipIndex] = useState(null)
  const { bands, total } = buildTimingStripBands(spans, labels)
  if (!bands.length || total <= 0) return null
  const hovering = hoverKey !== null && bands.some((band) => band.kind === hoverKey)
  const activeTip = tipIndex !== null ? bands[tipIndex] : null

  return (
    <div className="lc-tstrip">
      <div className="lc-tstrip-wrap">
        <div
          className={`lc-tstrip-bar${hovering ? ' lc-tstrip-dim' : ''}`}
          onMouseLeave={() => {
            setTipIndex(null)
            onHoverKey?.(null)
          }}
        >
          {bands.map((band) => (
            <div
              key={band.key}
              className={`lc-tstrip-seg${hoverKey === band.kind ? ' lc-tstrip-seg-on' : ''}`}
              style={{
                left: `${band.leftPct}%`,
                width: `${Math.max(0.4, band.widthPct)}%`,
                background: DSH_TIMING_COLOR[band.kind],
              }}
              onMouseEnter={() => {
                setTipIndex(band.key)
                onHoverKey?.(band.kind)
              }}
            />
          ))}
        </div>
        {activeTip ? (
          <div
            className="lc-tip lc-bar-tip lc-bar-tip-on"
            style={{ left: `${Math.max(12, Math.min(88, activeTip.leftPct + activeTip.widthPct / 2))}%` }}
          >
            <span>{activeTip.tip}</span>
          </div>
        ) : null}
      </div>
      <div className="lc-tstrip-axis">
        {TICK_FRACS.map((frac, idx) => (
          <span
            key={frac}
            className={`lc-tstrip-tick${idx === 0 ? ' lc-tstrip-tick-first' : idx === TICK_FRACS.length - 1 ? ' lc-tstrip-tick-last' : ''}`}
            style={{ left: `${frac * 100}%` }}
          >
            {frac === 0 ? '0' : formatDurationShort(total * frac)}
          </span>
        ))}
      </div>
    </div>
  )
}
