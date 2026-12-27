export const ROW_LABEL = 32

export function columnLabel(index) {
  let label = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + (n - 1) % 26) + label
  }
  return label
}

export function sourceIndex(indices, index) {
  if (!indices) return index
  return indices[index] ?? indices.at(-1) + index - (indices.length - 1)
}

export function address({ r, c }, sheet) {
  return columnLabel(sourceIndex(sheet?.colIndices, c)) + (sourceIndex(sheet?.rowIndices, r) + 1)
}

export function displayCell(sheet, r, c, original) {
  const meta = sheet.cells?.[address({ r, c }, sheet)]
  if (original && meta?.textFormula) return meta.formula
  return sheet.rows[r]?.[c] ?? ''
}

export function rangeOf(anchor, cursor) {
  return {
    top: Math.min(anchor.r, cursor.r), bottom: Math.max(anchor.r, cursor.r),
    left: Math.min(anchor.c, cursor.c), right: Math.max(anchor.c, cursor.c),
  }
}

export function selectionText(sheet, range, original) {
  const lines = []
  for (let r = range.top; r <= range.bottom; r++) {
    const row = []
    for (let c = range.left; c <= range.right; c++) {
      const text = String(displayCell(sheet, r, c, original))
      row.push(/[\t\n\r"]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text)
    }
    lines.push(row.join('\t'))
  }
  return lines.join('\n')
}

export function selectionSummary(sheet, range, original, t) {
  const count = (range.bottom - range.top + 1) * (range.right - range.left + 1)
  if (count < 2) return ''
  let numbers = 0
  let total = 0
  for (let r = range.top; r <= range.bottom; r++) {
    for (let c = range.left; c <= range.right; c++) {
      const meta = sheet.cells?.[address({ r, c }, sheet)]
      if (original && meta?.textFormula) continue
      const value = meta?.number ?? sheet.rows[r]?.[c]
      if (typeof value === 'number' && Number.isFinite(value)) {
        total += value
        numbers++
      }
    }
  }
  return numbers ? t('chatPreview.sheetSummary', { count, sum: total.toLocaleString(undefined, { maximumSignificantDigits: 12 }) })
    : t('chatPreview.sheetSelection', { count })
}

function textWidth(value, fontSize) {
  // Uppercase identifiers and full-width labels need more room than prose.
  const sample = value.slice(0, 100)
  const units = sample.replace(/[\u0100-\uffff]/g, 'xx').length
  const capitals = sample.match(/[A-Z]/g)?.length || 0
  return (units * 0.5 + capitals * 0.16) * fontSize
}

// Prefer a line break between short list items instead of inside a word.
export function listParts(value) {
  if (typeof value !== 'string' || !value.includes('、') || value.length > 80) return null
  const items = value.split(/(?<=、)/u)
  return items.every(item => item.length <= 5) ? items : null
}

function textLines(value, size, available) {
  const parts = listParts(value)
  if (!parts) {
    return value.split(/\r\n?|\n/).reduce((count, line) =>
      count + Math.max(1, Math.ceil(textWidth(line, size) / available)), 0)
  }
  let used = 0
  let lines = 1
  for (const part of parts) {
    const width = textWidth(part, size)
    if (used && used + width > available) { used = 0; lines++ }
    used += width
  }
  return lines
}

export function splitHeading(value) {
  return typeof value === 'string' && value.match(/^(.+?)([（(][^（）()]{1,10}[）)])$/)
}

export function contentWidth(sheet, layout, col, original) {
  let width = 0
  for (let r = 0; r < sheet.rows.length; r++) {
    const key = address({ r, c: col }, sheet)
    if (layout.merges.has(key)) continue
    const size = layout.fontSize * (sheet.cells?.[key]?.appearance?.scale || 1)
    const lines = String(displayCell(sheet, r, col, original)).split(/\r\n?|\n/)
    for (const line of lines) width = Math.max(width, textWidth(line, size))
    if (width >= 780) return 800
  }
  return Math.max(40, Math.ceil(width + 20))
}

function estimatedWidth(rows, col) {
  let width = 0
  for (const row of rows.slice(0, 80)) {
    const value = String(row[col] ?? '')
    if (value.startsWith('=')) continue
    width = Math.max(width, textWidth(value, 14))
  }
  return Math.max(84, Math.min(320, width + 20))
}

// Prefer compact columns over reducing the type size. Only unformatted
// tables can trade some of a long description's width for a second line.
function fitTable(rows, base, available) {
  const columns = base.length
  const natural = base.reduce((sum, width) => sum + width, 0)
  if (natural <= available) return { widths: base, scale: 1 }
  const scale = Math.max(13 / 14, available / natural)
  const size = 14 * scale
  const compact = []
  const wrapped = []
  for (let c = 0; c < columns; c++) {
    const label = String(rows[0][c] ?? '')
    const parts = splitHeading(label)
    const title = parts ? Math.max(textWidth(parts[1], size), textWidth(parts[2], size)) : textWidth(label, size)
    let body = 0
    for (const row of rows.slice(1, 80)) {
      const value = String(row[c] ?? '')
      if (!value.startsWith('=')) body = Math.max(body, textWidth(value, size))
    }
    const naturalWidth = Math.max(36, title + 7, body + 12)
    compact.push(Math.min(base[c], Math.ceil(Math.min(naturalWidth, size * 6 + 12))))
    const shortTitle = Math.min(title, Math.ceil(title / (2 * size)) * size)
    const shortBody = body > size * 3 ? Math.ceil(body / (2 * size)) * size : body
    wrapped.push(Math.min(compact[c], Math.ceil(Math.max(32, shortTitle + 5, shortBody + 12))))
  }
  const total = sizes => sizes.reduce((sum, width) => sum + width, 0)
  const smallest = total(compact) > available ? wrapped : compact
  const target = smallest === wrapped ? compact : base
  const minimum = total(smallest)
  const fraction = Math.max(0, (available - minimum) / Math.max(1, total(target) - minimum))
  const widths = smallest.map((value, i) => value + Math.floor((target[i] - value) * fraction))
  return { widths, scale }
}

function offsets(sizes) {
  const values = [0]
  for (const size of sizes) values.push(values.at(-1) + size)
  return values
}

export function sheetLayout(sheet, zoom, frameWidth, columnWidths = {}) {
  const columns = sheet.rows.reduce((width, row) => Math.max(width, row.length), 0)
  const base = Array.from({ length: Math.max(20, columns) }, (_, c) => {
    const width = sheet.widths?.[c]
    return width ? Math.max(32, Math.min(480, width)) : estimatedWidth(sheet.rows, c)
  })
  const firstRow = sheet.rows[0] || []
  const plainTable = sheet.showGridLines !== false && !sheet.merges?.length
    && sheet.rows.length > 1 && firstRow.filter(Boolean).length >= 2
    && firstRow.every((value, c) => {
      const meta = sheet.cells?.[address({ r: 0, c }, sheet)]
      return !meta?.fill && !meta?.appearance && !meta?.formula && meta?.number === undefined && typeof value !== 'number'
    })
  const availableWidth = frameWidth - ROW_LABEL
  const fit = zoom === 'fit' && frameWidth > 0
  const natural = base.slice(0, columns).reduce((sum, width) => sum + width, 0)
  const auto = fit && plainTable && !sheet.widths?.some(Boolean)
    ? fitTable(sheet.rows, base.slice(0, columns), availableWidth) : null
  const fitScale = auto?.scale ?? Math.max(0.7, Math.min(1, availableWidth / (natural || 1)))
  const scale = fit ? fitScale : Number(zoom) / 100 || 1
  const fontSize = Math.max(14 * scale, Math.min(13, 19 * scale))
  const widths = base.map((width, c) => {
    if (columnWidths[c]) return Math.round(columnWidths[c] * scale)
    return auto?.widths[c] ?? Math.floor(width * scale)
  })
  const merges = new Map()
  // Map covered coordinates to the anchor so a selection cannot land on
  // one of the invisible cells underneath a merged title.
  let remaining = columns * sheet.rows.length
  for (const merge of sheet.merges || []) {
    const { s, e } = merge
    remaining -= (e.r - s.r + 1) * (e.c - s.c + 1)
    if (remaining < 0) break
    for (let r = s.r; r <= e.r; r++) {
      for (let c = s.c; c <= e.c; c++) merges.set(address({ r, c }, sheet), merge)
    }
  }
  const x = offsets(widths)
  const heights = Array.from({ length: Math.max(70, sheet.rows.length) }, (_, r) => {
    const header = plainTable && r === 0
    const minimum = Math.max(header ? 30 : 23, Math.round((header ? 32 : 25) * scale))
    if (sheet.heights?.[r]) {
      const px = sheet.heights[r]
      return Math.max(1, Math.round(Math.min(540, px) * scale))
    }
    // Let labels and descriptions wrap in narrow panes. Expressions belong
    // in the formula bar and must never inflate a whole row.
    let height = minimum
    sheet.rows[r]?.forEach((value, c) => {
      if (value == null || value === '') return
      const key = address({ r, c }, sheet)
      const meta = sheet.cells?.[key]
      const size = fontSize * (meta?.appearance?.scale || 1)
      height = Math.max(height, Math.ceil(size * 1.25) + 5)
      if (meta?.number !== undefined || typeof value !== 'string' || value.startsWith('=')
        || meta?.appearance?.wrap === false) return
      const merge = merges.get(key)
      if (merge && merge.s.r !== merge.e.r) return
      const padding = header ? 0.2 : 0.76
      const available = x[(merge?.e.c ?? c) + 1] - x[c] - size * padding - 2
      if (available <= 0) return
      let lines = textLines(value, size, available)
      const parts = header && lines > 1 && splitHeading(value)
      if (parts) lines = Math.ceil(textWidth(parts[1], size) / available) + Math.ceil(textWidth(parts[2], size) / available)
      const maxLines = meta?.appearance?.wrap || /[\r\n]/.test(value) ? 20 : 3
      if (lines > 1) height = Math.max(height, Math.ceil(size * 1.25 * Math.min(lines, maxLines)) + 5)
    })
    return height
  })
  return { widths, heights, x, y: offsets(heights), scale, fontSize, merges, plainTable }
}

export function firstVisible(offsets, start) {
  let low = 0
  let high = offsets.length - 1
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (offsets[mid] <= start) low = mid
    else high = mid
  }
  return low
}
