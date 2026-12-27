import { useEffect, useRef, useState } from 'react'
import { workbookLabels } from '../../../i18n/domains/chatPreview.js'
import { address, columnLabel, displayCell, firstVisible, splitHeading } from './worksheetLayout.js'

const ROW_LABEL = 40
const COL_LABEL = 25

function headingLabel(value) {
  // Keep a short trailing unit together when the column needs two lines.
  const parts = splitHeading(value)
  if (!parts) return value
  return <>
    <span className="inline-block max-w-full">{parts[1]}</span>
    <wbr />
    <span className="inline-block max-w-full">{parts[2]}</span>
  </>
}

function cellStyle(layout, r, c, meta) {
  const end = layout.merges.get(address({ r, c }))?.e || { r, c }
  const style = {
    left: ROW_LABEL + layout.x[c], top: COL_LABEL + layout.y[r],
    width: layout.x[end.c + 1] - layout.x[c], height: layout.y[end.r + 1] - layout.y[r],
  }
  if (meta?.fill) {
    style.backgroundColor = meta.fill
    const rgb = parseInt(meta.fill.slice(1), 16)
    const light = (rgb >> 16) * 0.299 + ((rgb >> 8) & 255) * 0.587 + (rgb & 255) * 0.114
    style.color = light < 135 ? 'var(--sheet-paper)' : 'var(--sheet-ink)'
  }
  const appearance = meta?.appearance
  if (appearance) {
    if (appearance.color) style.color = appearance.color
    if (appearance.bold) style.fontWeight = 700
    if (appearance.italic) style.fontStyle = 'italic'
    if (appearance.scale) style.fontSize = layout.fontSize * appearance.scale
    if (appearance.align) style.textAlign = appearance.align
    style.textDecoration = [appearance.underline && 'underline', appearance.strike && 'line-through'].filter(Boolean).join(' ')
  }
  return style
}

