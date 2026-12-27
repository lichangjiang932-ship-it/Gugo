import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { workbookLabels } from '../../../i18n/domains/chatPreview.js'
import { address, columnLabel, displayCell, firstVisible, listParts, ROW_LABEL, sourceIndex, splitHeading } from './worksheetLayout.js'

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

function cellStyle(layout, r, c, meta, merge) {
  const end = merge?.e || { r, c }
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
    if (appearance.font) style.fontFamily = '"' + appearance.font + '", var(--font-artifact-default)'
    if (appearance.vertical) style.alignContent = { top: 'start', center: 'center', bottom: 'end' }[appearance.vertical]
    if (appearance.borders) Object.assign(style, appearance.borders)
    style.textDecoration = [appearance.underline && 'underline', appearance.strike && 'line-through'].filter(Boolean).join(' ')
  }
  return style
}

// Frozen sections must leave room for at least one scrollable row or column.
function frozenCount(requested, offsets, space) {
  if (!requested || space <= 0) return 0
  return Math.min(requested, firstVisible(offsets, space))
}

function updateFrozenPosition(grid) {
  grid.style.setProperty('--sheet-scroll-x', grid.scrollLeft + 'px')
  grid.style.setProperty('--sheet-scroll-y', grid.scrollTop + 'px')
}

function reveal(start, end, scroll, visible, frozen) {
  if (start < frozen) return scroll
  if (start < scroll + frozen) return start - frozen
  if (end > scroll + visible) return Math.min(start - frozen, end - visible)
  return scroll
}

function ColumnResize({ label, width, onResize, active }) {
  const drag = useRef(null)
  const reset = event => {
    if (!drag.current || drag.current.pointer !== event.pointerId) return
    drag.current.grid.style.removeProperty('--sheet-resize-x')
    drag.current = null
  }
  const begin = event => {
    if (event.button || drag.current) return
    event.stopPropagation()
    const target = event.currentTarget
    const grid = target.closest('.sheet-grid')
    const left = target.parentElement.getBoundingClientRect().left - grid.getBoundingClientRect().left
    drag.current = { pointer: event.pointerId, start: event.clientX, left, grid }
    target.setPointerCapture(event.pointerId)
  }
  const resize = event => {
    const current = drag.current
    if (!current || current.pointer !== event.pointerId) return
    const next = Math.min(800, Math.max(24, Math.round(width + event.clientX - current.start)))
    if (event.type === 'pointermove') {
      current.grid.style.setProperty('--sheet-resize-x', (current.left + next + current.grid.scrollLeft) + 'px')
    } else {
      reset(event)
      if (next !== width) onResize(next)
    }
  }
  const keyDown = event => {
    event.stopPropagation()
    if (event.key === 'Enter') onResize()
    else if (event.key === 'ArrowLeft') onResize(Math.max(24, width - 8))
    else if (event.key === 'ArrowRight') onResize(Math.min(800, width + 8))
    else return
    event.preventDefault()
  }
  return <span role="separator" aria-label={label} title={label} tabIndex={active ? 0 : -1}
    aria-orientation="vertical" aria-valuemin={Math.min(24, width)} aria-valuemax={Math.max(800, width)} aria-valuenow={width}
    className="sheet-column-resize" onKeyDown={keyDown} onDoubleClick={() => onResize()}
    onPointerDown={begin} onPointerMove={resize} onPointerUp={resize} onLostPointerCapture={reset} onPointerCancel={reset} />
}

function ColumnHeaders({ sheet, widths, frozenCols, range, cursor, resizeColumn, t }) {
  return widths.map((width, c) => {
    const label = columnLabel(sourceIndex(sheet.colIndices, c))
    return <div role="columnheader" key={c} style={{ width }} data-frozen-col={c < frozenCols || undefined}
      data-marked={c >= range.left && c <= range.right || undefined}>
      {label}
      <ColumnResize label={t('chatPreview.sheetResizeColumn', { column: label })} width={width}
        active={cursor.c === c} onResize={size => resizeColumn(c, size)} />
    </div>
  })
}

