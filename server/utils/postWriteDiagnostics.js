import path from 'node:path'
import * as acorn from 'acorn'
import yaml from 'js-yaml'

const MAX_DIAGNOSTIC_BYTES = 512 * 1024
const JS_EXTS = new Set(['.js', '.mjs', '.cjs'])
const YAML_EXTS = new Set(['.yaml', '.yml'])

function lineSnippet(text, lineNumber) {
  if (!Number.isInteger(lineNumber) || lineNumber < 1) return ''
  const lines = String(text || '').split(/\r?\n/u)
  const raw = lines[lineNumber - 1]
  if (typeof raw !== 'string') return ''
  return raw.length > 140 ? `${raw.slice(0, 140)}…` : raw
}

function lineColumnAtIndex(text, index) {
  let line = 1
  let col = 1
  const limit = Math.min(Math.max(0, Number(index) || 0), text.length)
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1
      col = 1
    } else {
      col += 1
    }
  }
  return { line, column: col }
}

function checkJavaScriptSyntax(ext, content) {
  const modes = ext === '.mjs'
    ? ['module']
    : ext === '.cjs'
      ? ['script']
      : ['module', 'script']
  let firstError = null
  for (const sourceType of modes) {
    try {
      acorn.parse(content, {
        ecmaVersion: 'latest',
        sourceType,
        allowHashBang: true,
        allowReturnOutsideFunction: sourceType === 'script',
      })
      return []
    } catch (error) {
      if (!firstError) firstError = error
    }
  }
  if (!firstError) return []
  const line = Number.isInteger(firstError.loc?.line) ? firstError.loc.line : null
  const column = Number.isInteger(firstError.loc?.column) ? firstError.loc.column + 1 : null
  const message = String(firstError.message || 'JavaScript syntax error').replace(/\s*\(\d+:\d+\)\s*$/u, '')
  return [{
    severity: 'error',
    source: 'acorn',
    ...(line !== null ? { line } : {}),
    ...(column !== null ? { column } : {}),
    message,
    ...(line !== null ? { snippet: lineSnippet(content, line) } : {}),
  }]
}

function checkJsonSyntax(content) {
  try {
    JSON.parse(content)
    return []
  } catch (error) {
    const rawMessage = String(error?.message || 'Invalid JSON')
    const lineColMatch = rawMessage.match(/line\s+(\d+)\s+column\s+(\d+)/iu)
    const posMatch = rawMessage.match(/position\s+(\d+)/iu)
    let line = null
    let column = null
    if (lineColMatch) {
      line = Number(lineColMatch[1])
      column = Number(lineColMatch[2])
    } else if (posMatch) {
      const loc = lineColumnAtIndex(content, Number(posMatch[1]))
      line = loc.line
      column = loc.column
    }
    return [{
      severity: 'error',
      source: 'json',
      ...(line !== null ? { line } : {}),
      ...(column !== null ? { column } : {}),
      message: rawMessage.slice(0, 240),
      ...(line !== null ? { snippet: lineSnippet(content, line) } : {}),
    }]
  }
}

function checkYamlSyntax(content) {
  try {
    yaml.loadAll(content)
    return []
  } catch (error) {
    const line = Number.isInteger(error?.mark?.line) ? error.mark.line + 1 : null
    const column = Number.isInteger(error?.mark?.column) ? error.mark.column + 1 : null
    const message = String(error?.reason || error?.message || 'Invalid YAML').slice(0, 240)
    return [{
      severity: 'error',
      source: 'yaml',
      ...(line !== null ? { line } : {}),
      ...(column !== null ? { column } : {}),
      message,
      ...(line !== null ? { snippet: lineSnippet(content, line) } : {}),
    }]
  }
}

/**
 * Fast (<5ms), zero-shell post-write syntax diagnostics for JS/MJS/CJS, JSON,
 * and YAML files. Returns an empty array when syntax is valid or the extension
 * is unsupported so clean writes carry zero extra token overhead.
 */
export function collectPostWriteDiagnostics(filePath, content) {
  if (typeof filePath !== 'string' || typeof content !== 'string') return []
  if (Buffer.byteLength(content, 'utf8') > MAX_DIAGNOSTIC_BYTES) return []
  const ext = path.extname(filePath).toLowerCase()
  if (JS_EXTS.has(ext)) return checkJavaScriptSyntax(ext, content)
  if (ext === '.json') return checkJsonSyntax(content)
  if (YAML_EXTS.has(ext)) return checkYamlSyntax(content)
  return []
}
