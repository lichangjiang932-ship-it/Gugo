import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')

export const AUDIT_EXCEPTIONS = Object.freeze({
  'https://github.com/advisories/GHSA-w3rx-r6r6-pgpr': {
    dependency: 'image-size',
    dependencyVersion: '1.2.1',
    parent: 'pptxgenjs',
    parentVersion: '4.0.1',
    expiresOn: '2026-11-06',
  },
  'https://github.com/advisories/GHSA-5p2g-fcmc-qvqq': {
    dependency: 'image-size',
    dependencyVersion: '1.2.1',
    parent: 'pptxgenjs',
    parentVersion: '4.0.1',
    expiresOn: '2026-11-06',
  },
})

function lockPackage(lock, name) {
  return lock?.packages?.[`node_modules/${name}`] || null
}

function exceptionProblem(advisory, exception, lock, now) {
  const dependency = lockPackage(lock, exception.dependency)
  const parent = lockPackage(lock, exception.parent)
  if (advisory.name !== exception.dependency) {
    return `advisory package changed from ${exception.dependency} to ${advisory.name}`
  }
  if (dependency?.version !== exception.dependencyVersion) {
    return `${exception.dependency} changed from ${exception.dependencyVersion} to ${dependency?.version || 'missing'}`
  }
  if (parent?.version !== exception.parentVersion) {
    return `${exception.parent} changed from ${exception.parentVersion} to ${parent?.version || 'missing'}`
  }
  if (!Object.hasOwn(parent?.dependencies || {}, exception.dependency)) {
    return `${exception.parent} no longer declares ${exception.dependency}`
  }
  const expiresAt = new Date(`${exception.expiresOn}T00:00:00.000Z`)
  if (!Number.isFinite(expiresAt.getTime()) || now >= expiresAt) {
    return `exception expired on ${exception.expiresOn}`
  }
  return ''
}

export function inspectProductionAudit(report, lock, now = new Date()) {
  const vulnerabilities = report?.vulnerabilities || {}
  const memo = new Map()
  const allowedAdvisories = new Set()

  function inspectPackage(name, stack = new Set()) {
    if (memo.has(name)) return memo.get(name)
    if (stack.has(name)) return [`${name}: cyclic vulnerability dependency`]
    const vulnerability = vulnerabilities[name]
    if (!vulnerability || !['high', 'critical'].includes(vulnerability.severity)) {
      memo.set(name, [])
      return []
    }

    const nextStack = new Set(stack).add(name)
    const problems = []
    for (const via of vulnerability.via || []) {
      if (typeof via === 'string') {
        if (!Object.hasOwn(vulnerabilities, via)) {
          problems.push(`${name}: missing vulnerability details for ${via}`)
          continue
        }
        problems.push(...inspectPackage(via, nextStack))
        continue
      }
      const exception = AUDIT_EXCEPTIONS[via?.url]
      if (!exception) {
        problems.push(`${name}: ${via?.url || via?.title || 'unidentified advisory'}`)
        continue
      }
      const problem = exceptionProblem(via, exception, lock, now)
      if (problem) problems.push(`${name}: ${via.url} (${problem})`)
      else allowedAdvisories.add(via.url)
    }
    if ((vulnerability.via || []).length === 0) {
      problems.push(`${name}: high-severity vulnerability has no advisory details`)
    }
    memo.set(name, problems)
    return problems
  }

  const problems = []
  for (const name of Object.keys(vulnerabilities)) {
    problems.push(...inspectPackage(name))
  }
  return {
    allowedAdvisories: [...allowedAdvisories].sort(),
    problems: [...new Set(problems)].sort(),
  }
}

function runAuditCommand() {
  const npmCli = process.env.npm_execpath
  const command = npmCli ? process.execPath : 'npm'
  const args = npmCli
    ? [npmCli, 'audit', '--omit=dev', '--audit-level=high', '--json']
    : ['audit', '--omit=dev', '--audit-level=high', '--json']
  return spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 600_000,
    shell: !npmCli && process.platform === 'win32',
  })
}

// npm may put the useful transport failure next to an empty error object.
// Extract only the status or cause, since the request can contain private URLs.
function registryFailure(report, stderr) {
  const status = Number(report.statusCode)
  if (Number.isInteger(status) && status >= 400 && status < 600) return 'registry HTTP ' + status
  const message = [report.code, report.message, report.error?.detail, stderr].join(' ')
  const code = message.match(/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPROTO|EACCES|EPERM|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b/)
  if (code) return 'registry request failed (' + code[0] + ')'
  if (/certificate|self.signed/i.test(message)) return 'registry certificate verification failed'
  if (/timed? ?out/i.test(message)) return 'registry request timed out'
  return 'registry audit endpoint returned an error'
}

function parseAuditResult(result) {
  const fail = detail => { throw new Error(`Production dependency audit could not run: ${detail}`) }
  if (result?.error) fail(result.error.code || result.error.message)
  if (result?.signal) fail(`terminated by ${result.signal}`)
  let report
  try {
    report = JSON.parse(result?.stdout || '')
  } catch {
    const detail = String(result?.stderr || result?.error?.message || result?.stdout || 'npm audit returned no JSON').trim()
    fail(detail)
  }
  if (report?.error || report?.statusCode >= 400) {
    const error = report.error
    fail(typeof error === 'string' ? error : error?.code || error?.summary || error?.message || registryFailure(report, result.stderr))
  }
  const entries = report?.vulnerabilities
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) fail('missing vulnerabilities object')
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 }
  for (const item of Object.values(entries)) {
    if (!Object.hasOwn(counts, item?.severity) || !Array.isArray(item.via)) fail('invalid vulnerability entry')
    counts[item.severity] += 1
  }
  for (const level of ['high', 'critical']) {
    const reported = report.metadata?.vulnerabilities?.[level]
    if (reported !== undefined && reported !== counts[level]) fail(`inconsistent ${level} vulnerability count`)
  }
  // npm audit exits 1 for actionable findings. The exception policy still inspects those.
  if (result.status !== undefined && result.status !== 0
    && !(result.status === 1 && counts.high + counts.critical > 0)) {
    fail(`unexpected exit status ${result.status}`)
  }
  return report
}

function blockingSleep(ms) {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function runProductionAudit({
  run = runAuditCommand,
  sleep = blockingSleep,
  delays = [0, 30_000, 60_000],
} = {}) {
  let lastError = null
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    if (attempt > 0) sleep(delays[attempt])
    try {
      return parseAuditResult(run())
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

function main() {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  const result = inspectProductionAudit(runProductionAudit(), lock)
  if (result.problems.length > 0) {
    console.error('Production dependency audit failed:')
    for (const problem of result.problems) console.error(`- ${problem}`)
    process.exitCode = 1
    return
  }
  if (result.allowedAdvisories.length > 0) {
    console.warn('Production dependency audit passed with temporary, version-locked exceptions:')
    for (const url of result.allowedAdvisories) {
      console.warn(`- ${url} (expires ${AUDIT_EXCEPTIONS[url].expiresOn})`)
    }
    return
  }
  console.log('Production dependency audit passed with no high or critical vulnerabilities.')
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entryPath === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