export default function WorksheetGrid({ sheet, layout, range, cursor, select, original, onCopy, gridRef, t }) {
  const [scroll, setScroll] = useState({ top: 0, height: 800 })
  const dragging = useRef(false)
  const { x, y, widths, heights, merges } = layout
  const lastRow = heights.length - 1
  const lastCol = widths.length - 1
  const start = Math.max(0, firstVisible(y, scroll.top) - 4)
  const end = Math.min(lastRow, firstVisible(y, scroll.top + scroll.height) + 5)
  const visibleRows = Array.from({ length: end - start + 1 }, (_, i) => start + i)
  const active = address(cursor)

  useEffect(() => {
    const grid = gridRef.current
    const resize = () => setScroll({ top: grid.scrollTop, height: grid.clientHeight || 800 })
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(resize)
    observer.observe(grid)
    return () => observer.disconnect()
  }, [gridRef])

  useEffect(() => {
    const finish = () => { dragging.current = false }
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    window.addEventListener('blur', finish)
    return () => {
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      window.removeEventListener('blur', finish)
    }
  }, [])

  useEffect(() => {
    const grid = gridRef.current
    const { r, c } = cursor
    if (x[c] < grid.scrollLeft) grid.scrollLeft = x[c]
    else if (x[c + 1] + ROW_LABEL > grid.scrollLeft + grid.clientWidth) {
      grid.scrollLeft = Math.min(x[c], x[c + 1] + ROW_LABEL - grid.clientWidth)
    }
    if (y[r] < grid.scrollTop) grid.scrollTop = y[r]
    else if (y[r + 1] + COL_LABEL > grid.scrollTop + grid.clientHeight) {
      grid.scrollTop = Math.min(y[r], y[r + 1] + COL_LABEL - grid.clientHeight)
    }
  }, [cursor, gridRef, x, y])

  const keyDown = event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
      event.preventDefault()
      onCopy()
      return
    }
    const { r, c } = cursor
    const edge = merges.get(active)?.e || cursor
    const moves = {
      ArrowLeft: [r, c - 1], ArrowRight: [r, edge.c + 1],
      ArrowUp: [r - 1, c], ArrowDown: [edge.r + 1, c],
      Home: [event.ctrlKey ? 0 : r, 0], End: [r, (sheet.rows[r]?.length || 1) - 1],
      Enter: [event.shiftKey ? r - 1 : edge.r + 1, c],
      Escape: [r, c],
    }
    const move = moves[event.key]
    if (!move) return
    event.preventDefault()
    event.stopPropagation()
    select({ r: Math.max(0, Math.min(move[0], lastRow)), c: Math.max(0, Math.min(move[1], lastCol)) }, event.shiftKey && event.key !== 'Enter')
  }

  const cell = (r, c) => {
    const key = address({ r, c })
    const merge = merges.get(key)
    if (merge && (merge.s.r !== r || merge.s.c !== c)) return null
    const meta = sheet.cells?.[key]
    const value = displayCell(sheet, r, c, original)
    const selected = range.top <= r && r <= range.bottom && range.left <= c && c <= range.right
    const number = !(original && meta?.textFormula) && (meta?.number !== undefined || typeof value === 'number')
    const inData = c < (sheet.rows[r]?.length || 0)
    const plain = layout.plainTable && inData && !meta?.appearance && !meta?.fill
    const isTotal = plain && workbookLabels.total.test(sheet.rows[r]?.[0]?.trim?.() || '')
    const isHeading = plain && r === 0
    return <div key={key} role="gridcell" aria-selected={selected} aria-colindex={c + 1}
      data-cell={key} data-active={active === key || undefined} data-number={number || undefined}
      data-total={isTotal || undefined} data-heading={isHeading || undefined}
      data-banded={plain && r > 0 && r % 2 === 0 && value !== '' || undefined}
      data-wrap={!number && value && !String(value).startsWith('=') && heights[r] >= layout.fontSize * 2.5 || undefined}
      data-unavailable={meta?.source === 'unavailable' || undefined}
      className="sheet-cell" style={cellStyle(layout, r, c, meta)}
      title={meta?.source === 'unavailable' ? t('chatPreview.sheetUnavailable') : undefined}
      onPointerDown={event => {
        if (event.button !== 0) return
        gridRef.current.focus({ preventScroll: true })
        dragging.current = event.pointerType !== 'touch'
        select({ r, c }, event.shiftKey)
      }}
      onPointerEnter={event => {
        if (dragging.current && event.buttons === 1) select({ r, c }, true)
      }}
      onClick={event => { if (event.detail === 0) select({ r, c }, event.shiftKey) }}>
      {isHeading ? headingLabel(value) : value}
    </div>
  }

  return <div role="grid" aria-label={sheet.name} aria-readonly="true" tabIndex={0}
    aria-rowcount={heights.length} aria-colcount={widths.length}
    ref={gridRef} className="sheet-grid" onKeyDown={keyDown}
    onScroll={event => {
      const { scrollTop, clientHeight } = event.currentTarget
      if (scrollTop !== scroll.top) setScroll({ top: scrollTop, height: clientHeight })
    }}>
    <div className="sheet-surface" style={{ width: x.at(-1) + ROW_LABEL, height: y.at(-1) + COL_LABEL, fontSize: layout.fontSize }}>
      <div className="sheet-col-labels" role="row" style={{ height: COL_LABEL }}>
        <div className="sheet-corner" style={{ width: ROW_LABEL }} />
        {widths.map((width, c) => <div role="columnheader" key={c} style={{ width }}
          data-marked={c >= range.left && c <= range.right || undefined}>{columnLabel(c)}</div>)}
      </div>
      {visibleRows.map(r => <div role="row" key={r} aria-rowindex={r + 1}>
        {widths.map((_, c) => cell(r, c))}
      </div>)}
      {start > 0 && widths.map((_, c) => {
        const anchor = merges.get(address({ r: start, c }))?.s
        return anchor && anchor.r < start && c === anchor.c ? cell(anchor.r, anchor.c) : null
      })}
      <div className="sheet-row-labels" style={{ width: ROW_LABEL }}>
        {visibleRows.map(r => <div key={r} role="rowheader" data-marked={r >= range.top && r <= range.bottom || undefined}
          style={{ top: y[r], height: heights[r] }}>{r + 1}</div>)}
      </div>
    </div>
  </div>
}
