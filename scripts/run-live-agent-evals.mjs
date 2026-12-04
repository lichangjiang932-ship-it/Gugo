#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { aggregateLiveEval, liveEvalComparison, renderComparisonTable } from './liveEvalMetrics.mjs'

const MAX_TASKS = 100
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024
const MAX_WORKSPACE_ENTRIES = 100_000
const MODES = new Set(['normal', 'acceptEdits', 'plan', 'bypass'])
const VERIFIER_CATEGORIES = new Set(['behavior', 'doc_wording'])
const MAX_REPEAT = 5

function inputError(message) {
  return Object.assign(new Error(message), { code: 'LIVE_EVAL_INPUT_INVALID' })
}

const TERMINAL_TYPES = new Set([
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
  'turn.paused',
  'turn.blocked',
  'turn.interrupted',
])

function parseArgs(argv) {
  const result = {
    dataset: '',
    output: '',
    baseline: '',
    provider: '',
    model: '',
    keep: false,
    repeat: 1,
    allowFingerprintChange: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const value = String(argv[index])
    if (value === '--keep') { result.keep = true; continue }
    if (value === '--allow-fingerprint-change') { result.allowFingerprintChange = true; continue }
    if (!['--dataset', '--output', '--baseline', '--repeat', '--provider', '--model'].includes(value)) {
      throw inputError(`Unknown option: ${value}`)
    }
    const next = String(argv[++index] || '').trim()
    if (!next) throw inputError(`${value} requires a value`)
    if (value === '--repeat') {
      const parsed = Number(next)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_REPEAT) {
        throw inputError(`--repeat must be an integer between 1 and ${MAX_REPEAT}`)
      }
      result.repeat = parsed
      continue
    }
    result[value.slice(2)] = next
  }
  if (!result.dataset) throw inputError('--dataset is required')
  return result
}

function boundedText(value) {
  const text = String(value || '')
  return text.length <= MAX_CAPTURE_BYTES ? text : `${text.slice(0, MAX_CAPTURE_BYTES)}\n[output truncated]`
}

function normalizeVerifier(value, taskId, datasetDirectory) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw inputError(`${taskId}: every verifier must be an object`)
  }
  const scriptValue = typeof value.script === 'string' ? value.script.trim() : ''
  const script = scriptValue ? path.resolve(datasetDirectory, scriptValue) : ''
  const command = script ? process.execPath : String(value.command || '').trim()
  const declaredArgs = Array.isArray(value.args) ? value.args.map((item) => String(item)) : []
  const args = script ? [script, ...declaredArgs] : declaredArgs
  const cwd = typeof value.cwd === 'string' ? value.cwd.trim() : ''
  const normalizedCwd = cwd ? path.normalize(cwd) : ''
  const rawCategory = value.category === undefined ? 'behavior' : String(value.category || '').trim()
  if (!VERIFIER_CATEGORIES.has(rawCategory)) {
    throw inputError(`${taskId}: unsupported verifier category ${rawCategory || '<empty>'}`)
  }
  const escapesWorkspace = normalizedCwd === '..' || normalizedCwd.startsWith(`..${path.sep}`)
  if (!command || args.length > 128 || path.isAbsolute(cwd) || escapesWorkspace
    || (script && !isInside(datasetDirectory, script))) {
    throw inputError(`${taskId}: invalid verifier command, script, or cwd`)
  }
  return { command, args, cwd: normalizedCwd, category: rawCategory, ...(script ? { script } : {}) }
}

