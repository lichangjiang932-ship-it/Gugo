import fs from 'node:fs/promises'
import path from 'node:path'
import JSZip from 'jszip'
import * as XLSX from '@e965/xlsx'
import {
  extractOfficeBufferContent,
  extractPdfBufferContent,
} from '../../server/services/managedAttachmentContent.js'
import { validateGeneratedArtifactFile } from '../../server/services/generatedArtifactFormatValidation.js'

const OFFICE_EXTENSIONS = new Set(['.docx', '.pptx', '.xlsx'])

function safeWorkspacePath(workspace, relPath) {
  const raw = String(relPath || '').trim()
  if (!raw) throw new Error('Evaluation rule requires a non-empty file path')
  const resolvedRoot = path.resolve(workspace)
  const target = path.resolve(resolvedRoot, raw)
  const rel = path.relative(resolvedRoot, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Evaluation path escapes workspace: ${raw}`)
  }
  return target
}

async function fileExists(filePath) {
  try {
    const stat = await fs.stat(filePath)
    return stat.isFile()
  } catch {
    return false
  }
}

async function extractFileText(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  const buffer = await fs.readFile(filePath)
  if (OFFICE_EXTENSIONS.has(ext)) {
    const extracted = await extractOfficeBufferContent({ buffer, filename: path.basename(filePath) })
    return String(extracted?.text || '')
  }
  if (ext === '.pdf') {
    const extracted = extractPdfBufferContent(buffer)
    return String(extracted?.text || '')
  }
  return buffer.toString('utf8')
}

function readExcelCellValue(workbook, sheetName, cellRef) {
  const targetSheetName = sheetName
    ? workbook.SheetNames.find((name) => name.toLowerCase() === String(sheetName).toLowerCase()) || sheetName
    : workbook.SheetNames[0]
  const sheet = workbook.Sheets[targetSheetName]
  if (!sheet) {
    return { found: false, reason: `Sheet "${targetSheetName || '<default>'}" not found (available: ${workbook.SheetNames.join(', ')})` }
  }
  const ref = String(cellRef || '').trim().toUpperCase()
  const cell = sheet[ref]
  if (!cell) {
    return { found: false, reason: `Cell ${targetSheetName}!${ref} is empty` }
  }
  return { found: true, sheetName: targetSheetName, value: cell.v, formatted: cell.w ?? String(cell.v ?? ''), formula: cell.f || null }
}

function matchesExpectedValue(actual, expected, tolerance = 1e-3) {
  if (expected === null || expected === undefined) return actual === expected
  const actualNum = Number(actual)
  const expectedNum = Number(expected)
  if (typeof expected === 'number' || (String(expected).trim() !== '' && Number.isFinite(expectedNum) && Number.isFinite(actualNum))) {
    return Math.abs(actualNum - expectedNum) <= tolerance
  }
  return String(actual ?? '').trim().toLowerCase() === String(expected).trim().toLowerCase()
}

function compareNumbers(actual, operator, expected, tolerance = 1e-6) {
  const a = Number(actual)
  const b = Number(expected)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  switch (operator) {
    case '==':
    case '=':
      return Math.abs(a - b) <= tolerance
    case '!=':
      return Math.abs(a - b) > tolerance
    case '>':
      return a > b
    case '>=':
      return a >= b - tolerance
    case '<':
      return a < b
    case '<=':
      return a <= b + tolerance
    default:
      throw new Error(`Unsupported excel comparator: ${operator}`)
  }
}

function getJsonByPath(obj, dotPath) {
  let cursor = obj
  for (const segment of String(dotPath || '').split('.').filter(Boolean)) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined
    cursor = cursor[segment]
  }
  return cursor
}

export async function evaluateSingleRule(workspace, rule) {
  const fn = String(rule?.function || rule?.type || '').trim()
  const args = rule?.args && typeof rule.args === 'object' ? rule.args : rule || {}
  if (!fn) {
    return { function: 'unknown', passed: false, detail: 'Missing evaluation function name' }
  }

  try {
    if (fn === 'evaluate_file_exist') {
      const target = safeWorkspacePath(workspace, args.file)
      const exists = await fileExists(target)
      return { function: fn, file: args.file, passed: exists, detail: exists ? 'exists' : `missing: ${args.file}` }
    }

    if (fn === 'evaluate_file_not_exist') {
      const target = safeWorkspacePath(workspace, args.file)
      const exists = await fileExists(target)
      return { function: fn, file: args.file, passed: !exists, detail: !exists ? 'absent as expected' : `unexpectedly exists: ${args.file}` }
    }

    if (fn === 'evaluate_contain' || fn === 'evaluate_not_contain') {
      const target = safeWorkspacePath(workspace, args.file)
      if (!(await fileExists(target))) {
        return { function: fn, file: args.file, passed: false, detail: `file not found: ${args.file}` }
      }
      const text = await extractFileText(target)
      const keywords = Array.isArray(args.keywords)
        ? args.keywords
        : (args.keyword !== undefined ? [args.keyword] : [])
      const caseSensitive = args.case_sensitive === true
      const haystack = caseSensitive ? text : text.toLowerCase()
      const missing = []
      const present = []
      for (const kw of keywords) {
        const needle = caseSensitive ? String(kw) : String(kw).toLowerCase()
        if (haystack.includes(needle)) present.push(String(kw))
        else missing.push(String(kw))
      }
      if (fn === 'evaluate_contain') {
        const ok = keywords.length > 0 && missing.length === 0
        return { function: fn, file: args.file, passed: ok, detail: ok ? `matched ${present.length}/${keywords.length} keywords` : `missing keywords: ${missing.join(', ')}` }
      }
      const ok = present.length === 0
      return { function: fn, file: args.file, passed: ok, detail: ok ? 'no forbidden keywords found' : `unexpectedly contained: ${present.join(', ')}` }
    }

    if (fn === 'evaluate_excel_cell_value' || fn === 'evaluate_excel_cell_comparator') {
      const target = safeWorkspacePath(workspace, args.file)
      if (!(await fileExists(target))) {
        return { function: fn, file: args.file, passed: false, detail: `workbook not found: ${args.file}` }
      }
      const buffer = await fs.readFile(target)
      const workbook = XLSX.read(buffer, { type: 'buffer', cellFormula: true })
      const matches = Array.isArray(args.matches)
        ? args.matches
        : [{
            sheet: args.sheet,
            cell: args.cell,
            value: args.value,
            operator: args.operator || '==',
            tolerance: args.tolerance,
          }]

      const failures = []
      for (const spec of matches) {
        const sheetName = spec.sheet ?? args.sheet
        const cellRef = spec.cell ?? (spec.row && spec.col ? XLSX.utils.encode_cell({ r: Number(spec.row) - 1, c: Number(spec.col) - 1 }) : '')
        const read = readExcelCellValue(workbook, sheetName, cellRef)
        if (!read.found) {
          failures.push(read.reason)
          continue
        }
        const tol = Number.isFinite(Number(spec.tolerance)) ? Number(spec.tolerance) : 1e-2
        const ok = fn === 'evaluate_excel_cell_comparator'
          ? compareNumbers(read.value, spec.operator || args.operator || '==', spec.value, tol)
          : matchesExpectedValue(read.value, spec.value, tol)
        if (!ok) {
          failures.push(`${read.sheetName}!${cellRef}: expected ${spec.operator || '=='} ${spec.value}, got ${read.value}`)
        }
      }
      return {
        function: fn,
        file: args.file,
        passed: failures.length === 0,
        detail: failures.length === 0 ? `verified ${matches.length} cell assertion(s)` : failures.join('; '),
      }
    }

    if (fn === 'evaluate_pptx_slide_count') {
      const target = safeWorkspacePath(workspace, args.file)
      if (!(await fileExists(target))) {
        return { function: fn, file: args.file, passed: false, detail: `presentation not found: ${args.file}` }
      }
      const zip = await JSZip.loadAsync(await fs.readFile(target))
      const slideCount = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name)).length
      const minSlides = Number.isFinite(Number(args.min_slides)) ? Number(args.min_slides) : 1
      const maxSlides = Number.isFinite(Number(args.max_slides)) ? Number(args.max_slides) : Infinity
      const exactSlides = Number.isFinite(Number(args.exact_slides)) ? Number(args.exact_slides) : null
      const ok = exactSlides !== null
        ? slideCount === exactSlides
        : (slideCount >= minSlides && slideCount <= maxSlides)
      return {
        function: fn,
        file: args.file,
        passed: ok,
        detail: `slideCount=${slideCount}`,
      }
    }

    if (fn === 'evaluate_ooxml_integrity') {
      const target = safeWorkspacePath(workspace, args.file)
      if (!(await fileExists(target))) {
        return { function: fn, file: args.file, passed: false, detail: `artifact not found: ${args.file}` }
      }
      const ext = path.extname(target).toLowerCase().replace(/^\./, '')
      const kind = String(args.kind || ext).toLowerCase()
      const validation = await validateGeneratedArtifactFile({
        filePath: target,
        filename: path.basename(target),
        artifactType: kind,
      })
      return {
        function: fn,
        file: args.file,
        passed: validation?.ok === true,
        detail: `ooxml/format valid (${validation?.format || kind}, ${validation?.byteLength || 0} B)`,
      }
    }

    if (fn === 'evaluate_json_field') {
      const target = safeWorkspacePath(workspace, args.file)
      if (!(await fileExists(target))) {
        return { function: fn, file: args.file, passed: false, detail: `json file not found: ${args.file}` }
      }
      const data = JSON.parse(await fs.readFile(target, 'utf8'))
      const actual = getJsonByPath(data, args.path)
      const ok = Object.hasOwn(args, 'equals')
        ? JSON.stringify(actual) === JSON.stringify(args.equals)
        : actual !== undefined
      return {
        function: fn,
        file: args.file,
        passed: ok,
        detail: ok ? `${args.path} matched` : `${args.path} expected ${JSON.stringify(args.equals)}, got ${JSON.stringify(actual)}`,
      }
    }

    return { function: fn, passed: false, detail: `Unsupported OfficeBench evaluation function: ${fn}` }
  } catch (error) {
    return { function: fn, file: args.file || null, passed: false, detail: error?.message || String(error) }
  }
}

export async function evaluateOfficeBenchRules(workspace, rules = []) {
  const list = Array.isArray(rules) ? rules : []
  const checks = []
  for (const rule of list) {
    checks.push(await evaluateSingleRule(workspace, rule))
  }
  const passedChecks = checks.filter((item) => item.passed).length
  return {
    passed: checks.length > 0 && passedChecks === checks.length,
    totalChecks: checks.length,
    passedChecks,
    checks,
  }
}
