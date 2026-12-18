import { taskVerificationScopes } from './loop/taskVerificationCheckScope.js'

export const SHELL_TOOL_NAMES = new Set(['bash_exec', 'run_command', 'docker_exec'])
const EVIDENCE_FAIL_RE = /(?:exit(?:Code)?["']?\s*[=:]\s*[1-9]\d*|\b(?:[1-9]\d*\s+failed|fail(?:ed)?\s*[:=]\s*[1-9]\d*|tests?\s+failed|build\s+failed|lint\s+failed|assertion(?:error)?\s+failed|status["']?\s*[:=]\s*["']?fail(?:ed)?)\b|测试失败|构建失败|检查失败|验证失败|未通过)/iu
const NON_VERDICT_CODE_RE = /(?:^|_)(?:denied|forbidden|timeout|timed_out|cancelled|aborted|not_configured|not_available|unavailable|invalid|skipped|unknown)(?:_|$)/iu

export function isFailingText(text) {
  return EVIDENCE_FAIL_RE.test(String(text).replace(/\b(?:0\s+failed|fail(?:ed)?\s*[:=]\s*0)\b/giu, ' '))
}

export function checkFamily(text) {
  if (/\b(?:tests?|pytest|vitest|jest|mocha|unittest)\b|测试/iu.test(text)) return 'test'
  if (/\b(?:lint|eslint|ruff|clippy|vet)\b/iu.test(text)) return 'lint'
  if (/\b(?:typecheck|tsc|mypy|pyright)\b|类型检查/iu.test(text)) return 'typecheck'
  if (/\bbuild\b|构建/iu.test(text)) return 'build'
  return 'check'
}