function normalizeTask(value, datasetDirectory) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw inputError('Every task must be an object')
  const id = String(value.id || '').trim()
  const prompt = String(value.prompt || '').trim()
  const source = path.resolve(datasetDirectory, String(value.workspace || '').trim())
  const mode = String(value.mode || 'bypass').trim()
  const timeoutMs = Number(value.timeoutMs || 20 * 60 * 1000)
  if (!/^[A-Za-z0-9._-]{1,100}$/u.test(id)) throw inputError(`Invalid task id: ${id || '<empty>'}`)
  if (!prompt || prompt.length > 200_000) throw inputError(`${id}: prompt is missing or too large`)
  if (!String(value.workspace || '').trim()) throw inputError(`${id}: workspace is required`)
  if (!MODES.has(mode)) throw inputError(`${id}: unsupported mode ${mode}`)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 6 * 60 * 60 * 1000) {
    throw inputError(`${id}: timeoutMs must be between 1000 and 21600000`)
  }
  const expectedTerminals = value.expectedTerminals === undefined
    ? null
    : Array.isArray(value.expectedTerminals)
      ? value.expectedTerminals.map((item) => String(item || '').trim()).filter(Boolean)
      : null
  if (value.expectedTerminals !== undefined) {
    if (!expectedTerminals?.length || expectedTerminals.some((item) => !TERMINAL_TYPES.has(item))) {
      throw inputError(`${id}: expectedTerminals must contain valid turn.* terminal types`)
    }
  }
  const setupScriptRaw = typeof value.setupScript === 'string' ? value.setupScript.trim() : ''
  const setupScript = setupScriptRaw ? path.resolve(datasetDirectory, setupScriptRaw) : ''
  if (setupScript && !isInside(datasetDirectory, setupScript)) {
    throw inputError(`${id}: setupScript must stay inside dataset directory`)
  }
  return {
    id, prompt, source, mode, timeoutMs,
    ...(setupScript ? { setupScript } : {}),
    ...(expectedTerminals ? { expectedTerminals } : {}),
    verifiers: (Array.isArray(value.verify) ? value.verify : [])
      .map((item) => normalizeVerifier(item, id, datasetDirectory)),
  }
}

export async function loadLiveEvalDataset(datasetPath) {
  const resolved = path.resolve(datasetPath)
  const parsed = JSON.parse(await fs.readFile(resolved, 'utf8'))
  const values = Array.isArray(parsed) ? parsed : parsed?.tasks
  if (!Array.isArray(values) || values.length === 0 || values.length > MAX_TASKS) {
    throw inputError(`Dataset must contain 1-${MAX_TASKS} tasks`)
  }
  const tasks = values.map((value) => normalizeTask(value, path.dirname(resolved)))
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length) throw inputError('Task ids must be unique')
  for (const task of tasks) {
    const stat = await fs.stat(task.source).catch(() => null)
    if (!stat?.isDirectory()) throw inputError(`${task.id}: workspace is not a directory`)
    if (task.setupScript) {
      const setupStat = await fs.lstat(task.setupScript).catch(() => null)
      if (!setupStat?.isFile() || setupStat.isSymbolicLink()) {
        throw inputError(`${task.id}: setupScript must be a regular non-symlink file`)
      }
    }
    for (const verifier of task.verifiers) {
      if (!verifier.script) continue
      const scriptStat = await fs.lstat(verifier.script).catch(() => null)
      if (!scriptStat?.isFile() || scriptStat.isSymbolicLink()) {
        throw inputError(`${task.id}: verifier script must be a regular non-symlink file`)
      }
    }
  }
  return { path: resolved, tasks }
}

