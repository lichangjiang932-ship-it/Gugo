import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronUp, Copy, List, Minus, Plus, Search, X } from 'lucide-react'
import { copyTextToClipboard } from '../../../lib/clipboard.js'
import WorksheetGrid from './WorksheetGrid.jsx'
import { address, contentWidth, displayCell, rangeOf, selectionSummary, selectionText, sheetLayout } from './worksheetLayout.js'
import './workbook.css'

const first = { r: 0, c: 0 }
const limits = [50, 65, 75, 85, 100, 115, 125, 150, 175, 200]

function SheetButton({ label, children, ...props }) {
  return <button type="button" aria-label={label} title={label} {...props}>{children}</button>
}

export default function WorkbookPreview({ sheets, activeSheet = 0, t }) {
  if (!Array.isArray(sheets) || !sheets.length) {
    return <p role="status" className="p-4 text-sm text-ink-fade">{t('chatPreview.emptySheet')}</p>
  }
  return <WorkbookReader sheets={sheets} activeSheet={activeSheet} t={t} />
}

function WorkbookReader({ sheets, activeSheet, t }) {
  const [selectedIndex, setIndex] = useState(Number.isInteger(activeSheet) ? activeSheet : 0)
  const index = sheets[selectedIndex] ? selectedIndex : 0
  const [zoom, setZoom] = useState('fit')
  const [original, setOriginal] = useState(false)
  const [positions, setPositions] = useState({})
  const [resized, setResized] = useState({})
  const [copied, setCopied] = useState('')
  const [query, setQuery] = useState(null)
  const [expanded, setExpanded] = useState(false)
  const [width, setWidth] = useState(0)
  const gridRef = useRef(null)
  const scrollPositions = useRef(new Map())
  const searchRef = useRef(null)
  const tabRef = useRef(null)
  const sheet = sheets[index]
  useEffect(() => {
    tabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [index])
  const { cursor, anchor } = positions[index] || { cursor: first, anchor: first }
  const range = rangeOf(anchor, cursor)
  const columns = resized[index]
  const layout = useMemo(() => sheetLayout(sheet, zoom, width, columns), [sheet, zoom, width, columns])
  const resizeColumn = (c, size = contentWidth(sheet, layout, c, original)) => {
    setResized(all => ({ ...all, [index]: { ...all[index], [c]: size / layout.scale } }))
  }
  const fit = () => {
    setResized(all => ({ ...all, [index]: undefined }))
    setZoom('fit')
  }
  const percent = Math.round(layout.scale * 100)
  const activeLabel = address(cursor, sheet)
  const meta = sheet.cells?.[activeLabel]
  const formula = meta?.formula || displayCell(sheet, cursor.r, cursor.c, original)
  const hasTrial = useMemo(() => Object.values(sheet.cells || {}).some(cell => cell.source === 'simulated'), [sheet])
  const summary = selectionSummary(sheet, range, original, t)
  const matches = useMemo(() => {
    const needle = query?.trim().toLowerCase()
    if (!needle) return []
    const found = []
    sheet.rows.forEach((row, r) => row.forEach((value, c) => {
      if (String(value).toLowerCase().includes(needle) || sheet.cells?.[address({ r, c }, sheet)]?.formula?.toLowerCase().includes(needle)) {
        found.push({ r, c })
      }
    }))
    return found
  }, [sheet, query])
  const hit = matches.findIndex(item => item.r === cursor.r && item.c === cursor.c)

  useEffect(() => {
    if (!copied) return undefined
    const timer = setTimeout(() => setCopied(''), 1800)
    return () => clearTimeout(timer)
  }, [copied])

  const select = (cell, extend = false) => {
    const next = layout.merges.get(address(cell, sheet))?.s || cell
    setPositions(current => ({ ...current, [index]: { cursor: next, anchor: extend ? anchor : next } }))
  }
  const find = step => {
    if (!matches.length) return
    const next = hit === -1 ? step > 0 ? 0 : matches.length - 1 : (hit + step + matches.length) % matches.length
    select(matches[next])
  }
  const copy = async () => {
    try {
      await copyTextToClipboard(selectionText(sheet, range, original))
      setCopied('sheetCopied')
    } catch {
      setCopied('sheetCopyFailed')
    }
  }
  const switchTo = next => {
    setIndex(next)
    setQuery(null)
  }
  const toggleFind = () => {
    setQuery(query === null ? '' : null)
    if (query !== null) gridRef.current?.focus()
  }

  return <section className="sheet-reader" data-testid="workbook-reader"
    onKeyDown={event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        event.stopPropagation()
        if (query === null) setQuery('')
        else searchRef.current?.select()
      }
    }}>
    <div className="sheet-formula">
      <span className="sheet-address" aria-label={t('chatPreview.sheetAddress')}>{activeLabel}</span>
      <i aria-hidden="true">fx</i>
      {expanded
        ? <textarea readOnly rows={3} aria-label={t('chatPreview.sheetFormula')} value={String(formula)} key={activeLabel + index} />
        : <input readOnly aria-label={t('chatPreview.sheetFormula')} value={String(formula)}
            key={activeLabel + index} onFocus={event => event.target.select()} />}
      <SheetButton label={t('chatPreview.sheetExpandFormula')} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
      </SheetButton>
      <SheetButton label={t('chatPreview.sheetSearch')} onClick={toggleFind} aria-pressed={query !== null}>
        <Search size={15} />
      </SheetButton>
      <SheetButton label={t('chatPreview.sheetCopy')} onClick={copy}>
        {copied === 'sheetCopied' ? <Check size={15} /> : <Copy size={15} />}
      </SheetButton>
    </div>
    {query !== null && <div className="sheet-find">
      <input autoFocus type="search" ref={searchRef} value={query} onChange={event => setQuery(event.target.value)}
        aria-label={t('chatPreview.sheetSearch')} placeholder={t('chatPreview.sheetSearch')}
        onKeyDown={event => {
          if (event.key === 'Enter') find(event.shiftKey ? -1 : 1)
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); toggleFind() }
        }} />
      <span>{matches.length ? (hit + 1) + '/' + matches.length : query ? t('chatPreview.sheetNoMatch') : ''}</span>
      <SheetButton disabled={!matches.length} label={t('chatPreview.sheetFindPrev')} onClick={() => find(-1)}><ChevronUp size={15} /></SheetButton>
      <SheetButton disabled={!matches.length} label={t('chatPreview.sheetFindNext')} onClick={() => find(1)}><ChevronDown size={15} /></SheetButton>
      <SheetButton label={t('chatPreview.close')} onClick={toggleFind}><X size={15} /></SheetButton>
    </div>}
    <WorksheetGrid key={index} sheet={sheet} layout={layout} gridRef={gridRef} onWidth={setWidth} original={original}
      cursor={cursor} range={range} select={select} resizeColumn={resizeColumn}
      scrollPositions={scrollPositions} onCopy={copy} t={t} />
    <div className="sheet-tabs">
      <label className="sheet-list">
        <List size={16} aria-hidden="true" />
        <select aria-label={t('chatPreview.sheetList')} value={index} onChange={event => switchTo(Number(event.target.value))}>
          {sheets.map((item, i) => <option key={i} value={i}>{item.name}</option>)}
        </select>
      </label>
      <div className="sheet-tab-scroll">
        {sheets.map((item, i) => <button type="button" key={i} aria-pressed={i === index}
          ref={i === index ? tabRef : null}
          title={item.name} onClick={() => switchTo(i)}>{item.name}</button>)}
      </div>
    </div>
    <footer className="sheet-status">
      {hasTrial && <button type="button" className="sheet-trial" title={t('chatPreview.sheetTrialHint')}
        aria-pressed={!original} onClick={() => setOriginal(!original)}>
        {t(original ? 'chatPreview.sheetOriginal' : 'chatPreview.sheetTrial')}
      </button>}
      <span role="status" title={summary}>{copied ? t('chatPreview.' + copied) : summary || t(
        meta?.source === 'unavailable' ? 'chatPreview.sheetUnavailable'
          : meta?.source === 'cached' ? 'chatPreview.sheetCached'
            : meta?.source === 'computed' ? 'chatPreview.sheetCalculated' : 'chatPreview.sheetReadOnly'
      )}</span>
      <SheetButton label={t('chatPreview.sheetZoomOut')} disabled={percent <= limits[0]}
        onClick={() => setZoom(limits.findLast(value => value < percent))}><Minus size={14} /></SheetButton>
      <SheetButton label={t('chatPreview.sheetFit')} aria-pressed={zoom === 'fit' && !columns} onClick={fit}>
        {percent}%
      </SheetButton>
      <SheetButton label={t('chatPreview.sheetZoomIn')} disabled={percent >= limits.at(-1)}
        onClick={() => setZoom(limits.find(value => value > percent))}><Plus size={14} /></SheetButton>
    </footer>
  </section>
}
