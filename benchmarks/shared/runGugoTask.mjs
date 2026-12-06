import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  extractGugoTurnTelemetry,
  findTerminalEvent,
  parseJsonlEvents,
} from './benchmarkTelemetry.mjs'

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024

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

export function resolveDefaultGugoHome(env = process.env) {
  const configured = String(env.GUGO_HOME || '').trim()
  if (configured) return configured
  return path.join(os.homedir(), '.gugo')
}

function boundedAppend(current, chunk) {
  const next = current + String(chunk)
  if (next.length <= MAX_CAPTURE_BYTES) return next
  return `${next.slice(0, MAX_CAPTURE_BYTES)}\n[output truncated]`
}

export function spawnCaptured(command, args, {
  cwd,
  env = process.env,
  timeoutMs = 10 * 60 * 1000,
  input = null,
  shell = false,
} = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell,
      windowsHide: true,
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => { stdout = boundedAppend(stdout, chunk) })
    child.stderr.on('data', (chunk) => { stderr = boundedAppend(stderr, chunk) })
    if (input !== null && child.stdin) {
      child.stdin.write(String(input))
      child.stdin.end()
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      resolve({ code: null, signal: null, stdout, stderr, timedOut, error: error.message })
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr, timedOut, error: null })
    })
  })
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
  env = process.env,
  nodeExecutable = process.execPath,
  repoRoot = resolveRepoRoot(),
  executor = null,
} = {}) {
  const startedAt = Date.now()
  if (typeof executor === 'function') {
    return executor({ prompt, workspace, dataDir, mode, provider, model, timeoutMs, loopPolicy, env })
  }

  const cliPath = path.join(repoRoot, 'bin', 'yma-cli.js')
  const ownedDataDir = !dataDir
  const resolvedDataDir = dataDir || await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-bench-data-'))
  await fs.mkdir(resolvedDataDir, { recursive: true })

  const cliArgs = [
    cliPath,
    'run',
    '--cwd', workspace,
    '--mode', mode,
    ...(provider ? ['--provider', provider] : []),
    ...(model ? ['--model', model] : []),
    '--timeout', String(timeoutMs),
    '--output', 'jsonl',
    '--',
    prompt,
  ]

  const childEnv = {
    ...env,
    APP_DATA_DIR: resolvedDataDir,
    GUGO_HOME: resolveDefaultGugoHome(env),
    GUGO_LOAD_DOTENV: '0',
    ...(loopPolicy ? { GUGO_LOOP_POLICY: loopPolicy } : {}),
  }

  try {
    const execution = await spawnCaptured(nodeExecutable, cliArgs, {
      cwd: workspace,
      env: childEnv,
      timeoutMs: timeoutMs + 15_000,
    })
    const durationMs = Date.now() - startedAt
    const events = parseJsonlEvents(execution.stdout)
    const terminal = findTerminalEvent(events)
    const telemetry = extractGugoTurnTelemetry(events, {
      durationMs,
      exitCode: execution.code,
      timedOut: execution.timedOut,
      terminal,
    })
    return {
      completedCleanly: execution.code === 0 && !execution.timedOut && terminal?.type === 'turn.completed',
      durationMs,
      execution,
      events,
      terminal,
      telemetry,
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
