import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSensitiveEnvKey, sanitizeChildEnv } from '../../server/utils/sensitiveEnv.js'
import { validTurnToolAllowlist } from '../../shared/turnToolAllowlist.js'
import { isExistingFileEditScope } from '../../shared/existingFileEditScope.js'
import {
  extractGugoTurnTelemetry,
  findTerminalEvent,
  parseJsonlEvents,
} from './benchmarkTelemetry.mjs'

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024
const PROCESS_WATCHDOG_GRACE_MS = 15_000
const MAX_CLI_DEADLINE_MS = 2_147_483_647 - PROCESS_WATCHDOG_GRACE_MS
const OUTSIDE_ATTEMPT_ENV_KEYS = new Set([
  'APP_DATA_DIR', 'APP_DB_PATH', 'ARTIFACT_DIR', 'APP_CONFIG_PATH', 'CREDENTIAL_KEY_PATH',
  'GUGO_HOME', 'GUGO_RUNTIME_CWD', 'GUGO_LOAD_DOTENV', 'WORKSPACE_ROOT', 'GUGO_CLI_WORKSPACE_ROOT',
  'GUGO_TURN_PERSISTENCE_MODULE', 'GUGO_TURN_PERSISTENCE_TRUST_ROOT', 'YMA_TEST_DEFAULT_OUTPUT_DIR',
  // Do not let an inherited Git hook redirect task tools into a different repository.
  'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE', 'GIT_NAMESPACE', 'GIT_PREFIX',
])

const LOCAL_VERIFIER_OS_KEYS = new Set(['COMSPEC', 'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR'])

export async function localVerifierEnvironment(dataDir) {
  // Host checks run a caller-supplied command, not the credential-bearing Gugo CLI.
  // Credential variable names are not predictable; pass only OS command lookup settings.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => (
    LOCAL_VERIFIER_OS_KEYS.has(process.platform === 'win32' ? key.toUpperCase() : key)
  )))
  const profile = await fs.mkdtemp(path.join(dataDir, 'verifier-profile-'))
  const home = path.join(profile, 'home'), temp = path.join(profile, 'tmp')
  await Promise.all([fs.mkdir(home), fs.mkdir(temp)])
  return sanitizeChildEnv({ HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: temp, TMP: temp, TMPDIR: temp }, { sourceEnv: inherited })
}

export function resolveRepoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
}

export function getGitHeadCommit(repoRoot = resolveRepoRoot()) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim() || null
  } catch {
    return null
  }
}

function benchmarkModelKeyNames(env, provider) {
  // Model credentials are for the trusted CLI, not an arbitrary tool child.
  // Restore only the legacy single endpoint and the provider(s) named for this run.
  const ids = provider ? [provider] : String(env.MODEL_PROVIDERS || '').split(',')
  const keys = new Set(provider ? [] : ['MODEL_API_KEY'])
  for (const id of ids.map(value => String(value).trim()).filter(Boolean)) {
    keys.add(`MODEL_PROVIDER_${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`)
  }
  return keys
}

function createBenchmarkChildEnv({ env, dataDir, workspace, provider, loopPolicy }) {
  const modelKeyNames = benchmarkModelKeyNames(env, provider)
  const sourceEnv = Object.create(null)
  const modelEnv = Object.create(null)
  let modelHome = ''
  for (const key of Object.keys(env)) {
    const upperKey = key.toUpperCase()
    const name = process.platform === 'win32' ? upperKey : key
    if (name === 'GUGO_HOME') modelHome = String(env[key] || '').trim()
    if (OUTSIDE_ATTEMPT_ENV_KEYS.has(upperKey) || (loopPolicy && upperKey === 'GUGO_LOOP_POLICY')) continue
    if (modelKeyNames.has(name)) modelEnv[name] = env[key]
    else if (!isSensitiveEnvKey(key)) sourceEnv[key] = env[key]
  }
  return {
    ...sanitizeChildEnv(modelEnv, { sourceEnv, allowExtraKeys: [...modelKeyNames] }),
    APP_DATA_DIR: dataDir,
    APP_DB_PATH: path.join(dataDir, 'app.db'),
    ARTIFACT_DIR: path.join(dataDir, 'artifacts'),
    GUGO_HOME: modelHome ? path.resolve(modelHome) : path.join(dataDir, 'model-home'),
    GUGO_LOAD_DOTENV: '0',
    WORKSPACE_ROOT: workspace,
    GUGO_CLI_WORKSPACE_ROOT: workspace,
    ...(loopPolicy ? { GUGO_LOOP_POLICY: loopPolicy } : {}),
  }
}

