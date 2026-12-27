import assert from 'node:assert/strict'
import test from 'node:test'
import JSZip from 'jszip'
import { readPreviewBytes } from '../src/lib/previewBytes.js'
import { address, ROW_LABEL, selectionSummary, selectionText, sheetLayout } from '../src/pages/ChatSplit/preview/worksheetLayout.js'

import {
  classifyDirectFile,
  loadDirectFilePreview,
  parseDelimitedPreview,
  parseDocxPreview,
  parsePptxPreview,
  parseXlsxPreview,
  withArtifactPreviewMode,
} from '../src/lib/directFilePreview.js'

test('classifies mainstream direct file formats and keeps unknown binaries download-only', () => {
  const cases = {
    'report.pdf': 'pdf', 'photo.avif': 'image', 'scan.bmp': 'image', 'page.svg': 'image', 'still.jfif': 'image', 'icon.ico': 'image', 'index.html': 'html',
    'notes.md': 'markdown', 'app.tsx': 'code', 'data.json': 'json', 'feed.xml': 'xml',
    'table.csv': 'csv', 'table.tsv': 'csv', 'report.docx': 'docx', 'book.ods': 'xlsx',
    'book.xls': 'xlsx', 'deck.pptx': 'pptx', 'voice.opus': 'audio', 'movie.ogv': 'video',
    'archive.zip': 'unsupported', 'program.exe': 'unsupported',
  }
  for (const [filename, expected] of Object.entries(cases)) {
    assert.equal(classifyDirectFile({ filename }), expected, filename)
  }
  assert.equal(withArtifactPreviewMode('/api/artifacts/report.pdf?token=abc'), '/api/artifacts/report.pdf?token=abc&preview=1')
  assert.equal(withArtifactPreviewMode('/api/artifacts/report.pdf?preview=0&token=abc'), '/api/artifacts/report.pdf?preview=1&token=abc')
  assert.equal(withArtifactPreviewMode('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=')
  assert.equal(withArtifactPreviewMode('blob:http://localhost/opaque-id'), 'blob:http://localhost/opaque-id')
  assert.equal(classifyDirectFile({ type: 'png' }), 'image')
  assert.equal(classifyDirectFile({ type: 'text/plain; charset=utf-8' }), 'text')
})

test('parses real DOCX paragraphs and headings from OOXML bytes', async () => {
  const zip = new JSZip()
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>项目总结</w:t></w:r></w:p>
    <w:p><w:r><w:t>本周完成核心功能。</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>补齐测试</w:t></w:r></w:p>
  </w:body></w:document>`)
  const preview = await parseDocxPreview(await zip.generateAsync({ type: 'nodebuffer' }), 'fallback.docx')
  assert.equal(preview.title, '项目总结')
  assert.deepEqual(preview.blocks, [
    { type: 'paragraph', text: '本周完成核心功能。' },
    { type: 'bullet', text: '补齐测试' },
  ])
})

test('parses real PPTX slide text from OOXML bytes', async () => {
  const zip = new JSZip()
  zip.file('ppt/slides/slide1.xml', '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>封面</a:t></a:r></a:p><a:p><a:r><a:t>年度复盘</a:t></a:r></a:p></p:sld>')
  zip.file('ppt/slides/slide2.xml', '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>成果</a:t></a:r></a:p><a:p><a:r><a:t>增长 42%</a:t></a:r></a:p></p:sld>')
  const preview = await parsePptxPreview(await zip.generateAsync({ type: 'nodebuffer' }), '年度报告.pptx')
  assert.equal(preview.slides.length, 2)
  assert.equal(preview.slides[1].title, '成果')
  assert.match(preview.content, /增长 42%/)
})

test('parses real XLSX worksheets and cell values', async () => {
  const module = await import('@e965/xlsx')
  const XLSX = module.default || module
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['月份', '收入'], ['一月', 1200]]), '销售')
  const bytes = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' })
  const preview = await parseXlsxPreview(bytes)
  assert.equal(preview.sheets[0].name, '销售')
  assert.deepEqual(preview.sheets[0].rows, [['月份', '收入'], ['一月', '1200']])
})

test('parses legacy XLS and OpenDocument spreadsheet bytes', async () => {
  const module = await import('@e965/xlsx')
  const XLSX = module.default || module
  for (const bookType of ['xls', 'ods']) {
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ['Format', 'Value'],
      [bookType.toUpperCase(), 42],
    ]), 'Data')
    const bytes = XLSX.write(workbook, { type: 'array', bookType })
    const preview = await parseXlsxPreview(bytes)
    assert.deepEqual(preview.sheets[0].rows, [
      ['Format', 'Value'],
      [bookType.toUpperCase(), '42'],
    ], bookType)
  }
})

test('loads and formats JSON/CSV text previews', async () => {
  const json = await loadDirectFilePreview({
    file: { filename: 'data.json' }, url: '/data.json',
    fetchImpl: async () => new Response('{"ready":true}', { headers: { 'content-type': 'application/json' } }),
  })
  assert.match(json.text, /\n {2}"ready": true\n/)

  const csv = await loadDirectFilePreview({
    file: { filename: 'data.csv' }, url: '/data.csv',
    fetchImpl: async () => new Response('name,note\nalpha,"one, two"'),
  })
  assert.deepEqual(csv.rows, [['name', 'note'], ['alpha', 'one, two']])
  assert.deepEqual(parseDelimitedPreview('a\tb\n1\t2', '\t'), [['a', 'b'], ['1', '2']])
})

test('Windows exports preserve Chinese text, quoted separators and table boundaries', async () => {
  const load = (filename, bytes) => loadDirectFilePreview({
    file: { filename }, url: '/test', fetchImpl: async () => new Response(bytes),
  })
  const gbk = await load('sample.txt', Uint8Array.of(0xd6, 0xd0, 0xce, 0xc4))
  assert.equal(gbk.text, '中文')
  const csv = await load('sample.csv', Buffer.from('\ufeffsep=;\r\n项目;备注\r\n一;"a;b"\r\n', 'utf16le'))
  assert.deepEqual(csv.rows, [['项目', '备注'], ['一', 'a;b']])
  assert.equal(csv.truncated, false)
  const wide = await load('sample.csv', Array(101).fill('x').join(','))
  assert.equal(wide.rows[0].length, 100)
  assert.equal(wide.truncated, true)
  assert.equal(classifyDirectFile({ filename: 'Dockerfile' }), 'code')
  assert.equal(classifyDirectFile({ filename: 'README' }), 'text')
  assert.equal(classifyDirectFile({ filename: 'data.csv', mimeType: 'application/vnd.ms-excel' }), 'csv')
})

test('preview retains workbook coordinates and calculates cross-sheet expressions without rewriting text', async () => {
  const XLSX = await import('@e965/xlsx')
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([
    ['类别', '预算', '支出', '结余', '执行率', '状态'],
    ['餐饮', 200, '=SUMIF(明细!$A$2:$A$8,A2,明细!$B$2:$B$8)', '=B2-C2', '=IF(B2=0,0,C2/B2)', '=IF(C2<=B2,"正常","超支")'],
    [],
    ['合计', '=SUM(B2:B3)', '=COUNTIF(明细!A2:A8,"餐饮")'],
    ['整体执行率', '=E2'],
    ['Duration', '=B2'],
  ])
  sheet.D4 = { t: 'n', f: 'B2/2' }
  sheet.E4 = { t: 'n', f: 'B2/2', v: 90, z: '0.00' }
  sheet.F4 = { t: 's', v: '=B2', z: '@' }
  sheet['!merges'] = [XLSX.utils.decode_range('A3:B3')]
  sheet['!cols'] = [{ wpx: 145 }]
  XLSX.utils.book_append_sheet(book, sheet, '预算')
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['类别','金额'], ['餐饮', 30], ['交通', 20], ['餐饮', 50],
  ]), '明细')
  const bytes = XLSX.write(book, { type: 'array', bookType: 'xlsx' })
  const { sheets } = await parseXlsxPreview(bytes)
  assert.deepEqual(sheets[0].rows[1], ['餐饮', '200', '80', '120', '40.00%', '正常'])
  assert.deepEqual(sheets[0].rows[3], ['合计', '200', '2', '100', '90.00', '=B2'])
  assert.equal(sheets[0].rows[4][1], '40.00%')
  assert.equal(sheets[0].rows[5][1], '200')
  assert.equal(sheets[0].cells.C2.formula, sheet.C2.v)
  assert.equal(sheets[0].cells.C2.source, 'simulated')
  assert.equal(sheets[0].cells.D4.source, 'computed')
  assert.equal(sheets[0].cells.E4.source, 'cached')
  assert.equal(sheets[0].merges[0].e.c, 1)
  assert.ok(sheets[0].widths[0] > 120)
})

test('XLSX preview keeps author colors, emphasis and alignment on the correct worksheet', async () => {
  const XLSX = await import('@e965/xlsx')
  const book = XLSX.utils.book_new()
  for (const name of ['First', 'Second']) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Title', 'Price'], ['One', 42]]), name)
  }
  const zip = await JSZip.loadAsync(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  const styles = await zip.file('xl/styles.xml').async('string')
  zip.file('xl/styles.xml', styles
    .replace('<fonts count="1">', '<fonts count="2">')
    .replace('</fonts>', '<font><b/><i/><color rgb="FFFFD65C"/><sz val="18"/></font></fonts>')
    .replace('<fills count="2">', '<fills count="3">')
    .replace('</fills>', '<fill><patternFill patternType="solid"><fgColor rgb="FF183456"/></patternFill></fill></fills>')
    .replace('<cellXfs count="1">', '<cellXfs count="2">')
    .replace('</cellXfs>', '<xf numFmtId="0" fontId="1" fillId="2" borderId="0"><alignment horizontal="right"/></xf></cellXfs>'))
  const xml = await zip.file('xl/worksheets/sheet2.xml').async('string')
  zip.file('xl/worksheets/sheet2.xml', xml.replace('<c r="A1"', '<c s="1" r="A1"'))
  const { sheets } = await parseXlsxPreview(await zip.generateAsync({ type: 'uint8array' }))
  const title = sheets[1].cells.A1
  assert.equal(title.fill, '#183456')
  assert.equal(title.appearance.color, '#FFD65C')
  assert.equal(title.appearance.bold, true)
  assert.equal(title.appearance.italic, true)
  assert.equal(title.appearance.align, 'right')
  assert.equal(title.appearance.scale, 1.5)
  assert.equal(sheets[0].cells.A1?.appearance, undefined)
  assert.equal(sheets[1].cells.B2.number, 42)
  assert.equal(sheetLayout(sheets[1], 'fit', 466).plainTable, false)
})

test('a narrow sheet wraps units before shrinking short labels and keeps numeric data out of header styling', () => {
  const rows = [
    ['类别', '预算金额（元）', '实际支出（元）', '结余（元）', '预算执行率', '状态'],
    ['医疗健康', 300, 250, 50, '83.33%', '正常'],
  ]
  const layout = sheetLayout({ rows }, 'fit', 466)
  assert.equal(layout.plainTable, true)
  assert.ok(layout.fontSize >= 13)
  assert.ok(layout.x[6] + ROW_LABEL <= 466)
  assert.ok(layout.widths[4] >= 5 * layout.fontSize + 7)
  assert.ok(layout.heights[0] >= 2.5 * layout.fontSize)
  assert.ok(layout.heights[1] < 2.5 * layout.fontSize)
  const data = { rows: [['1', '2'], ['3', '4']], cells: { A1: { number: 1 } } }
  assert.equal(sheetLayout(data, 'fit', 466).plainTable, false)
})

test('partial sheets and unsupported formulas do not produce guessed totals', async () => {
  const XLSX = await import('@e965/xlsx')
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([['=SUM(B1:B2)', 2, '=UNKNOWN(B1)'], ['=A2', 3]])
  XLSX.utils.book_append_sheet(book, sheet, 'Data')
  const read = () => parseXlsxPreview(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  const complete = await read()
  assert.equal(complete.sheets[0].rows[0][0], '5')
  assert.equal(complete.sheets[0].cells.C1.source, 'unavailable')
  assert.equal(complete.sheets[0].cells.A2.source, 'unavailable')
  sheet['!ref'] = 'A1:CX2'
  sheet.CX2 = { t: 'n', v: 32 }
  const partial = await read()
  assert.equal(partial.truncated, true)
  assert.equal(partial.sheets[0].rows[0][0], '=SUM(B1:B2)')
})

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

test('explicit file types take precedence over text or conflicting MIME guesses', () => {
  assert.equal(classifyDirectFile({ filename: 'program.py', mimeType: 'text/markdown' }), 'code')
  assert.equal(classifyDirectFile({ filename: 'table.csv', mimeType: 'application/vnd.ms-excel' }), 'csv')
  assert.equal(classifyDirectFile({ filename: 'library.dll', mimeType: 'text/plain' }), 'unsupported')
  assert.equal(classifyDirectFile({ filename: 'readme', mimeType: 'text/markdown' }), 'markdown')
})

test('CSV preview handles BOM, quoted line breaks, semicolon exports and bounded rows', async () => {
  const read = text => loadDirectFilePreview({ file: { filename: 'table.csv' }, fetchImpl: async () => new Response(text) })
  const preview = await read('\uFEFFsep=;\r\nname;note\r\nA;"one; two\n""quoted"""')
  assert.deepEqual(preview.rows, [['name', 'note'], ['A', 'one; two\n"quoted"']])
  assert.equal(preview.truncated, false)
  assert.equal((await read('a,b\n'.repeat(2001))).truncated, true)
  assert.equal((await read('a,b\n'.repeat(2000))).truncated, false)
  assert.equal((await read('a,'.repeat(100) + 'b')).truncated, true)
})

test('hidden cells stay available to formulas, but visible rows keep the original addresses and selection values', async () => {
  const XLSX = await import('@e965/xlsx')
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
  const preview = await parseXlsxPreview(await zip.generateAsync({ type: 'uint8array' }))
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
  const XLSX = await import('@e965/xlsx')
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
  const { sheets: [result] } = await parseXlsxPreview(await zip.generateAsync({ type: 'uint8array' }))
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
  const XLSX = await import('@e965/xlsx')
  const book = XLSX.utils.book_new()
  for (let i = 0; i < 24; i++) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[i]]), 'Input' + i)
    XLSX.utils.book_set_sheet_visibility(book, i, 1)
  }
  const sheet = XLSX.utils.aoa_to_sheet([['Total', 0]])
  sheet.B1 = { t: 'n', f: 'Input2!A1+1' }
  XLSX.utils.book_append_sheet(book, sheet, 'Report')
  const result = await parseXlsxPreview(XLSX.write(book, { type: 'array', bookType: 'xlsx' }))
  assert.deepEqual(result.sheets.map(s => s.name), ['Report'])
  assert.equal(result.truncated, true)
  assert.equal(result.sheets[0].cells.B1.source, 'unavailable')
})

test('merge bounds extend past sparse data and edge borders do not alter a shared style', async () => {
  const XLSX = await import('@e965/xlsx')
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
  const { sheets: [result] } = await parseXlsxPreview(await zip.generateAsync({ type: 'uint8array' }))
  assert.equal(result.widths.length, 4)
  assert.equal(result.merges[0].e.c, 3)
  assert.equal(result.cells.A1.appearance.borders.borderBottom, '2px solid #083F80')
  assert.equal(result.cells.A1.appearance.align, 'center')
  assert.equal(result.cells.A3.appearance.borders, undefined)
})

test('explicit Office and plain-text extensions retained alongside strict binary classification', () => {
  for (const filename of ['a.docm', 'a.dotx', 'a.dotm']) assert.equal(classifyDirectFile({ filename, mimeType: 'text/plain' }), 'docx')
  for (const filename of ['a.ppsx', 'a.ppsm', 'a.potx']) assert.equal(classifyDirectFile({ filename, mimeType: 'text/plain' }), 'pptx')
  for (const filename of ['a.mdown', 'a.mkd']) assert.equal(classifyDirectFile({ filename }), 'markdown')
  assert.equal(classifyDirectFile({ filename: 'README' }), 'text')
  assert.equal(classifyDirectFile({ filename: 'program.exe', mimeType: 'text/html' }), 'unsupported')
})

test('workspace Office archives retain the package entry guard before parsing', async () => {
  const zip = new JSZip()
  for (let i = 0; i < 2001; i++) zip.file('entry-' + i, '')
  const bytes = await zip.generateAsync({ type: 'uint8array' })
  for (const filename of ['oversized.docx', 'oversized.xlsx']) {
    await assert.rejects(loadDirectFilePreview({ file: { filename, workspaceFile: true }, fetchImpl: async () => new Response(bytes) }), /Office package exceeds/)
  }
})

test('bounded preview bytes cancel overflow and aborted streams', async () => {
  let cancelled = false
  const oversized = new Response(new ReadableStream({ pull(c) { c.enqueue(Uint8Array.of(1, 2, 3)) }, cancel() { cancelled = true } }))
  const error = () => Object.assign(new Error('limit'), { code: 'PREVIEW_TOO_LARGE' })
  await assert.rejects(readPreviewBytes(oversized, 2, error), { code: 'PREVIEW_TOO_LARGE' })
  assert.equal(cancelled, true)
  assert.equal(oversized.body.locked, false)
  const ac = new AbortController()
  let abortCancelled = false
  const stalled = new Response(new ReadableStream({ cancel() { abortCancelled = true } }))
  const read = readPreviewBytes(stalled, 100, error, ac.signal)
  ac.abort()
  await assert.rejects(read, { name: 'AbortError' })
  assert.equal(abortCancelled, true)
  assert.equal(stalled.body.locked, false)
})

test('direct text preview rejects chunked content above the actual byte cap', async () => {
  let cancelled = false
  const bytes = new Uint8Array(1024 * 1024)
  const stream = new ReadableStream({ pull(c) { c.enqueue(bytes) }, cancel() { cancelled = true } })
  await assert.rejects(loadDirectFilePreview({ file: { filename: 'big.txt' }, fetchImpl: async () => new Response(stream) }), { code: 'PREVIEW_TOO_LARGE' })
  assert.equal(cancelled, true)
})
