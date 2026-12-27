import assert from 'node:assert/strict'
import test from 'node:test'
import JSZip from 'jszip'
import * as XLSX from '@e965/xlsx'
import { readWorkbookPreview } from '../src/lib/workbookPreviewData.js'
import { address, ROW_LABEL, selectionText, selectionSummary, sheetLayout } from '../src/pages/ChatSplit/preview/worksheetLayout.js'

test('fit keeps compact columns legible and the last column visible for a seven-column sheet', () => {
  const rows = [
    ['序号', '名称', '分组', '类型', '当前负责人', '上任负责人', '备注信息'],
    ['1', '运营部', '一组', '常规项', '王小明', '小张', '协调、跟进、跟踪反馈'],
  ]
  for (const width of [390, 466, 680]) {
    const visible = width - 12 // include scrollbar rounding on fractional-DPI desktops
    const layout = sheetLayout({ rows }, 'fit', visible)
    assert.ok(layout.x[7] + ROW_LABEL <= visible, String(width))
    assert.ok(layout.fontSize >= 13)
    assert.ok(layout.widths[1] >= layout.fontSize * 3 + 11)
    if (width >= 466) assert.ok(layout.widths[4] >= layout.fontSize * 5 + 5)
  }
  assert.equal(sheetLayout({ rows }, 100, 390).scale, 1)
  assert.equal(sheetLayout({ rows, widths: [121] }, 100, 390).widths[0], 121)
})

test('hidden cells stay available to formulas, but visible rows keep the original addresses and selection values', async () => {
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([
    ['Item', 'Internal', 'Count', 'Total'],
    ['Hidden', 5, 3, 7],
    ['Visible', 4, 2, 0],
    ['Footer'],
  ])
  sheet.D3 = { t: 'n', f: 'SUM(B2:C3)+Rates!A1' }
  sheet['!merges'] = [XLSX.utils.decode_range('A4:C4')]
  sheet['!cols'] = [{ wpx: 90 }, { hidden: true }, { wpx: 122 }]
  sheet['!rows'] = [{ hpt: 27 }, { hidden: true }]
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['index']]), 'Contents')
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[9]]), 'Rates')
  XLSX.utils.book_append_sheet(book, sheet, 'Report')
  XLSX.utils.book_set_sheet_visibility(book, 1, 2)
  const zip = await JSZip.loadAsync(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  const workbook = await zip.file('xl/workbook.xml').async('string')
  zip.file('xl/workbook.xml', workbook.replace('<sheets>', '<bookViews><workbookView activeTab="2"/></bookViews><sheets>'))
  const preview = await readWorkbookPreview(await zip.generateAsync({ type: 'uint8array' }))
  assert.deepEqual(preview.sheets.map(s => s.name), ['Contents', 'Report'])
  assert.equal(preview.activeSheet, 1)
  const report = preview.sheets[1]
  assert.deepEqual(report.rows[1], ['Visible', '2', '23'])
  assert.equal(report.cells.D3.number, 23)
  assert.equal(address({ r: 1, c: 2 }, report), 'D3')
  assert.equal(address({ r: 3, c: 3 }, report), 'E5')
  assert.deepEqual(report.merges[0], { s: { r: 2, c: 0 }, e: { r: 2, c: 1 } })
  const range = { left: 0, right: 2, top: 0, bottom: 1 }
  assert.equal(selectionText(report, range, false), 'Item\tCount\tTotal\nVisible\t2\t23')
  assert.equal(selectionSummary(report, range, false, (_, info) => info.sum), '25')
})

test('XLSX preview restores authored borders, wrapping, grid visibility and frozen pane coordinates', async () => {
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([['Name', 'Price'], ['One', 'two\nthree\nfour\nfive']])
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet')
  const zip = await JSZip.loadAsync(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  const styles = await zip.file('xl/styles.xml').async('string')
  zip.file('xl/styles.xml', styles
    .replace('<borders count="1">', '<borders count="2">')
    .replace('</borders>', '<border><right style="thin"/><bottom style="double"><color rgb="FF006B48"/></bottom></border></borders>')
    .replace('<cellXfs count="1">', '<cellXfs count="2">')
    .replace('</cellXfs>', '<xf fontId="0" fillId="0" borderId="1"><alignment wrapText="1" vertical="top"/></xf></cellXfs>'))
  const xml = await zip.file('xl/worksheets/sheet1.xml').async('string')
  zip.file('xl/worksheets/sheet1.xml', xml
    .replace(/<sheetViews>.*?<\/sheetViews>/, '<sheetViews><sheetView showGridLines="0"><pane xSplit="1" ySplit="1" state="frozen"/></sheetView></sheetViews>')
    .replace('<c r="B2"', '<c r="B2" s="1"'))
  const { sheets: [result] } = await readWorkbookPreview(await zip.generateAsync({ type: 'uint8array' }))
  assert.equal(result.showGridLines, false)
  assert.deepEqual(result.freeze, { rows: 1, columns: 1 })
  assert.equal(result.cells.B2.appearance.vertical, 'top')
  assert.equal(result.cells.B2.appearance.wrap, true)
  assert.equal(result.cells.B2.appearance.borders.borderBottom, '3px double #006B48')
  assert.equal(result.cells.B2.appearance.borders.borderRight, '1px solid var(--sheet-auto-border)')
  const layout = sheetLayout(result, 100, 500)
  assert.ok(layout.heights[1] >= layout.fontSize * 1.25 * 4)
  assert.equal(layout.plainTable, false)
})

test('hidden sheets do not exhaust the preview slots and partial workbooks skip recalculation', async () => {
  const book = XLSX.utils.book_new()
  for (let i = 0; i < 24; i++) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[i]]), 'Input' + i)
    XLSX.utils.book_set_sheet_visibility(book, i, 1)
  }
  const sheet = XLSX.utils.aoa_to_sheet([['Total', 0]])
  sheet.B1 = { t: 'n', f: 'Input2!A1+1' }
  XLSX.utils.book_append_sheet(book, sheet, 'Report')
  const result = await readWorkbookPreview(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  assert.deepEqual(result.sheets.map(s => s.name), ['Report'])
  assert.equal(result.truncated, true)
  assert.equal(result.sheets[0].cells.B1.source, 'unavailable')
})

