export function columnLabel(index) {
  let label = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + (n - 1) % 26) + label
  }
  return label
}

export function address({ r, c }) {
  return columnLabel(c) + (r + 1)
}

export function displayCell(sheet, r, c, original) {
  const meta = sheet.cells?.[address({ r, c })]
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
      const meta = sheet.cells?.[address({ r, c })]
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
  // Full-width characters take roughly one em, Latin letters and digits half.
  const units = value.slice(0, 100).replace(/[\u0100-\uffff]/g, 'xx').length
  return units * fontSize * 0.5
}

function estimatedWidth(rows, col) {
  let width = 0
  for (const row of rows.slice(0, 80)) {
    const value = String(row[col] ?? '')
    if (value.startsWith('=')) continue
    width = Math.max(width, textWidth(value, 13))
  }
  return Math.max(76, Math.min(270, width + 18))
}

function offsets(sizes) {
  const values = [0]
  for (const size of sizes) values.push(values.at(-1) + size)
  return values
}

export function sheetLayout(sheet, zoom, frameWidth) {
  const columns = sheet.rows.reduce((width, row) => Math.max(width, row.length), 0)
  const base = Array.from({ length: Math.max(20, columns) }, (_, c) => {
    const width = sheet.widths?.[c]
    return width ? Math.max(32, Math.min(480, width)) : estimatedWidth(sheet.rows, c)
  })
  const natural = base.slice(0, columns).reduce((sum, width) => sum + width, 0)
  const fit = Math.max(0.7, Math.min(1, (frameWidth - 46) / (natural || 1)))
  const scale = zoom === 'fit' && frameWidth > 0 ? fit : Number(zoom) / 100 || 1
  const fontSize = Math.max(13 * scale, Math.min(12, 16 * scale))
  const widths = base.map(width => Math.floor(width * scale))
  const merges = new Map()
  // Map covered coordinates to the anchor so a selection cannot land on
  // one of the invisible cells underneath a merged title.
  let remaining = columns * sheet.rows.length
  for (const merge of sheet.merges || []) {
    const { s, e } = merge
    remaining -= (e.r - s.r + 1) * (e.c - s.c + 1)
    if (remaining < 0) break
    for (let r = s.r; r <= e.r; r++) {
      for (let c = s.c; c <= e.c; c++) merges.set(address({ r, c }), merge)
    }
  }
  const x = offsets(widths)
  const heights = Array.from({ length: Math.max(70, sheet.rows.length) }, (_, r) => {
    const minimum = Math.max(r === 0 ? 28 : 22, Math.round((r === 0 ? 32 : 26) * scale))
    if (sheet.heights?.[r]) return Math.max(minimum, Math.round(Math.min(240, sheet.heights[r]) * scale))
    // Let labels and descriptions wrap in narrow panes. Expressions belong
    // in the formula bar and must never inflate a whole row.
    let height = minimum
    sheet.rows[r]?.forEach((value, c) => {
      if (typeof value !== 'string' || !value || value.startsWith('=')) return
      const key = address({ r, c })
      if (sheet.cells?.[key]?.number !== undefined) return
      const merge = merges.get(key)
      if (merge && merge.s.r !== merge.e.r) return
      const padding = r === 0 ? 0.4 : 0.76
      const available = x[(merge?.e.c ?? c) + 1] - x[c] - fontSize * padding - 1
      if (available <= 0) return
      const lines = Math.ceil(textWidth(value, fontSize) / available)
      if (lines > 1) height = Math.max(height, Math.ceil(fontSize * 1.25 * Math.min(lines, 3)) + 5)
    })
    return height
  })
  return { widths, heights, x, y: offsets(heights), scale, fontSize, merges }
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
