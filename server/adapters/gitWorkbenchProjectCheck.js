import fs from 'node:fs'
import path from 'node:path'

import { projectVerificationFields } from '../utils/processExecutionFailure.js'
import { bashExecTool, resolveForShellCwd } from './fsShellTools.js'
import { assertGitToolPermitted } from './gitWorkbenchPolicy.js'
import { projectCheckName } from '../../shared/projectCheckNames.js'

const CHECK_TIMEOUT = 5 * 60_000
const MAX_OUTPUT = 1024 * 1024

function badRequest(message) {
  const error = new Error(message)
  error.statusCode = 400
  return error
}

function clip(text, max = MAX_OUTPUT) {
  const value = String(text || '')
  return value.length > max ? `${value.slice(0, max)}\n...[truncated]` : value
}

function availablePackageChecks(root) {
  try {
    const filename = path.join(root, 'package.json')
    const stat = fs.lstatSync(filename)
    // An optional availability read must not follow a new symlink or load an
    // unbounded manifest. Inconclusive reads retain the normal executor path.
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return null
    const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'))
    const scripts = manifest?.scripts
    return Object.keys(scripts || {}).filter((name) => projectCheckName(name) && Object.hasOwn(scripts, name)
      && typeof scripts[name] === 'string' && scripts[name].trim())
  } catch (error) {
    return error?.code === 'ENOENT' ? [] : null
  }
}

function detectPackageManager(root) {
  let current = path.resolve(root)
  for (let hops = 0; hops < 6; hops += 1) {
    try {
      const pkgPath = path.join(current, 'package.json')
      if (fs.existsSync(pkgPath)) {
        const stat = fs.lstatSync(pkgPath)
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1024 * 1024) {
          const manifest = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
          const pmField = String(manifest?.packageManager || '').trim().toLowerCase()
          if (pmField.startsWith('pnpm@') || pmField === 'pnpm') return 'pnpm'
          if (pmField.startsWith('yarn@') || pmField === 'yarn') return 'yarn'
          if (pmField.startsWith('bun@') || pmField === 'bun') return 'bun'
          if (pmField.startsWith('npm@') || pmField === 'npm') return 'npm'
        }
      }
      if (fs.existsSync(path.join(current, 'pnpm-lock.yaml'))) return 'pnpm'
      if (fs.existsSync(path.join(current, 'yarn.lock'))) return 'yarn'
      if (fs.existsSync(path.join(current, 'bun.lockb')) || fs.existsSync(path.join(current, 'bun.lock'))) return 'bun'
      if (fs.existsSync(path.join(current, 'package-lock.json'))) return 'npm'
    } catch { /* fall through */ }
    if (fs.existsSync(path.join(current, '.git'))) break
    const parent = path.dirname(current)
    if (!parent || parent === current) break
    current = parent
  }
  return 'npm'
}

export async function runProjectCheckTool({
  check,
  cwd: rawCwd,
  userId = null,
  signal = null,
} = {}) {
  const name = String(check || '').trim()
  if (!projectCheckName(name)) {
    throw badRequest('run_project_check requires a test/lint/build/check/typecheck name, optionally namespaced')
  }
  assertGitToolPermitted(userId, 'run_project_check')
  const resolvedCwd = resolveForShellCwd(rawCwd, { userId })
  const root = resolvedCwd.fullPath
  if (!fs.statSync(root).isDirectory()) throw badRequest('cwd must be a directory')
  const availableChecks = availablePackageChecks(root)
  if (availableChecks && !availableChecks.includes(name)) {
    return { ok: false, code: 'PROJECT_CHECK_NOT_CONFIGURED', executed: false, check: name,
      cwd: resolvedCwd.displayPath, availableChecks, retryable: false,
      error: `The requested package check is not configured. Available checks: ${availableChecks.join(', ') || '(none)'}. Inspect the project configuration and select a provided check.` }
  }
  const packageManager = detectPackageManager(root)
  const command = `${packageManager} run ${name}`
  const result = await bashExecTool({
    command,
    cwd: root,
    timeout_ms: CHECK_TIMEOUT,
    expected_outputs: [],
    userId,
    signal,
  }, { permissionToolName: 'run_project_check' })
  return {
    ...result,
    ...projectVerificationFields(result),
    check: name,
    command,
    stdout: clip(result.stdout),
    stderr: clip(result.stderr),
  }
}
