import { checkEvidenceVerdict, isFailingText, SHELL_TOOL_NAMES } from '../checkEvidence.js'

// The prompt has a small text cap; keep a typed verdict separately so a long
// stdout cannot erase a later passed:false, timeout, or exitCode field.
const BOOL_FIELDS = [
  'ok', 'passed', 'executed', 'systemFailure', 'timedOut', 'cancelled', 'aborted',
  'retryable', 'requiresUserVerification', 'policyDenied',
]
const STRING_FIELDS = ['verificationVerdict', 'failureKind', 'code', 'signal', 'session', 'check', 'cwd', 'command']
const SUMMARY_FIELDS = ['total', 'passed', 'failed', 'skipped']

function compactResult(source) {
  const result = {}
  for (const key of BOOL_FIELDS) {
    if (typeof source[key] === 'boolean' || (key === 'passed' && source[key] === null)) result[key] = source[key]
  }
  if (Number.isSafeInteger(source.exitCode)) result.exitCode = source.exitCode
  for (const key of STRING_FIELDS) {
    const value = source[key]
    if (typeof value === 'string' && value.length <= (key === 'command' || key === 'cwd' ? 800 : 80)) result[key] = value
  }
  const summary = {}
  for (const key of SUMMARY_FIELDS) {
    if (Number.isSafeInteger(source[key]) && source[key] >= 0) result[key] = source[key]
    if (Number.isSafeInteger(source.summary?.[key]) && source.summary[key] >= 0) summary[key] = source.summary[key]
  }
  if (Object.keys(summary).length) result.summary = summary
  return result
}

// This is deliberately NOT a general project/test verdict. A script may
// report its own assertion count, never a passing browser or project suite.
const SCRIPT = /^(node|python3?|py)(?:\.exe)?\s+(?:"[^"&|<>%$;\r\n]+\.(?:[cm]?js|py)"|[\p{L}\p{N}_./\\:-]+\.(?:[cm]?js|py))$/iu
const SKIP = /^(?:set\s+)?SKIP_RENDER=(?:true|1)$/iu
const SUMMARY = /(?:^|\s)passed\s*[:=]\s*(\d{1,6})\s*\/\s*(\d{1,6})(?=\s|$)/giu

export function scriptInvocation(entry) {
  if (!SHELL_TOOL_NAMES.has(entry.tool) || entry.tool === 'docker_exec') return null
  let args = entry.arguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return null }
  }
  const command = args?.command ?? args?.cmd
  if (typeof command !== 'string' || command.length > 800) return null
  const parts = command.trim().split(/\s*&&\s*/u)
  const program = SCRIPT.exec(parts.at(-1))
  if (!program || !parts.every(part => SKIP.test(part) || SCRIPT.test(part))) return null
  const runtime = /^node$/iu.test(program[1]) ? 'node' : 'python'
  const script = parts.at(-1).replace(/^\S+\s+/u, '').replace(/^"|"$/gu, '').replaceAll('\\', '/').replace(/^\.\//u, '')
  const scriptScope = JSON.stringify([entry.tool, runtime, args.cwd || '.', script])
  const renderSkipped = parts.some(part => SKIP.test(part))
  // Running the same script with rendering enabled is not a rerun of its
  // non-rendering checks. A failure can supersede only its own invocation.
  const scope = JSON.stringify([scriptScope, renderSkipped])
  return { runtime, scope, scriptScope, filename: script.split('/').at(-1), renderSkipped }
}

function readAssertionCount(output) {
  if (typeof output !== 'string' || output.length > 1_000_000 || isFailingText(output)) return 0
  const summaries = [...output.matchAll(SUMMARY)]
  if (summaries.length !== 1) return 0
  const [, passed, total] = summaries[0]
  const count = Number(passed)
  if (!count || count !== Number(total) || /^\s*(?:FAIL(?:ED)?|ERROR|SKIP(?:PED)?)\b/imu.test(output)) return 0
  // A mere echo of a success summary is insufficient, even at exit zero.
  const rows = output.match(/^[ \t]*PASS[ \t]+\S/gimu)
  return rows?.length === count ? count : 0
}

function hasShellChanges(result) {
  // Only the executor's changed-path list counts, not stdout, a requested
  // expected_outputs list, or an inferred path in model text.
  return Array.isArray(result?.changedPaths) && result.changedPaths.some(path => typeof path === 'string' && path.trim())
}

function receiptResult(entry) {
  if (entry?.result && typeof entry.result === 'object') return entry.result
  if (typeof entry?.result !== 'string') return null
  try { return JSON.parse(entry.result) } catch { return null }
}

export function invalidatesScriptReceipts(entry, mutationTools) {
  if (!entry) return false
  if (entry.succeeded === true && mutationTools.has(entry.tool)) return true
  return SHELL_TOOL_NAMES.has(entry.tool)
    && (entry.scriptMutationObserved === true || hasShellChanges(receiptResult(entry)))
}

export function boundedCheckFacts(entry, parsed, boundedResult) {
  if (!SHELL_TOOL_NAMES.has(entry.tool) && !['run_test', 'run_project_check'].includes(entry.tool)) return {}
  const truncated = typeof boundedResult === 'string' && boundedResult.endsWith('...[truncated]')
  const source = parsed || (truncated && entry.verificationResult)
  const facts = SHELL_TOOL_NAMES.has(entry.tool) && (parsed
    ? hasShellChanges(parsed) : truncated && entry.scriptMutationObserved === true)
    ? { scriptMutationObserved: true } : {}
  if (!source || typeof source !== 'object') return facts
  if (truncated) facts.verificationResult = compactResult(source)
  const invocation = scriptInvocation(entry)
  if (!invocation || !entry.succeeded || source.ok !== true || source.exitCode !== 0
    || checkEvidenceVerdict({ ...entry, result: source, verificationResult: undefined }) !== 'passed') return facts
  // A saved checkpoint may contain an already-bounded result and the host's
  // separate count. Never take the count from arbitrary fields in tool JSON.
  const count = parsed ? readAssertionCount(source.stdout) : entry.scriptAssertions?.count
  if (Number.isSafeInteger(count) && count > 0 && count <= 999999) {
    facts.scriptAssertions = { runtime: invocation.runtime, renderSkipped: invocation.renderSkipped, count }
  }
  return facts
}