function parseObject(value) {
  if (typeof value === 'string') {
    if (!value.trimStart().startsWith('{')) return null
    try { value = JSON.parse(value) } catch { return null }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function receiptResult(entry) {
  const raw = parseObject(entry?.result)
  const preserved = parseObject(entry?.verificationResult)
  return preserved ? { ...raw, ...preserved } : raw
}

function receiptArgs(entry) {
  const parsed = parseObject(entry?.arguments)
  if (parsed) return parsed
  const text = typeof entry?.arguments === 'string' ? entry.arguments.trim() : ''
  if (!text || text.startsWith('{') || text.startsWith('[')) return {}
  return entry.tool === 'run_project_check' ? { check: text } : { command: text }
}

function dockerCheckScopes(args) {
  if (typeof args.container !== 'string' || !args.container.trim()) return []
  // Reconstruct only simple argv. Ambiguous literal shell metacharacters must
  // not be reinterpreted as syntax and granted a verification scope.
  const command = Array.isArray(args.command)
    ? args.command.every(value => typeof value === 'string' && /^[^\s"'&|;<>\x60$]+$/u.test(value))
      ? args.command.join(' ') : ''
    : args.command
  const workdir = String(args.workdir || '.').trim() || '.'
  const environment = 'docker:' + JSON.stringify([args.container.trim(), workdir])
  return taskVerificationScopes({ name: 'bash_exec', args: { command, cwd: workdir } })
    .map(scope => ({ ...scope, environment }))
}

export function checkEvidenceScopes(entry) {
  const name = entry?.tool
  if (!SHELL_TOOL_NAMES.has(name) && name !== 'run_project_check' && name !== 'run_test') return []
  const args = receiptArgs(entry)
  const result = receiptResult(entry)
  if (name === 'docker_exec') return dockerCheckScopes(args)
  const scopes = taskVerificationScopes({
    name,
    args: { ...args, command: args.command ?? args.cmd ?? result?.command },
  }, result)
  // run_project_check selects the manager from the package configuration.
  // Prefer its actual executed command, not the default npm descriptor.
  if (name === 'run_project_check' && scopes.length && typeof result?.command === 'string') {
    const [actual] = taskVerificationScopes({
      name: 'bash_exec',
      args: { command: result.command, cwd: scopes[0].cwd },
    }, result)
    if (actual?.commandScope === scopes[0].commandScope) return [actual]
  }
  return scopes
}

export function checkEvidenceScopeKey(scope) {
  return JSON.stringify([scope.environment || 'host', scope.scope, scope.verifierFamily])
}

export function checkEvidenceFamily(entry) {
  return checkEvidenceScopes(entry)[0]?.kind ?? null
}

function isIndeterminateResult(result) {
  return result?.verificationVerdict === 'indeterminate'
    || result?.failureKind === 'infrastructure'
    || result?.passed === null
    || result?.executed === false
    || result?.systemFailure === true
    || result?.timedOut === true
    || result?.cancelled === true
    || result?.aborted === true
    || result?.policyDenied === true
    || result?.requiresUserVerification === true
    || result?.retryable === true
    || Boolean(result?.signal)
    || NON_VERDICT_CODE_RE.test(String(result?.code || ''))
}

function hasFailedTests(result) {
  const failed = result?.summary?.failed ?? result?.failed
  return Number.isInteger(failed) && failed > 0
}

function noTestsExecuted(summary) {
  return summary?.total === 0
    || (summary?.skipped > 0 && summary?.passed === 0 && summary?.failed === 0)
}

export function checkEvidenceVerdict(entry) {
  const result = receiptResult(entry)
  if (isIndeterminateResult(result)) return 'indeterminate'
  const exitCode = result?.exitCode
  if (result?.verificationVerdict === 'failed' || result?.failureKind === 'project'
    || result?.passed === false || hasFailedTests(result)
    || (Number.isInteger(exitCode) && exitCode !== 0)) return 'failed'
  if (noTestsExecuted(result?.summary ?? result) || (result?.ok === false && exitCode === 0)) return 'indeterminate'
  if (result?.verificationVerdict === 'passed' || result?.passed === true || exitCode === 0) {
    return result?.ok === false || entry?.succeeded === false ? 'indeterminate' : 'passed'
  }
  if (result?.ok === false) return 'indeterminate'
  // Older persisted evidence may have only a tool success bit and log text.
  // Never allow log wording to overrule a structured execution verdict.
  const text = typeof entry?.result === 'string' ? entry.result : JSON.stringify(entry?.result ?? {})
  // Legacy checkpoints bounded the receipt before retaining its verdict.
  // An execution-success bit or an incomplete log cannot settle a check.
  if (text.endsWith('...[truncated]')) return 'indeterminate'
  if (isFailingText(text)) return 'failed'
  if (entry?.succeeded === false) return 'failed'
  return entry?.succeeded === true || result?.ok === true ? 'passed' : 'indeterminate'
}

export function latestCheckEvidenceByScope(entries) {
  const checks = new Map()
  for (const entry of entries) {
    const scopes = checkEvidenceScopes(entry)
    if (!scopes.length) continue
    const commandVerdict = checkEvidenceVerdict(entry)
    // An unsuccessful && sequence can stop at any check. Its combined exit
    // status cannot show which member failed or that a later member even ran.
    const verificationVerdict = scopes.length > 1 && commandVerdict !== 'passed'
      ? 'indeterminate' : commandVerdict
    for (const checkScope of scopes) {
      const key = checkEvidenceScopeKey(checkScope)
      checks.delete(key)
      checks.set(key, {
        ...entry,
        checkScope,
        verificationVerdict,
        succeeded: verificationVerdict === 'indeterminate' ? undefined : verificationVerdict === 'passed',
      })
    }
  }
  return checks
}

const VERDICT_PRIORITY = Object.freeze({ passed: 0, indeterminate: 1, failed: 2 })

export function latestCheckEvidence(entries) {
  const families = new Map()
  for (const entry of latestCheckEvidenceByScope(entries).values()) {
    const kind = entry.checkScope.kind
    const prior = families.get(kind)
    // An unresolved scope cannot be erased by a different suite.
    if (!prior || VERDICT_PRIORITY[entry.verificationVerdict] >= VERDICT_PRIORITY[prior.verificationVerdict]) {
      families.set(kind, entry)
    }
  }
  return families
}