function captureOutput(stream) {
  const chunks = []
  let length = 0
  let truncated = false
  stream.on('data', (chunk) => {
    const remaining = MAX_CAPTURE_BYTES - length
    if (chunk.length > remaining) truncated = true
    if (remaining > 0) {
      const accepted = chunk.subarray(0, remaining)
      chunks.push(accepted)
      length += accepted.length
    }
  })
  return {
    get truncated() { return truncated },
    text: () => Buffer.concat(chunks, length).toString('utf8') + (truncated ? '\n[output truncated]' : ''),
  }
}

export function spawnCaptured(command, args, {
  cwd,
  env = process.env,
  timeoutMs = 10 * 60 * 1000,
  input = null,
  shell = false,
} = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell,
        windowsHide: true,
        stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
    } catch (failure) {
      // A non-directory path component can fail before spawn returns a child on POSIX.
      if (failure.code !== 'ENOTDIR' && failure.code !== 'ENOENT') throw failure
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false,
        error: failure.code, stdoutTruncated: false, stderrTruncated: false })
      return
    }
    const stdout = captureOutput(child.stdout)
    const stderr = captureOutput(child.stderr)
    let timedOut = false
    let error = null
    let finished = false
    const finish = (code, signal) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ code, signal, stdout: stdout.text(), stderr: stderr.text(), timedOut, error,
        stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated })
    }
    if (input !== null && child.stdin) {
      child.stdin.on('error', (failure) => { error ||= failure.code || 'stdin_error' })
      child.stdin.end(String(input))
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      // A child or grandchild may keep a pipe open after the timeout.
      child.stdout.destroy()
      child.stderr.destroy()
      child.stdin?.destroy()
      finish(null, null)
    }, timeoutMs)
    child.once('error', (failure) => {
      error ||= failure.code || 'spawn_error'
    })
    child.once('close', finish)
  })
}

/** The CLI deadline and the parent process watchdog are different outcomes. */
export function benchmarkDeadlineSource(execution, events) {
  if (execution.timedOut === true) return 'benchmark_watchdog'
  if (execution.code !== 124 || execution.stdoutTruncated || execution.eventsTruncated) return null
  const last = events.at(-1)
  return last?.type === 'cli.error' && last?.error?.code === 'CLI_RUN_TIMEOUT' ? 'gugo_cli_deadline' : null
}

function configuredBenchmarkDeadlines(timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_CLI_DEADLINE_MS) {
    throw Object.assign(new RangeError(`benchmark timeoutMs must be an integer from 1 to ${MAX_CLI_DEADLINE_MS} milliseconds`), {
      code: 'BENCHMARK_DEADLINE_INVALID',
    })
  }
  return { cliDeadlineMs: timeoutMs, processWatchdogMs: timeoutMs + PROCESS_WATCHDOG_GRACE_MS }
}