test('merge bounds extend past sparse data and edge borders do not alter a shared style', async () => {
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([['Title'], [], ['Label']])
  sheet['!merges'] = [XLSX.utils.decode_range('A1:D2')]
  XLSX.utils.book_append_sheet(book, sheet, 'Report')
  const zip = await JSZip.loadAsync(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  const styles = await zip.file('xl/styles.xml').async('string')
  zip.file('xl/styles.xml', styles
    .replace('<borders count="1">', '<borders count="2">')
    .replace('</borders>', '<border><bottom style="medium"><color rgb="FF083F80"/></bottom></border></borders>')
    .replace('<cellXfs count="1">', '<cellXfs count="3">')
    .replace('</cellXfs>', '<xf fontId="0" fillId="0" borderId="1"/><xf fontId="0" fillId="0" borderId="0"><alignment horizontal="center"/></xf></cellXfs>'))
  const xml = await zip.file('xl/worksheets/sheet1.xml').async('string')
  zip.file('xl/worksheets/sheet1.xml', xml
    .replace(/<c r="(A[13])"/g, '<c r="$1" s="2"')
    .replace('<row r="3"', '<row r="2"><c r="D2" s="1"/></row><row r="3"'))
  const { sheets: [result] } = await readWorkbookPreview(await zip.generateAsync({ type: 'uint8array' }))
  assert.equal(result.widths.length, 4)
  assert.equal(result.merges[0].e.c, 3)
  assert.equal(result.cells.A1.appearance.borders.borderBottom, '2px solid #083F80')
  assert.equal(result.cells.A1.appearance.align, 'center')
  assert.equal(result.cells.A3.appearance.borders, undefined)
})

test('unsupported diagonal color cannot override a self-closing authored side', async () => {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Name', 'Price']]), 'Sheet')
  const zip = await JSZip.loadAsync(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  const styles = await zip.file('xl/styles.xml').async('string')
  zip.file('xl/styles.xml', styles
    .replace('<borders count="1">', '<borders count="2">')
    .replace('</borders>', '<border><right style="thin"/><diagonal style="thick"><color rgb="FFFF0000"/></diagonal><bottom style="double"><color rgb="FF006B48"/></bottom></border></borders>')
    .replace('<cellXfs count="1">', '<cellXfs count="2">')
    .replace('</cellXfs>', '<xf fontId="0" fillId="0" borderId="1"/></cellXfs>'))
  const xml = await zip.file('xl/worksheets/sheet1.xml').async('string')
  zip.file('xl/worksheets/sheet1.xml', xml.replace('<c r="B1"', '<c r="B1" s="1"'))
  const { sheets: [result] } = readWorkbookPreview(await zip.generateAsync({ type: 'uint8array' }))
  assert.deepEqual(result.cells.B1.appearance.borders, {
    borderRight: '1px solid var(--sheet-auto-border)', borderBottom: '3px double #006B48',
  })
})

test('forward references to a later hidden dependency remain available', () => {
  const book = XLSX.utils.book_new()
  const report = XLSX.utils.aoa_to_sheet([['Total', 0]])
  report.B1 = { t: 'n', f: 'Rates!A1+3' }
  XLSX.utils.book_append_sheet(book, report, 'Report')
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[4]]), 'Rates')
  XLSX.utils.book_set_sheet_visibility(book, 1, 1)
  const result = readWorkbookPreview(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  assert.deepEqual(result.sheets.map(sheet => sheet.name), ['Report'])
  assert.equal(result.sheets[0].cells.B1.source, 'computed')
  assert.equal(result.sheets[0].cells.B1.number, 7)
})

test('merged ranges outside the read limit mark the sheet partial instead of pretending complete', () => {
  const book = XLSX.utils.book_new()
  const report = XLSX.utils.aoa_to_sheet([['Title']])
  report['!merges'] = [XLSX.utils.decode_range('A1:CX1')]
  XLSX.utils.book_append_sheet(book, report, 'Report')
  const result = readWorkbookPreview(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  assert.equal(result.truncated, true)
  assert.equal(result.sheets[0].merges.length, 0)
  assert.ok(result.sheets[0].widths.length <= 100)
})
