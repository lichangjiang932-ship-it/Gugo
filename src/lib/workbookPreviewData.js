import { Workbook, errorOf, isErr } from '@xlscalc/formula-engine'
import * as XLSX from '@e965/xlsx'
import { workbookLabels } from '../i18n/domains/chatPreview.js'

const ROWS = 2000
const COLUMNS = 100
const SHEETS = 24

// Keep authored text distinct from formulas. Some generated workbooks store
// entire columns of expressions as inline strings, without Excel's <f> element.
function textExpression(cell) {
  if (cell.t !== 's' || cell.z === '@' || typeof cell.v !== 'string') return ''
  if (!/^=\s*(?:[A-Z][A-Z0-9.]*\s*\(|(?:'[^']+'!|[^=+\s!]+!)?\$?[A-Z]{1,3}\$?\d+(?:$|[+\-*/^&<>=]))/i.test(cell.v)) return ''
  return cell.v.slice(1)
}

function trialFormat(sheet, r, c, format) {
  if (format && format !== 'General') return format
  // A percentage can be a column heading or the label of a key/value row.
  const labels = [sheet.rows[0][c]]
  if (c === 1 && !sheet.rows[r].slice(2).some(Boolean)) labels.push(sheet.rows[r][0])
  const percentage = labels.some(label => workbookLabels.percentage.test(label))
  return percentage ? '0.00%' : format
}

function displayValue(value, format, date1904) {
  if (isErr(value)) return value.kind
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (typeof value !== 'number') return String(value ?? '')
  if (format && format !== 'General') return XLSX.SSF.format(format, value, { date1904 })
  return XLSX.SSF.format('General', value)
}

// SheetJS retains border indices, but omits the side styles in its public
// workbook model. Read just the supported OOXML edges, never raw CSS.
const lineStyles = new Map([
  ['hair', '1px solid'], ['thin', '1px solid'], ['medium', '2px solid'], ['thick', '3px solid'],
  ['double', '3px double'], ['dotted', '1px dotted'], ['dashed', '1px dashed'],
  ['dashDot', '1px dashed'], ['dashDotDot', '1px dashed'], ['mediumDashed', '2px dashed'],
  ['mediumDashDot', '2px dashed'], ['mediumDashDotDot', '2px dashed'],
])

const autoBorderColor = 'var(--sheet-auto-border)'

function borderColor(tag, palette) {
  const rgb = tag.match(/\brgb\s*=\s*["'](?:[a-f\d]{2})?([a-f\d]{6})["']/i)?.[1]
  const theme = tag.match(/\btheme\s*=\s*["'](\d+)["']/)?.[1]
  const color = rgb || palette?.[theme]?.rgb
  return /^[a-f\d]{6}$/i.test(color) ? '#' + color : autoBorderColor
}

function workbookBorders(data) {
  const bytes = data.files?.['xl/styles.xml']?.content
  if (!bytes || !data.Styles?.CellXf?.some(format => format.borderId)) return []
  const xml = new TextDecoder().decode(bytes)
  const borders = []
  let inBorders = false
  let border = null
  let side = null
  // Keep a color scoped to the current supported edge. A self-closing edge,
  // unsupported diagonal/vertical edge, or other XML element must not color
  // a previously opened edge. Restrict indices to the actual border list.
  for (const [tag, closing, name] of xml.matchAll(/<(\/?)(?:\w+:)?(\w+)\b[^<>]*>/g)) {
    if (name === 'borders') {
      inBorders = !closing && !tag.endsWith('/>')
      border = side = null
      continue
    }
    if (!inBorders) continue
    if (name === 'border') {
      side = null
      border = closing ? null : {}
      if (border) borders.push(border)
      if (tag.endsWith('/>')) border = null
    } else if (border && name === 'color') {
      if (!closing && side) border[side.key] = side.line + ' ' + borderColor(tag, data.Themes?.themeElements?.clrScheme)
    } else if (border) {
      side = null
      if (closing || !['left', 'right', 'top', 'bottom'].includes(name)) continue
      const line = lineStyles.get(tag.match(/\bstyle\s*=\s*["'](\w+)["']/)?.[1])
      if (!line) continue
      const key = 'border' + name[0].toUpperCase() + name.slice(1)
      border[key] = line + ' ' + autoBorderColor
      if (!tag.endsWith('/>')) side = { key, line }
    }
  }
  return borders
}

function sheetView(xml) {
  const view = xml.match(/<(?:\w+:)?sheetView\b[^<>]*>/)?.[0]
  const pane = xml.match(/<(?:\w+:)?pane\b[^<>]*>/)?.[0]
  const settings = {}
  if (view && /\bshowGridLines\s*=\s*["'](?:0|false)["']/i.test(view)) settings.showGridLines = false
  if (pane && /\bstate\s*=\s*["'](?:frozen|frozenSplit)["']/.test(pane)) {
    const rows = Number(pane.match(/\bySplit\s*=\s*["'](\d+)["']/)?.[1] || 0)
    const columns = Number(pane.match(/\bxSplit\s*=\s*["'](\d+)["']/)?.[1] || 0)
    settings.freeze = { rows: Math.min(ROWS, rows), columns: Math.min(COLUMNS, columns) }
  }
  return settings
}

function cellAppearance(format, fonts, borders) {
  const font = format.applyFont === false ? null : fonts[format.fontId]
  const appearance = {}
  if (font?.bold) appearance.bold = true
  if (font?.italic) appearance.italic = true
  if (font?.underline) appearance.underline = true
  if (font?.strike) appearance.strike = true
  const rgb = font?.color?.rgb
  if (format.fontId && !font?.color?.auto && /^[a-f\d]{6}$/i.test(rgb)) appearance.color = '#' + rgb
  const size = font?.sz / (fonts[0]?.sz || 11)
  if (size > 0 && size !== 1) appearance.scale = Math.min(2.5, Math.max(0.85, size))
  const alignment = format.applyAlignment === false ? null : format.alignment
  if (['left', 'center', 'right'].includes(alignment?.horizontal)) appearance.align = alignment.horizontal
  if (['top', 'center', 'bottom'].includes(alignment?.vertical)) appearance.vertical = alignment.vertical
  if (alignment?.wrapText !== undefined) appearance.wrap = alignment.wrapText
  if (format.fontId && font?.name !== fonts[0]?.name && /^[\p{L}\p{N} ._-]{1,64}$/u.test(font?.name || '')) {
    appearance.font = font.name
  }
  const border = borders[format.borderId]
  if (format.applyBorder !== false && border && Object.keys(border).length) appearance.borders = border
  return Object.keys(appearance).length ? appearance : null
}

// SheetJS resolves fills on cells but keeps fonts and alignment on the workbook.
// Join the styles using the worksheet's cell references and style indices.
function workbookAppearances(data) {
  const borders = workbookBorders(data)
  const styles = data.Styles?.CellXf?.map(format => cellAppearance(format, data.Styles.Fonts || [], borders))
  const styled = styles?.some(Boolean)
  const files = data.files || {}
  const rels = files['xl/_rels/workbook.xml.rels']?.content
  if (!rels) return () => ({})
  const decoder = new TextDecoder()
  const targets = new Map()
  for (const [tag] of decoder.decode(rels).matchAll(/<(?:\w+:)?Relationship\s[^<>]*>/g)) {
    const id = tag.match(/\sId\s*=\s*["']([^"']+)["']/)?.[1]
    const path = tag.match(/\sTarget\s*=\s*["'](?:\/xl\/|\.\/)?(worksheets\/[^/"']+\.xml)["']/)?.[1]
    if (id && path) targets.set(id, 'xl/' + path)
  }
  return (index, source) => {
    const part = targets.get(data.Workbook?.Sheets?.[index]?.id)
    const bytes = files[part]?.content
    if (!bytes) return {}
    const view = sheetView(decoder.decode(bytes.subarray(0, 65536)))
    if (!styled) return { view }
    const entries = new Map()
    for (const [tag] of decoder.decode(bytes).matchAll(/<(?:\w+:)?c\s[^<>]*>/g)) {
      const styleId = tag.match(/\ss\s*=\s*["'](\d+)["']/)?.[1]
      const appearance = styles[styleId]
      if (!appearance) continue
      const address = tag.match(/\sr\s*=\s*["']([A-Z]{1,3}\d{1,7})["']/)?.[1]
      if (address && source[address]) entries.set(address, appearance)
    }
    return { view, entries }
  }
}

function gridSheet(name, source) {
  const range = XLSX.utils.decode_range(source['!ref'] || 'A1')
  const full = XLSX.utils.decode_range(source['!fullref'] || source['!ref'] || 'A1')
  // Some exporters only count populated cells in the worksheet dimension.
  // A merged title may extend beyond it, including its styled empty edges.
  let height = Math.min(ROWS, range.e.r + 1)
  let width = Math.min(COLUMNS, range.e.c + 1)
  const merges = []
  let truncated = full.e.r >= ROWS || full.e.c >= COLUMNS
  for (const merge of source['!merges'] || []) {
    const { s, e } = merge
    if (s.r < 0 || s.c < 0 || s.r > e.r || s.c > e.c) continue
    if (e.r >= ROWS || e.c >= COLUMNS) {
      truncated = true
      continue
    }
    height = Math.max(height, e.r + 1)
    width = Math.max(width, e.c + 1)
    merges.push(merge)
  }
  const rows = Array.from({ length: height }, () => Array(width).fill(''))
  const widths = Array.from({ length: width }, (_, index) => source['!cols']?.[index]?.wpx || 0)
  const heights = rows.map((_, index) => {
    // Excel uses points, while the preview uses CSS pixels.
    const row = source['!rows']?.[index]
    return row?.hpt ? row.hpt * 96 / 72 : row?.hpx || 0
  })
  return {
    name, rows, widths, heights, merges, cells: {},
    truncated,
  }
}

function applyMergeBorders(sheet, appearances) {
  if (!appearances?.size) return
  for (const { s, e } of sheet.merges) {
    const key = XLSX.utils.encode_cell(s)
    const corner = appearances.get(XLSX.utils.encode_cell(e))?.borders
    const bottom = corner?.borderBottom || appearances.get(XLSX.utils.encode_cell({ r: e.r, c: s.c }))?.borders?.borderBottom
    const right = corner?.borderRight || appearances.get(XLSX.utils.encode_cell({ r: s.r, c: e.c }))?.borders?.borderRight
    if (!bottom && !right) continue
    const meta = sheet.cells[key] ??= {}
    const borders = { ...meta.appearance?.borders }
    if (right) borders.borderRight = right
    if (bottom) borders.borderBottom = bottom
    meta.appearance = { ...meta.appearance, borders }
  }
}

function readSheet(sheet, source, index, book, pending, appearances) {
  for (const address of Object.keys(source)) {
    if (address.startsWith('!')) continue
    const { r, c } = XLSX.utils.decode_cell(address)
    if (!sheet.rows[r] || c >= sheet.widths.length) continue
    const cell = source[address]
    const expression = cell.f || textExpression(cell)
    const value = cell.t === 'e' ? errorOf(cell.w) : cell.v
    const display = cell.w ?? String(cell.v ?? '')
    sheet.rows[r][c] = display
    const color = cell.s?.fgColor?.rgb
    const meta = {}
    const appearance = appearances?.get(address)
    if (appearance) meta.appearance = appearance
    if (cell.t === 'n' && Number.isFinite(cell.v)) meta.number = cell.v
    if (cell.s?.patternType === 'solid' && /^[a-f\d]{6}$/i.test(color)) meta.fill = '#' + color
    if (expression) {
      meta.formula = '=' + expression
      meta.textFormula = !cell.f
      const cached = cell.f && value != null
      meta.source = cached ? 'cached' : 'unavailable'
      if (cached) book.setValue(index, r + 1, c + 1, value)
      else {
        if (cell.f) sheet.rows[r][c] = '—'
        book.setFormula(index, r + 1, c + 1, expression)
        pending.push({ sheet, index, r, c, meta, format: cell.z })
      }
    } else if (value != null) book.setValue(index, r + 1, c + 1, value)
    if (meta.number !== undefined || meta.formula || meta.fill || meta.appearance) sheet.cells[address] = meta
  }
}

// Keep workbook coordinates during evaluation. Only project to the visible
// grid after references to hidden cells and sheets have been resolved.
function visibleAxis(entries, length) {
  const positions = []
  const indices = []
  for (let i = 0; i < length; i++) {
    positions.push(indices.length)
    if (!entries?.[i]?.hidden) indices.push(i)
  }
  positions.push(indices.length)
  return { positions, indices }
}

function visibleSheet(sheet, source) {
  const row = visibleAxis(source['!rows'], sheet.rows.length)
  const col = visibleAxis(source['!cols'], sheet.widths.length)
  if (row.indices.length === sheet.rows.length && col.indices.length === sheet.widths.length) return sheet
  const cells = {}
  for (const [key, meta] of Object.entries(sheet.cells)) {
    const { r, c } = XLSX.utils.decode_cell(key)
    if (!source['!rows']?.[r]?.hidden && !source['!cols']?.[c]?.hidden) cells[key] = meta
  }
  const merges = []
  for (const { s, e } of sheet.merges) {
    const start = { r: row.positions[s.r], c: col.positions[s.c] }
    const end = { r: row.positions[e.r + 1] - 1, c: col.positions[e.c + 1] - 1 }
    if (end.r >= start.r && end.c >= start.c) merges.push({ s: start, e: end })
  }
  const freeze = sheet.freeze && {
    rows: row.positions[Math.min(sheet.freeze.rows, sheet.rows.length)],
    columns: col.positions[Math.min(sheet.freeze.columns, sheet.widths.length)],
  }
  return {
    ...sheet, cells, merges, freeze,
    rows: row.indices.map(r => col.indices.map(c => sheet.rows[r][c])),
    heights: row.indices.map(r => sheet.heights[r]),
    widths: col.indices.map(c => sheet.widths[c]),
    // Include the first blank coordinate so the grid continues at the right number.
    rowIndices: [...row.indices, sheet.rows.length],
    colIndices: [...col.indices, sheet.widths.length],
  }
}

export function readWorkbookPreview(input) {
  const data = XLSX.read(new Uint8Array(input), {
    type: 'array', sheetRows: ROWS, cellStyles: true, cellNF: true, sheetStubs: true, bookFiles: true,
  })
  const date1904 = Boolean(data.Workbook?.WBProps?.date1904)
  const book = new Workbook({ date1904 })
  const pending = []
  const appearanceFor = workbookAppearances(data)
  const partial = data.SheetNames.length > SHEETS
  const isVisible = index => !data.Workbook?.Sheets?.[index]?.Hidden
  // An incomplete workbook cannot be recalculated. Spend the bounded preview
  // slots on visible sheets, keeping original indices for XML relationships.
  const indices = data.SheetNames.map((_, index) => index)
    .filter(index => !partial || isVisible(index)).slice(0, SHEETS)
  // Register every included sheet before parsing expressions, including
  // forward references. Hidden dependencies remain available to evaluation.
  for (const sourceIndex of indices) book.addSheet(data.SheetNames[sourceIndex])
  const sheets = indices.map((sourceIndex, index) => {
    const name = data.SheetNames[sourceIndex]
    const source = data.Sheets[name] || {}
    const sheet = gridSheet(name, source)
    const { view, entries } = appearanceFor(sourceIndex, source)
    Object.assign(sheet, view)
    readSheet(sheet, source, index, book, pending, entries)
    applyMergeBorders(sheet, entries)
    return sheet
  })
  if (!sheets.length) throw new Error('Invalid spreadsheet: no worksheets were found')
  // A partial range would silently turn excluded inputs into zeroes.
  const truncated = partial || sheets.some(sheet => sheet.truncated)
  if (pending.length && !truncated) {
    book.evaluateAll()
    for (const { sheet, index, r, c, meta, format } of pending) {
      const record = book.record(index, r + 1, c + 1)
      if (!['computed', 'volatile'].includes(record?.provenance)) continue
      const value = record.value
      const displayFormat = meta.textFormula ? trialFormat(sheet, r, c, format) : format
      sheet.rows[r][c] = displayValue(value, displayFormat, date1904)
      if (typeof value === 'number') meta.number = value
      meta.source = meta.textFormula ? 'simulated' : 'computed'
    }
  }
  const visible = sheets.filter((_, index) => isVisible(indices[index]))
  if (!visible.length) throw new Error('No visible worksheets within the preview limit')
  const saved = sheets[indices.indexOf(data.Workbook?.WBView?.[0]?.activeTab)]
  return {
    sheets: visible.map(sheet => visibleSheet(sheet, data.Sheets[sheet.name] || {})),
    activeSheet: Math.max(0, visible.indexOf(saved)),
    truncated,
  }
}
