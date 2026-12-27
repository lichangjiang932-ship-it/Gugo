import assert from 'node:assert/strict'
import test from 'node:test'
import JSZip from 'jszip'
import { sheetLayout } from '../src/pages/ChatSplit/preview/worksheetLayout.js'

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
  assert.ok(layout.x[6] + 46 <= 466)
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