export default function WorksheetGrid({ sheet, layout, range, cursor, select, resizeColumn, original, onCopy, gridRef, onWidth, scrollPositions, t }) {
  const [scroll, setScroll] = useState({ top: 0, height: 800, width: 0 })
  const dragging = useRef(false)
  const { x, y, widths, heights, merges } = layout
  const lastRow = heights.length - 1
  const lastCol = widths.length - 1
  const start = Math.max(0, firstVisible(y, scroll.top) - 4)
  const end = Math.min(lastRow, firstVisible(y, scroll.top + scroll.height) + 5)
  const frozenRows = frozenCount(sheet.freeze?.rows, y, scroll.height - COL_LABEL - 40)
  const frozenCols = frozenCount(sheet.freeze?.columns, x, scroll.width - ROW_LABEL - 70)
  const visibleRows = [
    ...Array.from({ length: Math.min(start, frozenRows) }, (_, i) => i),
    ...Array.from({ length: end - start + 1 }, (_, i) => start + i),
  ]
  const active = address(cursor, sheet)
  const previousView = useRef({ cursor, scale: layout.scale })

  useLayoutEffect(() => {
    const grid = gridRef.current
    const saved = scrollPositions.current.get(sheet.name)
    if (saved) {
      grid.scrollLeft = saved.left
      grid.scrollTop = saved.top
    }
    updateFrozenPosition(grid)
  }, [gridRef, scrollPositions, sheet.name])

  useEffect(() => {
    const grid = gridRef.current
    const resize = () => {
      // clientWidth excludes the actual scrollbar, which varies across hosts.
      onWidth(grid.clientWidth)
      setScroll({ top: grid.scrollTop, height: grid.clientHeight || 800, width: grid.clientWidth })
    }
    resize()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(resize)
    observer.observe(grid)
    return () => observer.disconnect()
  }, [gridRef, onWidth])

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

  useLayoutEffect(() => {
    // On a tab switch restore its viewport, even if the user scrolled away
    // from the active cell. Navigation and zoom bring the selection into view.
    const { scale } = layout
    if (previousView.current.cursor === cursor && previousView.current.scale === scale) return
    previousView.current = { cursor, scale }
    const grid = gridRef.current
    const { r, c } = cursor
    const edge = merges.get(active)?.e || cursor
    grid.scrollLeft = reveal(x[c], x[edge.c + 1], grid.scrollLeft, grid.clientWidth - ROW_LABEL, x[frozenCols])
    grid.scrollTop = reveal(y[r], y[edge.r + 1], grid.scrollTop, grid.clientHeight - COL_LABEL, y[frozenRows])
  }, [active, cursor, frozenCols, frozenRows, gridRef, layout, merges, x, y])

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
    const key = address({ r, c }, sheet)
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
    const wrap = meta?.appearance?.wrap ?? (heights[r] >= layout.fontSize * 2.5)
    const items = plain && !isHeading && wrap && listParts(value)
    return <div key={key} role="gridcell" aria-selected={selected} aria-colindex={sourceIndex(sheet.colIndices, c) + 1}
      data-cell={key} data-active={active === key || undefined} data-number={number || undefined}
      data-total={isTotal || undefined} data-heading={isHeading || undefined}
      data-banded={plain && r > 0 && r % 2 === 0 && value !== '' || undefined}
      data-frozen-row={r < frozenRows || undefined} data-frozen-col={c < frozenCols || undefined}
      data-wrap={!number && value && !String(value).startsWith('=') && wrap || undefined}
      data-unavailable={meta?.source === 'unavailable' || undefined}
      className="sheet-cell" style={cellStyle(layout, r, c, meta, merge)}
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
      {isHeading ? headingLabel(value) : items
        ? items.map((item, index) => <span className="inline-block max-w-full" key={index}>{item}</span>)
        : value}
    </div>
  }

  return <div role="grid" aria-label={sheet.name} aria-readonly="true" tabIndex={0}
    data-gridlines={sheet.showGridLines} aria-rowcount={sourceIndex(sheet.rowIndices, lastRow) + 1}
    aria-colcount={sourceIndex(sheet.colIndices, lastCol) + 1}
    ref={gridRef} className="sheet-grid" onKeyDown={keyDown}
    onScroll={event => {
      const grid = event.currentTarget
      scrollPositions.current.set(sheet.name, { top: grid.scrollTop, left: grid.scrollLeft })
      if (sheet.freeze) updateFrozenPosition(grid)
      if (grid.scrollTop !== scroll.top) setScroll({ ...scroll, top: grid.scrollTop })
    }}>
    <div className="sheet-surface" style={{ width: x.at(-1) + ROW_LABEL, height: y.at(-1) + COL_LABEL, fontSize: layout.fontSize, fontFamily: 'var(--font-artifact-default)' }}>
      <div className="sheet-col-labels" role="row" style={{ height: COL_LABEL }}>
        <div className="sheet-corner" style={{ width: ROW_LABEL }} />
        <ColumnHeaders sheet={sheet} widths={widths} frozenCols={frozenCols} range={range}
          cursor={cursor} resizeColumn={resizeColumn} t={t} />
      </div>
      {visibleRows.map(r => <div role="row" key={r} aria-rowindex={sourceIndex(sheet.rowIndices, r) + 1}>
        {widths.map((_, c) => cell(r, c))}
      </div>)}
      {start > 0 && widths.map((_, c) => {
        const anchor = merges.get(address({ r: start, c }, sheet))?.s
        return anchor && anchor.r >= frozenRows && anchor.r < start && c === anchor.c ? cell(anchor.r, anchor.c) : null
      })}
      <div className="sheet-row-labels font-mono" style={{ width: ROW_LABEL }}>
        {visibleRows.map(r => <div key={r} role="rowheader" data-marked={r >= range.top && r <= range.bottom || undefined}
          data-frozen-row={r < frozenRows || undefined}
          style={{ top: y[r], height: heights[r] }}>{sourceIndex(sheet.rowIndices, r) + 1}</div>)}
      </div>
    </div>
  </div>
}
