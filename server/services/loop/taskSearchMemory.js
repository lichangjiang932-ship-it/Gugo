import { createHash } from 'node:crypto'
import { redactSensitiveText } from '../../../shared/sensitiveText.js'

const HISTORY_LIMIT = 8

// Suggestions only. A search hit must never become an automatic read or
// supply an authority-bearing absolute target.
function hitWindows(items) {
  const windows = []
  for (const item of Array.isArray(items) ? items.slice(0, 40) : []) {
    const file = typeof item?.file === 'string' ? item.file.replaceAll('\\', '/') : ''
    if (!file || file.length > 300 || redactSensitiveText(file) !== file || /^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)|\p{Cc}/iu.test(file)) continue
    if (!Number.isSafeInteger(item.line) || item.line < 1 || item.line > 10_000_000) continue
    if (windows.some(other => other.file === file && Math.abs(other.line - item.line) < 12)) continue
    windows.push({ file, line: item.line })
    if (windows.length === 4) break
  }
  return windows
}
const STRATEGIES = new Set([
  'relax_filters_or_try_related_terms',
  'narrow_scope_or_use_specific_symbol',
  'inspect_matching_lines',
  'follow_imports_or_callers',
])

// A display label is redacted and truncated. Comparing it for equality used to
// turn distinct long paths and same-sized but different result sets into loops.
// Keep only bounded digests, never snippets or model-supplied guidance.
function fingerprint({ name, args = {} }, result) {
  const hash = createHash('sha256')
  const symbol = name === 'find_symbol'
  const limit = Math.min(Math.max(1, Number(args.max_results) || (symbol ? 20 : 50)), symbol ? 100 : 500)
  hash.update(JSON.stringify([
    name, args.name, args.pattern, args.path || '.', args.file, args.glob, args.file_type,
    args.kind || 'all', args.language, !!args.case_sensitive, !!args.word, !!args.include_references,
    limit, result.total, !!result.truncated, !!result.impact?.truncated,
  ]))
  const hits = result.matches || result.symbols || result.files || result.imports
  for (const group of [hits, result.impact?.callers, result.impact?.tests, result.impact?.dependentTests]) {
    hash.update('|')
    if (!Array.isArray(group)) continue
    for (const hit of group.slice(0, 500)) {
      hash.update(JSON.stringify(typeof hit === 'string' ? hit : [
        hit?.file, hit?.line, hit?.col, hit?.source, hit?.via, hit?.text, hit?.definition,
      ]))
    }
  }
  return hash.digest('hex')
}

function strategy(name, result) {
  if (result.truncated || result.impact?.truncated) return 'narrow_scope_or_use_specific_symbol'
  if (result.total === 0) return 'relax_filters_or_try_related_terms'
  if (name === 'list_imports' || name === 'find_symbol') return 'follow_imports_or_callers'
  return 'inspect_matching_lines'
}

export function restoreSearchMemory(raw) {
  const keys = Array.isArray(raw?.keys)
    ? raw.keys.slice(0, HISTORY_LIMIT).filter(key => typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key))
    : []
  return { keys, strategy: STRATEGIES.has(raw?.strategy) ? raw.strategy : null, hits: hitWindows(raw?.hits) }
}

export function rememberSearch(progress, call, result) {
  const key = fingerprint(call, result)
  const keys = progress.search.keys
  progress.repeated = keys.includes(key) ? Math.min(16, progress.repeated + 1) : 0
  progress.search = {
    keys: [key, ...keys.filter(item => item !== key)].slice(0, HISTORY_LIMIT),
    strategy: strategy(call.name, result),
    hits: /^[a-z]:|^[\\/]/iu.test(result.searched_path || '') ? [] : hitWindows(result.symbols || result.matches),
  }
}
