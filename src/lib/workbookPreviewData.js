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

function cellAppearance(format, fonts) {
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
  const align = format.alignment?.horizontal
  if (format.applyAlignment !== false && ['left', 'center', 'right'].includes(align)) appearance.align = align
  return Object.keys(appearance).length ? appearance : null
}

// SheetJS resolves fills on cells but keeps fonts and alignment on the workbook.
// Join the styles using the worksheet's cell references and style indices.
function workbookAppearances(data) {
  const styles = data.Styles?.CellXf?.map(format => cellAppearance(format, data.Styles.Fonts || []))
  const files = data.files || {}
  const rels = files['xl/_rels/workbook.xml.rels']?.content
  if (!rels || !styles?.some(Boolean)) return () => null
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
    if (!bytes) return null
    const entries = new Map()
    for (const [tag] of decoder.decode(bytes).matchAll(/<(?:\w+:)?c\s[^<>]*>/g)) {
      const styleId = tag.match(/\ss\s*=\s*["'](\d+)["']/)?.[1]
      const appearance = styles[styleId]
      if (!appearance) continue
      const address = tag.match(/\sr\s*=\s*["']([A-Z]{1,3}\d{1,7})["']/)?.[1]
      if (address && source[address]) entries.set(address, appearance)
    }
    return entries
  }
}

function gridSheet(name, source) {
  const range = XLSX.utils.decode_range(source['!ref'] || 'A1')
  const full = XLSX.utils.decode_range(source['!fullref'] || source['!ref'] || 'A1')
  const height = Math.min(ROWS, range.e.r + 1)
  const width = Math.min(COLUMNS, range.e.c + 1)
  const rows = Array.from({ length: height }, () => Array(width).fill(''))
  const widths = Array.from({ length: width }, (_, index) => source['!cols']?.[index]?.wpx || 0)
  const heights = rows.map((_, index) => source['!rows']?.[index]?.hpx || 0)
  const merges = (source['!merges'] || []).filter(({ s, e }) =>
    s.r >= 0 && s.c >= 0 && e.r < height && e.c < width && s.c <= e.c && s.r <= e.r)
  return {
    name, rows, widths, heights, merges, cells: {},
    truncated: full.e.r >= ROWS || full.e.c >= COLUMNS,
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

export function readWorkbookPreview(input) {
  const data = XLSX.read(new Uint8Array(input), {
    type: 'array', sheetRows: ROWS, cellStyles: true, cellNF: true, sheetStubs: true, bookFiles: true,
  })
  const date1904 = Boolean(data.Workbook?.WBProps?.date1904)
  const book = new Workbook({ date1904 })
  const pending = []
  const appearanceFor = workbookAppearances(data)
  const sheets = data.SheetNames.slice(0, SHEETS).map((name, index) => {
    book.addSheet(name)
    const source = data.Sheets[name] || {}
    const sheet = gridSheet(name, source)
    readSheet(sheet, source, index, book, pending, appearanceFor(index, source))
    return sheet
  })
  if (!sheets.length) throw new Error('Invalid spreadsheet: no worksheets were found')
  // A partial range would silently turn excluded inputs into zeroes.
  const truncated = data.SheetNames.length > SHEETS || sheets.some(sheet => sheet.truncated)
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
  return { sheets, truncated }
}