export async function runGugoHeadlessTask({
  prompt,
  workspace,
  dataDir = null,
  mode = 'bypass',
  provider = '',
  model = '',
  timeoutMs = 15 * 60 * 1000,
  loopPolicy = '',
  allowedTools,
  hostProjectTests,
  editExistingPaths,
  env = process.env,
  nodeExecutable = process.execPath,
  repoRoot = resolveRepoRoot(),
  executor = null,
} = {}) {
  const startedAt = Date.now()
  const configuredDeadlines = configuredBenchmarkDeadlines(timeoutMs)
  const hasToolAllowlist = allowedTools !== undefined
  if (hasToolAllowlist && (!validTurnToolAllowlist(allowedTools) || !allowedTools.length || allowedTools.includes(undefined))) {
    throw new TypeError('allowedTools must be a non-empty list of valid tool names')
  }
  if (hostProjectTests !== undefined && typeof hostProjectTests !== 'boolean') {
    throw new TypeError('hostProjectTests must be a boolean')
  }
  if (editExistingPaths !== undefined && !isExistingFileEditScope(allowedTools, editExistingPaths)) {
    throw new TypeError('editExistingPaths requires file inspection and edit_file only')
  }
  if (typeof executor === 'function') {
    return executor({ prompt, workspace, dataDir, mode, provider, model, timeoutMs, loopPolicy, env,
      ...(hasToolAllowlist ? { allowedTools } : {}), ...(hostProjectTests ? { hostProjectTests } : {}),
      ...(editExistingPaths === undefined ? {} : { editExistingPaths }) })
  }

  const allowlistArg = hasToolAllowlist ? `--allow-tools=${allowedTools.join(',')}` : null
  const cliPath = path.resolve(repoRoot, 'bin', 'yma-cli.js')
  const resolvedWorkspace = path.resolve(workspace)
  const ownedDataDir = !dataDir
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-bench-data-'))
  await fs.mkdir(resolvedDataDir, { recursive: true })

  // Keep runtime config discovery off the checkout; --cwd still selects task files and instructions.
  const cliArgs = [
    cliPath,
    '--runtime-dir', resolvedDataDir,
    'run',
    '--cwd', resolvedWorkspace,
    '--mode', mode,
    ...(provider ? ['--provider', provider] : []),
    ...(model ? ['--model', model] : []),
    ...(allowlistArg ? [allowlistArg] : []),
    ...(editExistingPaths === undefined ? [] : [`--edit-existing-paths=${editExistingPaths.join(',')}`]),
    ...(hostProjectTests ? ['--host-project-tests'] : []),
    '--timeout', String(configuredDeadlines.cliDeadlineMs),
    '--output', 'jsonl',
    '--',
    prompt,
  ]

  try {
    const childEnv = createBenchmarkChildEnv({ env, dataDir: resolvedDataDir, workspace: resolvedWorkspace, provider, loopPolicy })
    const execution = await spawnCaptured(nodeExecutable, cliArgs, {
      cwd: resolvedDataDir,
      env: childEnv,
      timeoutMs: configuredDeadlines.processWatchdogMs,
    })
    const durationMs = Date.now() - startedAt
    const { events, lineLimitReached } = parseJsonlEvents(execution.stdout)
    const eventsTruncated = execution.stdoutTruncated || lineLimitReached
    const terminal = eventsTruncated ? null : findTerminalEvent(events)
    const telemetry = extractGugoTurnTelemetry(events, {
      durationMs,
      exitCode: execution.code,
      timedOut: execution.timedOut,
      stdoutTruncated: eventsTruncated,
      terminal,
    })
    return {
      completedCleanly: execution.code === 0 && !execution.timedOut && !eventsTruncated && terminal?.type === 'turn.completed',
      durationMs,
      execution: { ...execution, eventsTruncated },
      events,
      terminal,
      telemetry: { ...telemetry, configuredDeadlines,
        deadlineSource: benchmarkDeadlineSource({ ...execution, eventsTruncated }, events) },
    }
  } finally {
    if (ownedDataDir) {
      await fs.rm(resolvedDataDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

export function parsePricingFlag(raw = '') {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return null
  const parts = trimmed.split(',').map((part) => Number(part.trim()))
  if (parts.length === 2 && parts.every(Number.isFinite)) {
    return { inputPerMillion: parts[0], outputPerMillion: parts[1] }
  }
  if (parts.length === 3 && parts.every(Number.isFinite)) {
    return { inputPerMillion: parts[0], cachedInputPerMillion: parts[1], outputPerMillion: parts[2] }
  }
  throw new Error('--pricing must be "inputPer1M,outputPer1M" or "inputPer1M,cachedInputPer1M,outputPer1M"')
}
