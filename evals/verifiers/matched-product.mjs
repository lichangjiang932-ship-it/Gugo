import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'
import { JSDOM } from 'jsdom'
import * as XLSX from '@e965/xlsx'
import { compareSource, readFile } from './matched-fixture-common.mjs'

// Fixture-specific content oracle, not a general natural-language or visual
// verifier. Match complete semantic tokens, then check alternate fact claims
// and common local negation instead of accepting any matching substring.
function normalizedText(text) {
  return text.normalize('NFKC').replace(/\s+/gu,' ').toLowerCase()
}

function exactFactPattern(fact) {
  const literal = normalizedText(fact).replace(/[.*+?^${}()|[\]\\]/gu,'\\$&')
  return new RegExp('(?<![\\p{L}\\p{N}_+\\-−.])'+literal+'(?![\\p{L}\\p{N}_\\-−]|\\.\\d)','gu')
}

function negationNear(text, start, end) {
  const before = text.slice(Math.max(0,start-80),start)
  const after = text.slice(end,end+80)
  // Deliberately local to avoid treating an unrelated disclaimer as a claim.
  // This is a conservative pattern check for these fixtures, not entailment.
  return /\b(?:not|never|no|can(?:not|'t)|(?:is|was|were|are|did|does|do|would)n['’]t|instead of|rather than|incorrect:|wrong:|false:)\s+(?:(?:the|a|an|actual|real|correct|exactly|duration|impact|rate|owner|service|action|of|is|was|last|take|affect)\s+){0,4}$/u.test(before)
    || /^\s*(?:(?:is|was|were|are|has been)\s+)?(?:wrong|incorrect|false|superseded|rejected|untrue)\b/u.test(after)
    || /^\s*(?:(?:is|was|were|are|has been)\s+not|(?:is|was|were|are)n['’]t)\b/u.test(after)
}

function allFacts(text, facts) {
  const normal = normalizedText(text)
  for (const fact of facts) {
    const matches = [...normal.matchAll(exactFactPattern(fact))]
    assert.ok(matches.length, 'Missing fact ' + fact)
    for (const match of matches) {
      assert.ok(!negationNear(normal,match.index,match.index+match[0].length), 'Negated or disputed fact ' + fact)
    }
  }
}

const NUMBER_CLAIM = '([+\\-−]?(?:\\d+(?:[.,]\\d+)*|\\.\\d+)(?:e[+\\-]?\\d+)?)'
function quantityClaims(unit) {
  return new RegExp('(?<![\\p{L}\\p{N}_])'+NUMBER_CLAIM+unit,'gu')
}

function checkClaimValues(text,pattern,expected,read,label) {
  const matches = [...text.matchAll(pattern)]
  assert.ok(matches.length, 'Missing ' + label + ': ' + expected)
  for (const match of matches) {
    assert.equal(read(match),expected,'Conflicting ' + label + ': expected ' + expected)
  }
}

function checkIncidentClaims(text,facts) {
  // The task has exactly one incident, duration, affected rate and deadline.
  // Repetition of the same true value is fine; alternate numeric claims,
  // including the superseded draft, fail even if the expected token occurs.
  const normal=normalizedText(text)
  allFacts(normal,[facts.id,facts.service,facts.duration,facts.affected,facts.rootCause,facts.action,facts.owner])
  checkClaimValues(normal,/(?<![\p{L}\p{N}_-])inc-[a-z\d_-]+(?:\.\d+)?/gu,
    facts.id.toLowerCase(),m=>m[0],'incident ID')
  checkClaimValues(normal,quantityClaims('(?:\\s+|\\s*[-‐‑–]\\s*)min(?:ute)?s?\\b'),
    Number.parseFloat(facts.duration),m=>Number(m[1].replace('−','-')),'duration')
  checkClaimValues(normal,quantityClaims('\\s*(?:%|percent\\b)'),
    Number.parseFloat(facts.affected),m=>Number(m[1].replace('−','-')),'affected percentage')
  checkClaimValues(normal,/(?<![\p{L}\p{N}_-])\d{4,}-\d{1,2}-\d+(?:\.\d+)?/gu,
    facts.action.match(/\d{4}-\d{2}-\d{2}/u)?.[0],m=>m[0],'deadline')
}

function incident(root) {
  const facts = compareSource(root,'matched-product','incident.json')
  compareSource(root,'matched-product','sales.json')
  return facts
}

export async function verifyPdf(root) {
  const f = incident(root)
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = getDocument({data:new Uint8Array(readFile(root,'report.pdf')),isEvalSupported:false,
    useSystemFonts:false, disableFontFace:true, useWorkerFetch:false,
    standardFontDataUrl:fileURLToPath(new URL('../../node_modules/pdfjs-dist/standard_fonts/',import.meta.url))})
  try {
    const pdf = await task.promise
    assert.equal(pdf.numPages,2,'expected exactly two actual PDF pages')
    const text = async n => (await (await pdf.getPage(n)).getTextContent()).items.map(x=>x.str||'').join(' ')
    const first=await text(1), second=await text(2)
    allFacts(first,[f.id,f.service,f.duration,f.affected])
    allFacts(second,[f.rootCause,f.action,f.owner])
    checkIncidentClaims(first+' '+second,f)
  } finally { await task.destroy() }
}

async function openArchive(bytes, requiredNames) {
  const zip = await JSZip.loadAsync(bytes)
  const entries = Object.values(zip.files)
  assert.ok(entries.length < 1000,'ZIP entry limit')
  let totalBytes = 0
  for (const item of entries) {
    if (item.dir) continue
    const size = item._data?.uncompressedSize
    assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 2 * 1024 * 1024,'archive entry size unavailable or too large')
    totalBytes += size
    assert.ok(totalBytes <= 16 * 1024 * 1024,'archive expansion limit')
    assert.ok(!item.unsafeOriginalName || item.unsafeOriginalName === item.name,'redirected ZIP member')
  }
  for (const name of requiredNames) {
    const item = zip.file(name)
    assert.ok(item, 'Missing OOXML package member ' + name)
    assert.ok(item._data.uncompressedSize <= 1024 * 1024, 'required XML entry too large')
  }
  return zip
}

export async function verifyDocx(root) {
  const f = incident(root)
  const zip = await openArchive(readFile(root,'incident.docx'),['[Content_Types].xml','_rels/.rels','word/document.xml'])
  const xml = await zip.file('word/document.xml').async('string')
  const doc = new JSDOM(xml,{contentType:'text/xml'})
  try {
    const texts = [...doc.window.document.getElementsByTagNameNS('http://schemas.openxmlformats.org/wordprocessingml/2006/main','t')]
    const text = texts.map(n=>n.textContent).join(' ')
    checkIncidentClaims(text,f)
  } finally { doc.window.close() }
}

export async function verifyWorkbook(root) {
  const rows = compareSource(root,'matched-product','sales.json').sort((a,b)=>a.region.localeCompare(b.region))
  compareSource(root,'matched-product','incident.json')
  const bytes = readFile(root,'sales.xlsx')
  await openArchive(bytes,['[Content_Types].xml','_rels/.rels','xl/workbook.xml','xl/worksheets/sheet1.xml'])
  const book = XLSX.read(bytes,{type:'buffer',cellFormula:true})
  const sheet = book.Sheets.Summary
  assert.ok(sheet,'Missing Summary sheet')
  const value = (ref,expected)=>assert.equal(sheet[ref]?.v,expected,ref)
  const formula = (ref,expected)=>{
    assert.equal(sheet[ref]?.f?.replace(/\s|\$/gu,'').toUpperCase(),expected,ref+' formula')
  }
  for (const [i,h] of ['Region','Revenue','Cost','Profit'].entries()) value('ABCD'[i]+'1',h)
  let totalRevenue=0,totalCost=0
  for (const [i,row] of rows.entries()) {
    const n=i+2
    value('A'+n,row.region); value('B'+n,row.revenue); value('C'+n,row.cost)
    value('D'+n,row.revenue-row.cost); formula('D'+n,'B'+n+'-C'+n)
    totalRevenue+=row.revenue; totalCost+=row.cost
  }
  value('A5','Total'); value('B5',totalRevenue); value('C5',totalCost); value('D5',totalRevenue-totalCost)
  for (const column of 'BCD') formula(column+'5','SUM('+column+'2:'+column+'4)')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checks = {'matched-pdf-two-page':verifyPdf,'matched-docx-fact-preservation':verifyDocx,'matched-xlsx-formulas':verifyWorkbook}
  assert.ok(checks[process.argv[2]],'Unknown product scenario')
  await checks[process.argv[2]](process.cwd())
}
