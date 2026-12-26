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

function readSheet(sheet, source, index, book, pending) {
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
    if (meta.number !== undefined || meta.formula || meta.fill) sheet.cells[address] = meta
  }
}

export function readWorkbookPreview(input) {
  const data = XLSX.read(new Uint8Array(input), {
    type: 'array', sheetRows: ROWS, cellStyles: true, cellNF: true, sheetStubs: true,
  })
  const date1904 = Boolean(data.Workbook?.WBProps?.date1904)
  const book = new Workbook({ date1904 })
  const pending = []
  const sheets = data.SheetNames.slice(0, SHEETS).map((name, index) => {
    book.addSheet(name)
    const source = data.Sheets[name] || {}
    const sheet = gridSheet(name, source)
    readSheet(sheet, source, index, book, pending)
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
