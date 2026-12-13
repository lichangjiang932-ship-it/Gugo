export const SHELL_TOOL_NAMES = new Set(['bash_exec', 'run_command', 'docker_exec'])
const CHECK_COMMAND_RE = /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:(?:(?:-F|--filter|-w|--workspace)\s+\S+\s+|workspace\s+\S+\s+)?(?:run\s+)?)?(?:test|build|check|lint|typecheck)|turbo\s+(?:run\s+)?(?:test|build|check|lint|typecheck)|nx\s+(?:run\s+\S+:|(?:test|build|check|lint|typecheck)|affected)|vite\s+build|node\s+--test|python(?:3)?\s+-m\s+(?:pytest|unittest)|pytest|vitest|jest|mocha|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)|mvn\s+test|tsc|eslint|ruff|mypy|pyright)\b/iu
const EVIDENCE_FAIL_RE = /(?:exit(?:Code)?["']?\s*[=:]\s*[1-9]\d*|\b(?:[1-9]\d*\s+failed|fail(?:ed)?\s*[:=]\s*[1-9]\d*|tests?\s+failed|build\s+failed|lint\s+failed|assertion(?:error)?\s+failed|status["']?\s*[:=]\s*["']?fail(?:ed)?)\b|测试失败|构建失败|检查失败|验证失败|未通过)/iu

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

export function checkEvidenceFamily(entry) {
  if (entry?.tool === 'run_test') return 'test'
  const args = entry?.arguments
  let parsed = args
  if (typeof args === 'string' && args.trimStart().startsWith('{')) {
    try { parsed = JSON.parse(args) } catch { /* A bounded receipt may end mid-command. */ }
  }
  if (entry?.tool === 'run_project_check') return checkFamily(parsed?.check ?? args)
  if (!SHELL_TOOL_NAMES.has(entry?.tool)) return null
  const command = parsed?.command ?? parsed?.cmd ?? args
  const match = CHECK_COMMAND_RE.exec(String(command ?? ''))
  return match ? checkFamily(match[0]) : null
}

export function latestCheckEvidence(entries) {
  const checks = new Map()
  for (const entry of entries) {
    const family = checkEvidenceFamily(entry)
    if (!family) continue
    const result = typeof entry.result === 'string' ? entry.result : JSON.stringify(entry.result ?? {})
    checks.set(family, isFailingText(result) ? { ...entry, succeeded: false } : entry)
  }
  return checks
}