function isInside(root, target) {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`)
    && relative !== '..' && !path.isAbsolute(relative))
}

async function assertWorkspaceCopySafe(root) {
  const pending = [root]
  let visited = 0
  while (pending.length) {
    const current = pending.pop()
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      visited += 1
      if (visited > MAX_WORKSPACE_ENTRIES) throw inputError('Workspace fixture is too large')
      const target = path.join(current, entry.name)
      if (entry.isSymbolicLink()) throw inputError(`Workspace fixture contains a symbolic link: ${target}`)
      if (entry.isDirectory()) pending.push(target)
    }
  }
}

function runProcess(command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const append = (current, chunk) => boundedText(current + String(chunk))
    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk) })
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk) })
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

function jsonlEvents(stdout) {
  const events = []
  for (const line of String(stdout || '').split(/\r?\n/u).slice(0, 100_000)) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      if (event && typeof event === 'object' && !Array.isArray(event)) events.push(event)
    } catch { /* diagnostics stay in the captured output */ }
  }
  return events
}

function terminalEvent(events) {
  let terminal = null
  for (const event of events) {
    if (/^turn\.(?:completed|failed|cancelled|paused|blocked|interrupted)$/u.test(String(event?.type || ''))) terminal = event
  }
  return terminal
}

function evaluationMetrics(events, terminal, verifications) {
  const started = events.find((event) => event?.type === 'turn.started')?.payload || {}
  const toolEvents = events.filter((event) => event?.type === 'tool.call')
  const toolCompletedEvents = events.filter((event) => event?.type === 'tool.completed')
  const toolFailures = toolCompletedEvents.filter((event) => event?.payload?.ok === false || Boolean(event?.payload?.failure)).length
  const wireEvents = events.filter((event) => event?.type === 'model.phase' && event?.payload?.phase === 'wire_prepared')
  const wirePrefixChanges = wireEvents.filter((event) => event?.payload?.wireDiagnostics?.prefixChanged === true).length
  const wireToolSchemaChanges = wireEvents.filter((event) => event?.payload?.wireDiagnostics?.toolsChanged === true).length
  const toolNames = [...new Set(toolEvents.map((event) => String(event?.payload?.name || '').trim()).filter(Boolean))].sort()
  const verifierFailed = verifications.some((verification) => verification.passed !== true)
  const usage = terminal?.payload?.turnModelUsage || terminal?.payload?.usage || null
  const promptTokens = Number.isFinite(Number(usage?.promptTokens)) ? Number(usage.promptTokens) : null
  const completionTokens = Number.isFinite(Number(usage?.completionTokens)) ? Number(usage.completionTokens) : null
  const cacheHitTokens = Number.isFinite(Number(usage?.cacheHitTokens)) ? Number(usage.cacheHitTokens) : null
  const cacheCreationTokens = Number.isFinite(Number(usage?.cacheCreationTokens)) ? Number(usage.cacheCreationTokens) : null
  const firstModelStart = events.find((event) => event?.type === 'model.phase' && event?.payload?.phase === 'started')
  const firstSignal = events.find((event) => (
    event?.type === 'assistant.delta'
    || event?.type === 'reasoning.delta'
    || event?.type === 'tool.call'
  ))
  const firstTokenMs = Number.isFinite(Number(firstModelStart?.createdAt)) && Number.isFinite(Number(firstSignal?.createdAt))
    ? Math.max(0, Number(firstSignal.createdAt) - Number(firstModelStart.createdAt))
    : null
  return {
    modelName: started.modelName || started.model || null,
    modelProviderId: started.modelProviderId || null,
    approvalMode: started.approvalMode || null,
    modelRequests: events.filter((event) => event?.type === 'model.phase' && event?.payload?.phase === 'completed').length,
    modelFailures: events.filter((event) => event?.type === 'model.phase' && event?.payload?.phase === 'failed').length,
    modelFailovers: events.filter((event) => event?.type === 'model.failover').length,
    toolCalls: toolEvents.length,
    toolFailures,
    toolNames,
    wirePrefixChanges,
    wireToolSchemaChanges,
    ...(promptTokens !== null ? { promptTokens } : {}),
    ...(completionTokens !== null ? { completionTokens } : {}),
    ...(cacheHitTokens !== null ? { cacheHitTokens } : {}),
    ...(cacheCreationTokens !== null ? { cacheCreationTokens } : {}),
    ...(firstTokenMs !== null ? { firstTokenMs } : {}),
    approvalRequests: events.filter((event) => event?.type === 'approval.required').length,
    turnAttempts: events.filter((event) => event?.type === 'turn.attempt').length,
    usage,
    falseCompletion: terminal?.type === 'turn.completed' && verifierFailed,
  }
}

/**
 * Fingerprint the dataset, every verifier and every fixture tree.
 *
 * A pass only means something if it was measured against the same task text,
 * the same verifier and the same starting workspace. Without this, an edited
 * verifier turns a regression into a green run.
 */
export async function datasetFingerprint(dataset) {
  const hash = createHash('sha256')
  const datasetDirectory = path.dirname(dataset.path)
  const scriptFiles = []
  hash.update(await fs.readFile(dataset.path))
  for (const task of dataset.tasks) {
    hash.update(`task:${task.id}:${task.mode}:${task.timeoutMs}\0`)
    if (task.setupScript) scriptFiles.push(task.setupScript)
    for (const verifier of task.verifiers) {
      if (verifier.category && verifier.category !== 'behavior') {
        hash.update(`category:${task.id}:${verifier.category}\0`)
      }
      if (verifier.script) {
        scriptFiles.push(verifier.script)
        continue
      }
      hash.update(`command:${task.id}:${verifier.command}:${verifier.args.join(' ')}\0`)
      // Verifiers are often declared as `node /path/to/verify.mjs`: hash the
      // referenced file too, or editing it would not change the fingerprint.
      for (const arg of verifier.args) {
        const candidate = path.resolve(arg)
        if (!isInside(datasetDirectory, candidate)) continue
        const stat = await fs.lstat(candidate).catch(() => null)
        if (stat?.isFile() && !stat.isSymbolicLink()) scriptFiles.push(candidate)
      }
    }
  }
  for (const file of [...new Set(scriptFiles)].sort()) {
    hash.update(`script:${file}\0`)
    hash.update(await fs.readFile(file))
  }
  const workspaceRoots = [...new Set(dataset.tasks.map((task) => task.source))].sort()
  for (const root of workspaceRoots) {
    await hashWorkspaceTree(root, hash)
  }
  return hash.digest('hex')
}

async function hashWorkspaceTree(root, hash) {
  const pending = [root]
  let visited = 0
  while (pending.length) {
    const current = pending.shift()
    const entries = (await fs.readdir(current, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      visited += 1
      if (visited > MAX_WORKSPACE_ENTRIES) throw inputError('Workspace fixture is too large to fingerprint')
      const target = path.join(current, entry.name)
      const relative = path.relative(root, target).split(path.sep).join('/')
      hash.update(`${relative}:${entry.isDirectory() ? 'd' : 'f'}\0`)
      if (entry.isDirectory()) pending.push(target)
      else if (entry.isFile()) hash.update(await fs.readFile(target))
    }
  }
}

/**
 * Compare a run against a previously recorded report.
 *
 * Fingerprint drift makes the comparison meaningless, so it is surfaced as
 * `not_comparable` unless the caller explicitly accepts the change. Regressions
 * and fixes are still listed for information, but the status is what gates the
 * verdict: a stale baseline cannot silently certify a regression as a pass.
 */
export function compareWithBaseline(current, baseline, { allowFingerprintChange = false } = {}) {
  const baselineFingerprint = String(baseline?.fingerprint || '')
  const fingerprintChanged = String(current?.fingerprint || '') !== baselineFingerprint
  const comparable = !fingerprintChanged || allowFingerprintChange === true
  const baselineById = new Map(
    (Array.isArray(baseline?.results) ? baseline.results : []).map((item) => [String(item?.id), item]),
  )
  const regressions = []
  const fixes = []
  for (const result of Array.isArray(current?.results) ? current.results : []) {
    const before = baselineById.get(String(result?.id))
    if (!before) continue
    if (before.passed === true && result.passed !== true) {
      regressions.push({ id: result.id, from: 'passed', to: 'failed', terminalType: result.terminalType || null })
    } else if (before.passed !== true && result.passed === true) {
      fixes.push({ id: result.id, from: 'failed', to: 'passed' })
    }
  }
  const metricDeltas = {}
  for (const key of Object.keys(current?.metrics || {})) {
    const before = Number(baseline?.metrics?.[key] ?? 0)
    const after = Number(current.metrics[key] ?? 0)
    if (before !== after) metricDeltas[key] = { before, after, delta: after - before }
  }
  const status = !comparable ? 'not_comparable' : regressions.length > 0 ? 'regressed' : 'ok'
  return {
    status,
    comparable,
    fingerprintChanged,
    baselineGeneratedAt: baseline?.generatedAt || null,
    baselinePassed: Number(baseline?.passed ?? 0),
    regressions,
    fixes,
    metricDeltas,
  }
}

function runMetrics(runs = []) {
  return {
    modelRequests: runs.reduce((sum, run) => sum + Number(run?.metrics?.modelRequests || 0), 0),
    toolCalls: runs.reduce((sum, run) => sum + Number(run?.metrics?.toolCalls || 0), 0),
    approvalRequests: runs.reduce((sum, run) => sum + Number(run?.metrics?.approvalRequests || 0), 0),
    falseCompletions: runs.filter((run) => run?.metrics?.falseCompletion === true).length,
  }
}

async function runTaskOnce(task, { runRoot, attempt, cli, processCommand, env, keep, provider = '', model = '' }) {
  const workspace = path.join(runRoot, task.id, `attempt-${attempt}`, 'workspace')
  const dataRoot = path.join(runRoot, task.id, `attempt-${attempt}`, 'data')
  await fs.mkdir(path.dirname(workspace), { recursive: true })
  await assertWorkspaceCopySafe(task.source)
  await fs.cp(task.source, workspace, { recursive: true, force: false, errorOnExist: true })
  await fs.mkdir(dataRoot, { recursive: true })
  if (task.setupScript) {
    const setupOutcome = await runProcess(processCommand, [task.setupScript], {
      cwd: workspace,
      env,
      timeoutMs: Math.min(task.timeoutMs, 60_000),
    })
    if (setupOutcome.code !== 0 || setupOutcome.timedOut) {
      throw new Error(`${task.id}: setupScript failed (code=${setupOutcome.code}): ${setupOutcome.stderr || setupOutcome.stdout}`)
    }
  }
  const startedAt = Date.now()
  const cliArgs = [
    cli, 'run', '--cwd', workspace, '--mode', task.mode,
    ...(provider ? ['--provider', provider] : []),
    ...(model ? ['--model', model] : []),
    '--timeout', String(task.timeoutMs), '--output', 'jsonl', '--', task.prompt,
  ]
  const execution = await runProcess(processCommand, cliArgs, {
    cwd: workspace,
    timeoutMs: task.timeoutMs + 10_000,
    env: { ...env, APP_DATA_DIR: dataRoot, GUGO_HOME: env.GUGO_HOME || dataRoot, GUGO_LOAD_DOTENV: '0' },
  })
  const events = jsonlEvents(execution.stdout)
  const terminal = terminalEvent(events)
  const verifications = []
  const allowedTerminals = Array.isArray(task.expectedTerminals) && task.expectedTerminals.length > 0
    ? task.expectedTerminals
    : null
  const completedCleanly = allowedTerminals
    ? (!execution.timedOut && allowedTerminals.includes(String(terminal?.type || '')))
    : (execution.code === 0 && terminal?.type === 'turn.completed')
  if (completedCleanly) {
    for (const verifier of task.verifiers) {
      const cwd = verifier.cwd ? path.resolve(workspace, verifier.cwd) : workspace
      if (!isInside(workspace, cwd)) throw inputError(`${task.id}: verifier cwd escapes the copied workspace`)
      const outcome = await runProcess(verifier.command, verifier.args, { cwd, env, timeoutMs: task.timeoutMs })
      verifications.push({ ...verifier, ...outcome, passed: outcome.code === 0 && !outcome.timedOut })
    }
  }
  const passed = completedCleanly
    && verifications.length === task.verifiers.length && verifications.every((item) => item.passed)
  const expectedBehaviorCount = task.verifiers.filter((item) => item.category !== 'doc_wording').length
  const expectedDocCount = task.verifiers.filter((item) => item.category === 'doc_wording').length
  const behaviorVerifications = verifications.filter((item) => item.category !== 'doc_wording')
  const docVerifications = verifications.filter((item) => item.category === 'doc_wording')
  const behaviorPassed = completedCleanly
    && behaviorVerifications.length === expectedBehaviorCount
    && behaviorVerifications.every((item) => item.passed)
  const docWordingPassed = expectedDocCount > 0
    ? (completedCleanly && docVerifications.length === expectedDocCount && docVerifications.every((item) => item.passed))
    : null
  return {
    id: task.id, passed, behaviorPassed, docWordingPassed, durationMs: Date.now() - startedAt,
    terminalType: terminal?.type || null,
    execution: { code: execution.code, signal: execution.signal, timedOut: execution.timedOut,
      stdout: execution.stdout, stderr: execution.stderr, error: execution.error },
    metrics: evaluationMetrics(events, terminal, verifications),
    verifications,
    ...(keep ? { workspace } : {}),
  }
}

async function runTaskRepeated(task, options) {
  const runs = []
  for (let attempt = 1; attempt <= options.repeat; attempt += 1) {
    runs.push(await runTaskOnce(task, { ...options, attempt }))
  }
  const passedRuns = runs.filter((run) => run.passed).length
  const behaviorPassedRuns = runs.filter((run) => run.behaviorPassed).length
  const hasDocVerifiers = runs.some((run) => run.docWordingPassed !== null)
  const docWordingPassed = hasDocVerifiers ? runs.every((run) => run.docWordingPassed === true) : null
  return {
    ...runs[0],
    runs,
    repeat: options.repeat,
    passedRuns,
    behaviorPassedRuns,
    passRate: passedRuns / options.repeat,
    behaviorPassRate: behaviorPassedRuns / options.repeat,
    // Strict: a task only counts as passing when every repetition passed, so a
    // flaky model cannot be certified by one lucky run.
    passed: passedRuns === options.repeat,
    behaviorPassed: behaviorPassedRuns === options.repeat,
    docWordingPassed,
  }
}

export async function runLiveEvaluation({
  datasetPath,
  outputPath = '',
  baselinePath = '',
  provider = '',
  model = '',
  repeat = 1,
  allowFingerprintChange = false,
  keep = false,
  env = process.env,
  cliPath = fileURLToPath(new URL('../bin/yma-cli.js', import.meta.url)),
  processCommand = process.execPath,
} = {}) {
  if (String(env.GUGO_LIVE_EVAL || '') !== '1') {
    throw Object.assign(new Error('Set GUGO_LIVE_EVAL=1 to authorize real model evaluation.'), { code: 'LIVE_EVAL_NOT_AUTHORIZED' })
  }
  const boundedRepeat = Math.min(Math.max(1, Number(repeat) || 1), MAX_REPEAT)
  const dataset = await loadLiveEvalDataset(datasetPath)
  const fingerprint = await datasetFingerprint(dataset)
  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-live-eval-'))
  const cli = path.resolve(cliPath)
  const results = []
  try {
    for (const task of dataset.tasks) {
      results.push(await runTaskRepeated(task, {
        runRoot, repeat: boundedRepeat, cli, processCommand, env, keep, provider, model,
      }))
    }
    const report = {
      version: 2,
      dataset: dataset.path,
      fingerprint,
      repeat: boundedRepeat,
      generatedAt: new Date().toISOString(),
      total: results.length,
      passed: results.filter((item) => item.passed).length,
      failed: results.filter((item) => !item.passed).length,
      // Aggregate over every repetition so a repeated run reports its real cost.
      metrics: runMetrics(results.flatMap((item) => item.runs)),
      results,
    }
    // Suite-level rates (success, pass@1, pass@k, false-completion) so a change
    // can be judged by one number instead of inferred from raw counts.
    report.summary = aggregateLiveEval(report)
    if (baselinePath) {
      const baseline = JSON.parse(await fs.readFile(path.resolve(baselinePath), 'utf8'))
      report.baseline = compareWithBaseline(report, baseline, { allowFingerprintChange })
      report.comparison = liveEvalComparison(report, baseline, report.baseline)
    }
    if (outputPath) await fs.writeFile(path.resolve(outputPath), `${JSON.stringify(report, null, 2)}\n`)
    return report
  } finally {
    if (!keep) await fs.rm(runRoot, { recursive: true, force: true })
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const report = await runLiveEvaluation({
    datasetPath: args.dataset,
    outputPath: args.output,
    baselinePath: args.baseline,
    provider: args.provider,
    model: args.model,
    repeat: args.repeat,
    allowFingerprintChange: args.allowFingerprintChange,
    keep: args.keep,
  })
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  // Human-readable rates go to stderr so stdout stays parseable JSON.
  if (report.comparison) {
    process.stderr.write(`\n${renderComparisonTable(report.comparison)}\n`)
  } else if (report.summary) {
    const { summary } = report
    process.stderr.write(`\n[live-eval] success ${summary.successRate}  behavior ${summary.behaviorSuccessRate}  `
      + `pass@1 ${summary.passAt1}  pass@k ${summary.passAtK}  false-completion ${summary.falseCompletionRate}  `
      + `(tasks ${summary.totalTasks}, strict ${summary.strictPassed}, behavior ${summary.behaviorStrictPassed}, `
      + `doc-only-fail ${summary.docWordingOnlyFailures})\n`)
  }
  if (report.failed > 0
    || report.baseline?.status === 'regressed'
    || report.baseline?.status === 'not_comparable') {
    process.exitCode = 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[live-eval] ${error.code || 'ERROR'}: ${error.message}\n`)
    process.exitCode = 1
  })
}
