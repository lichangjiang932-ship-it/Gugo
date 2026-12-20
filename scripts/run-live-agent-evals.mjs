#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { workCyclePlanningSchema } from '../shared/turnEvents.js'
import { reportedModelName } from '../shared/reportedModel.js'
import { compareProbes, hasProbes, parseProbeResult, probeAdvice } from './behaviorProbes.mjs'
import { nextRepair } from './liveRepair.mjs'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validEditExistingPaths } from '../shared/existingFileEditScope.js'
import { normalizeOptionalUsageNumber } from '../shared/modelUsage.js'
import { aggregateLiveEval, liveEvalComparison, renderComparisonTable } from './liveEvalMetrics.mjs'
import {
  compareWithBaseline, isLiveEvalRepeat, isSha256, LIVE_EVAL_MAX_REPEAT as MAX_REPEAT,
  LIVE_EVAL_MAX_TASKS as MAX_TASKS, LIVE_EVAL_MODES as MODES, LIVE_EVAL_REPORT_VERSION,
  LIVE_EVAL_TASK_ID, summarizeLiveEvalCounts,
} from './liveEvalEvidence.mjs'

export { compareWithBaseline } from './liveEvalEvidence.mjs'

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024
const MAX_EVENT_LINES = 100_000
const MAX_WORKSPACE_ENTRIES = 100_000
const VERIFIER_CATEGORIES = new Set(['behavior', 'doc_wording'])
const WATCHDOG_GRACE_MS = 10_000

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
    'current-report': '',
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
    if (!['--dataset', '--output', '--baseline', '--current-report', '--repeat', '--provider', '--model'].includes(value)) {
      throw inputError(`Unknown option: ${value}`)
    }
    const next = String(argv[++index] || '').trim()
    if (!next || next.startsWith('--')) throw inputError(`${value} requires a value`)
    if (value === '--repeat') {
      const parsed = Number(next)
      if (!isLiveEvalRepeat(parsed)) {
        throw inputError(`--repeat must be an integer between 1 and ${MAX_REPEAT}`)
      }
      result.repeat = parsed
      continue
    }
    result[value.slice(2)] = next
  }
  if (result['current-report']) {
    if (!result.baseline || ['--dataset', '--provider', '--model', '--repeat', '--keep'].some((arg) => argv.includes(arg))) {
      throw inputError('--current-report requires --baseline and cannot be used with live run options')
    }
  } else if (!result.dataset) {
    throw inputError('--dataset is required for a live run; use --current-report with --baseline for an offline comparison')
  }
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
  if (!LIVE_EVAL_TASK_ID.test(id)) throw inputError(`Invalid task id: ${id || '<empty>'}`)
  if (!prompt || prompt.length > 200_000) throw inputError(`${id}: prompt is missing or too large`)
  if (!String(value.workspace || '').trim()) throw inputError(`${id}: workspace is required`)
  if (!MODES.has(mode)) throw inputError(`${id}: unsupported mode ${mode}`)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 6 * 60 * 60 * 1000) {
    throw inputError(`${id}: timeoutMs must be between 1000 and 21600000`)
  }
  if (value.editExistingPaths !== undefined && (mode !== 'acceptEdits' || !validEditExistingPaths(value.editExistingPaths)
    || !Array.isArray(value.verify) || !value.verify.length || value.verify.some(item => !item?.script))) {
    throw inputError(`${id}: scoped repair requires acceptEdits, existing source paths and independent script verification`)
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
    ...(value.editExistingPaths ? { editExistingPaths: value.editExistingPaths } : {}),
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
    for (const name of task.editExistingPaths || []) {
      const target = path.resolve(task.source, name)
      const info = await fs.lstat(target).catch(() => null)
      if (!info?.isFile() || !isInside(await fs.realpath(task.source), await fs.realpath(target))) {
        throw inputError(`${task.id}: missing or unsafe edit target`)
      }
    }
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
  const lines = String(stdout || '').trimEnd().split(/\r?\n/u)
  const captureComplete = lines.length <= MAX_EVENT_LINES && lines.at(-1) !== '[output truncated]'
  for (const line of lines.slice(0, MAX_EVENT_LINES)) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      if (event && typeof event === 'object' && !Array.isArray(event)) events.push(event)
    } catch { /* diagnostics stay in the captured output */ }
  }
  return { events, captureComplete }
}

function terminalEvent(events) {
  let terminal = null
  for (const event of events) {
    if (/^turn\.(?:completed|failed|cancelled|paused|blocked|interrupted)$/u.test(String(event?.type || ''))) terminal = event
  }
  return terminal
}

const MEASURED_USAGE_KEYS = ['promptTokens', 'completionTokens', 'cacheHitTokens', 'cacheCreationTokens']

function measuredModelUsage(completed, fullyObserved) {
  if (!fullyObserved || !completed.length) return null
  const usage = {}
  for (const key of MEASURED_USAGE_KEYS) {
    const samples = completed.map(({ payload }) => normalizeOptionalUsageNumber(payload?.usage?.[key]))
    if (samples.every((sample) => sample !== null)) usage[key] = samples.reduce((sum, sample) => sum + sample, 0)
  }
  return Object.keys(usage).length ? usage : null
}

function measuredWireChanges(wireEvents, key, fullyObserved) {
  if (!fullyObserved || !wireEvents.length) return {}
  // The first request has no preceding request in this attempt to compare.
  const observed = wireEvents.slice(1).map(({ payload }) => payload?.wireDiagnostics?.[key])
  if (!observed.every((value) => typeof value === 'boolean')) return {}
  return { [key === 'prefixChanged' ? 'wirePrefixChanges' : 'wireToolSchemaChanges']: observed.filter(Boolean).length }
}

// A cancelled generation may have no usage receipt. Keep the subtotal of
// distinct completed requests separate from a fully attributable run total.
export function reportedUsage(events) {
  const samples = new Map()
  for (const event of events) {
    if (event.type !== 'model.phase' || event.payload?.phase !== 'completed') continue
    const key = modelAttemptKey(event.payload)
    const { promptTokens, completionTokens } = event.payload.usage || {}
    if (!key || ![promptTokens, completionTokens].every(n => Number.isSafeInteger(n) && n >= 0)) continue
    const total = promptTokens + completionTokens
    samples.set(key, samples.has(key) && samples.get(key) !== total ? null : total)
  }
  const measured = [...samples.values()].filter(Number.isSafeInteger)
  return { requests: measured.length, tokens: measured.length ? measured.reduce((sum, n) => sum + n, 0) : null }
}

function evaluationMetrics(events, terminal, verifications, observedModelRoute) {
  const started = events.find((event) => event?.type === 'turn.started')?.payload || {}
  const toolEvents = events.filter((event) => event?.type === 'tool.call')
  const toolCompletedEvents = events.filter((event) => event?.type === 'tool.completed')
  const toolFailures = toolCompletedEvents.filter(({ payload }) => (
    Boolean(payload?.error || payload?.failure) || payload?.ok === false || payload?.result?.ok === false
  )).length
  const wireEvents = events.filter((event) => event?.type === 'model.phase' && event?.payload?.phase === 'wire_prepared')
  const completedRequests = events.filter((event) => event?.type === 'model.phase' && event?.payload?.phase === 'completed')
  const modelFailures = events.filter((event) => event?.type === 'model.phase' && event?.payload?.phase === 'failed').length
  const modelFailovers = events.filter((event) => event?.type === 'model.failover').length
  const fullyObserved = Boolean(observedModelRoute) && modelFailures === 0 && modelFailovers === 0
  const toolNames = [...new Set(toolEvents.map((event) => String(event?.payload?.name || '').trim()).filter(Boolean))].sort()
  const verifierFailed = verifications.some((verification) => verification.passed !== true)
  const usage = measuredModelUsage(completedRequests, fullyObserved)
  const firstModelStart = events.find((event) => event?.type === 'model.phase' && event?.payload?.phase === 'started')
  const firstSignal = events.find((event) => event?.type === 'assistant.delta'
    || event?.type === 'reasoning.delta' || event?.type === 'tool.call')
  const startMs = normalizeOptionalUsageNumber(firstModelStart?.createdAt)
  const signalMs = normalizeOptionalUsageNumber(firstSignal?.createdAt)
  const firstTokenMs = startMs !== null && signalMs !== null && signalMs >= startMs ? signalMs - startMs : null
  return {
    modelName: started.modelName || started.model || null,
    modelProviderId: started.modelProviderId || null,
    approvalMode: started.approvalMode || null,
    modelRequests: completedRequests.length,
    modelFailures,
    ...([terminal?.payload?.code, terminal?.payload?.error?.code, terminal?.payload?.incompleteReason,
      terminal?.payload?.error?.incompleteReason].some(value => String(value).toUpperCase() === 'REASONING_RUNAWAY')
      ? { reasoningStopped: true } : {}),
    modelFailovers,
    toolCalls: toolEvents.length,
    toolFailures,
    toolNames,
    ...measuredWireChanges(wireEvents, 'prefixChanged', fullyObserved),
    ...measuredWireChanges(wireEvents, 'toolsChanged', fullyObserved),
    ...usage,
    ...(firstTokenMs !== null ? { firstTokenMs } : {}),
    approvalRequests: events.filter((event) => event?.type === 'approval.required').length,
    turnAttempts: events.filter((event) => event?.type === 'turn.attempt').length,
    usage,
    falseCompletion: terminal?.type === 'turn.completed' && verifierFailed,
  }
}

function hashInputRecord(hash, kind, name, bytes = null) {
  // Length-frame arbitrary file bytes so they cannot masquerade as the next record.
  hash.update(`${JSON.stringify([kind, name, bytes?.length ?? 0])}\n`)
  if (bytes) hash.update(bytes)
}

/** Pin declared dataset bytes, in-dataset script entrypoints and fixture trees. */
export async function datasetFingerprint(dataset) {
  const hash = createHash('sha256')
  const datasetDirectory = path.dirname(dataset.path)
  hashInputRecord(hash, 'gugo-live-eval-inputs-v3', '', await fs.readFile(dataset.path))
  const scripts = new Set(dataset.tasks.flatMap((task) => [task.setupScript, ...task.verifiers.map((item) => item.script)]).filter(Boolean))
  const realDirectory = await fs.realpath(datasetDirectory)
  for (const file of [...scripts].sort()) {
    const realFile = await fs.realpath(file)
    if (!isInside(realDirectory, realFile)) throw inputError('A declared script resolves outside its dataset directory')
    hashInputRecord(hash, 'script', path.relative(datasetDirectory, file).split(path.sep).join('/'), await fs.readFile(realFile))
  }
  for (const root of [...new Set(dataset.tasks.map((task) => task.source))].sort()) {
    hashInputRecord(hash, 'workspace', path.relative(datasetDirectory, root).split(path.sep).join('/'))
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
      if (entry.isDirectory()) {
        hashInputRecord(hash, 'directory', relative)
        pending.push(target)
      } else if (entry.isFile()) {
        hashInputRecord(hash, 'file', relative, await fs.readFile(target))
      } else {
        throw inputError(`Workspace fixture contains a non-file entry: ${target}`)
      }
    }
  }
}

const modelAttemptKey = (payload) => typeof payload?.modelRequestId === 'string'
  && Number.isSafeInteger(payload.physicalAttempt) && payload.physicalAttempt > 0
  ? `${payload.modelRequestId}:${payload.physicalAttempt}` : null

function observedWireRoute(payload, prepared) {
  const wire = prepared.get(modelAttemptKey(payload))
  const providerId = payload.modelSource?.providerId
  if (typeof providerId !== 'string' || payload.modelSource.version !== 1 || wire?.identityComparable !== true
    || wire.available !== true || ![wire.endpointFingerprint, wire.modelFingerprint, wire.configFingerprint].every(isSha256)) return null
  return { providerId, endpointFingerprint: wire.endpointFingerprint, modelFingerprint: wire.modelFingerprint,
    configFingerprint: wire.configFingerprint }
}

function inspectObservedRoute(events, terminal, captureComplete) {
  // Bind completed requests to the sanitized wire identity. The physical-attempt
  // config hash includes auth material for private recovery and is not copied here.
  if (!terminal || !captureComplete) return null
  const prepared = new Map()
  let observed = null
  for (const { type, payload } of events) {
    if (type !== 'model.phase') continue
    if (payload?.phase === 'wire_prepared') {
      const key = modelAttemptKey(payload)
      if (key !== null) prepared.set(key, prepared.has(key) ? null : payload.wireDiagnostics)
    } else if (payload?.phase === 'completed') {
      const route = observedWireRoute(payload, prepared)
      if (!route || (observed && JSON.stringify(route) !== JSON.stringify(observed))) return null
      prepared.delete(modelAttemptKey(payload))
      observed = route
    }
  }
  return prepared.size === 0 ? observed : null
}

async function readReport(file) {
  const report = JSON.parse(await fs.readFile(path.resolve(file), 'utf8'))
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw inputError('Expected a live eval report object')
  return report
}

async function probeWorkspace(task, workspace, env, deadline) {
  const cwd = path.join(path.dirname(workspace), path.basename(workspace) + '-public-probes')
  await fs.cp(workspace, cwd, { recursive: true, errorOnExist: true, force: false })
  const timeoutMs = Math.min(5000, deadline - Date.now())
  if (timeoutMs <= 0) return null
  const script = fileURLToPath(new URL('./behaviorProbes.mjs', import.meta.url))
  const outcome = await runProcess(process.execPath, [script, task.id], { cwd, env, timeoutMs })
  return outcome.code === 0 && !outcome.timedOut ? parseProbeResult(task.id, outcome.stdout) : null
}

async function runTaskOnce(task, { runRoot, attempt, cli, processCommand, env, keep, repair, provider = '', model = '' }) {
  const workspace = path.join(runRoot, task.id, `attempt-${attempt}`, 'workspace')
  const dataRoot = path.join(runRoot, task.id, `attempt-${attempt}`, 'data')
  await fs.mkdir(path.dirname(workspace), { recursive: true })
  await assertWorkspaceCopySafe(task.source)
  await fs.cp(task.source, workspace, { recursive: true, force: false, errorOnExist: true })
  await fs.mkdir(dataRoot, { recursive: true })
  // Setup and independent verifiers do not need model credentials.
  const verifierEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^MODEL_/iu.test(key)))
  if (task.setupScript) {
    const setupOutcome = await runProcess(processCommand, [task.setupScript], {
      cwd: workspace,
      env: verifierEnv,
      timeoutMs: Math.min(task.timeoutMs, 60_000),
    })
    if (setupOutcome.code !== 0 || setupOutcome.timedOut) {
      throw new Error(`${task.id}: setupScript failed (code=${setupOutcome.code}): ${setupOutcome.stderr || setupOutcome.stdout}`)
    }
  }
  const startedAt = Date.now()
  const cliArgs = [
    cli, 'run', '--cwd', workspace, '--mode', task.mode,
    ...(task.editExistingPaths ? ['--host-project-tests', '--allow-tools=read_file,edit_file',
      '--edit-existing-paths=' + task.editExistingPaths.join(',')] : []),
    ...(provider ? ['--provider', provider] : []),
    ...(model ? ['--model', model] : []),
    '--timeout', String(task.timeoutMs), '--output', 'jsonl', '--', task.prompt,
  ]
  const execution = await runProcess(processCommand, cliArgs, {
    cwd: workspace,
    timeoutMs: task.timeoutMs + WATCHDOG_GRACE_MS,
    env: { ...env, APP_DATA_DIR: dataRoot, APP_DB_PATH: path.join(dataRoot, 'app.db'),
      APP_CONFIG_PATH: path.join(dataRoot, 'runtime.json'), ARTIFACT_DIR: path.join(dataRoot, 'artifacts'),
      WORKSPACE_ROOT: workspace, GUGO_HOME: env.GUGO_HOME || dataRoot, GUGO_LOAD_DOTENV: '0' },
  })
  const { events, captureComplete } = jsonlEvents(execution.stdout)
  const terminal = terminalEvent(events)
  const verifications = []
  const allowedTerminals = Array.isArray(task.expectedTerminals) && task.expectedTerminals.length > 0
    ? task.expectedTerminals
    : null
  const completedCleanly = allowedTerminals
    ? (!execution.timedOut && allowedTerminals.includes(String(terminal?.type || '')))
    : (execution.code === 0 && terminal?.type === 'turn.completed')
  if (completedCleanly) {
    // Verifiers run on a disposable copy when a follow-up is possible. They
    // cannot seed the next attempt with incidental files from the check.
    const checked = repair ? path.join(path.dirname(workspace), 'checked') : workspace
    if (repair) {
      await assertWorkspaceCopySafe(workspace)
      await fs.cp(workspace, checked, { recursive: true, errorOnExist: true, force: false })
    }
    for (const verifier of task.verifiers) {
      const cwd = verifier.cwd ? path.resolve(checked, verifier.cwd) : checked
      if (!isInside(checked, cwd)) throw inputError(`${task.id}: verifier cwd escapes the copied workspace`)
      const outcome = await runProcess(verifier.command, verifier.args, { cwd, env: verifierEnv, timeoutMs: task.timeoutMs })
      verifications.push({ ...verifier, ...outcome, passed: outcome.code === 0 && !outcome.timedOut })
    }
  }
  const useProbes = repair && hasProbes(task.id) && processCommand === process.execPath
    && task.verifiers.every(v => v.script && isInside(fileURLToPath(new URL('../evals/verifiers/', import.meta.url)), v.script))
  const probes = useProbes && completedCleanly
    ? await probeWorkspace(task, workspace, verifierEnv, startedAt + task.timeoutMs) : null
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
  const observedModelRoute = inspectObservedRoute(events, terminal, captureComplete)
  const planning = workCyclePlanningSchema.safeParse(terminal?.payload?.workCyclePlanning)
  return {
    id: task.id, attempt, passed, behaviorPassed, docWordingPassed, durationMs: Date.now() - startedAt,
    terminalType: terminal?.type || null,
    ...(planning.success && { workCyclePlanning: planning.data }),
    ...(useProbes ? { probes } : {}),
    reportedUsage: reportedUsage(events),
    reportedModels: [...new Set(events.flatMap(({ type, payload }) => {
      const name = type === 'model.phase' && payload?.phase === 'completed' && reportedModelName(payload.reportedModel)
      return name ? [name] : []
    }))].slice(0, 5),
    terminalCode: [terminal?.payload?.code, terminal?.payload?.error?.code]
      .find(value => typeof value === 'string' && /^[A-Z0-9_]{2,96}$/u.test(value)) ?? null,
    recoveryCount: events.filter(event => event.type === 'model.phase' && event.payload?.phase === 'retrying').length,
    observedModelRoute,
    execution: { code: execution.code, signal: execution.signal, timedOut: execution.timedOut,
      stdout: execution.stdout, stderr: execution.stderr, error: execution.error },
    metrics: evaluationMetrics(events, terminal, verifications, observedModelRoute),
    verifications,
    ...(keep ? { workspace } : {}),
  }
}

async function initialProbes(task, options, attempt) {
  const parent = path.join(options.runRoot, task.id, 'original-' + attempt)
  await assertWorkspaceCopySafe(task.source)
  await fs.mkdir(parent, {recursive:true})
  const source = path.join(parent,'original')
  await fs.cp(task.source,source,{recursive:true,force:false,errorOnExist:true})
  const env = Object.fromEntries(Object.entries(options.env).filter(([key]) => !/^MODEL_/iu.test(key)))
  const before = await probeWorkspace(task,source,env,Date.now()+5000)
  if (!before) throw inputError('Public counterexample preflight unavailable')
  return before
}

async function runTaskRepeated(task, options) {
  const runs = []
  for (let attempt = 1; attempt <= options.repeat; attempt += 1) {
    const before = options.diagnose ? await initialProbes(task, options, attempt) : null
    const advice = before ? probeAdvice(task.id, before) : ''
    const request = advice ? { ...task, prompt: task.prompt + '\nHost-generated public counterexamples on the ORIGINAL project. Address the contract generally; do not hard-code sample values.\n' + advice } : task
    const first = await runTaskOnce(request, { ...options, attempt })
    if (before) {
      first.initialProbes = before
      first.initialComparison = compareProbes(before,first.probes)
    }
    runs.push(first)
    const next = options.repair && nextRepair(task, first, options.env)
    if (next) {
      const source = path.join(options.runRoot, task.id, 'attempt-' + attempt, 'workspace')
      first.repair = await runTaskOnce({ ...task, source, timeoutMs: next.timeoutMs, prompt: next.prompt },
        { ...options, env: next.env, attempt: attempt + '-repair' })
      if (Object.hasOwn(first, 'probes')) {
        first.comparison = compareProbes(first.probes, first.repair.probes)
      }
    }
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
  keep = false,
  repair = false,
  diagnose = false,
  taskId = '',
  env = process.env,
  cliPath = fileURLToPath(new URL('../bin/yma-cli.js', import.meta.url)),
  processCommand = process.execPath,
} = {}) {
  if (String(env.GUGO_LIVE_EVAL || '') !== '1') {
    throw Object.assign(new Error('Set GUGO_LIVE_EVAL=1 to authorize real model evaluation.'), { code: 'LIVE_EVAL_NOT_AUTHORIZED' })
  }
  if (!isLiveEvalRepeat(repeat)) throw inputError(`repeat must be an integer between 1 and ${MAX_REPEAT}`)
  const baseline = baselinePath ? await readReport(baselinePath) : null
  const dataset = await loadLiveEvalDataset(datasetPath)
  if (taskId) dataset.tasks = dataset.tasks.filter(task => task.id === taskId)
  if (!dataset.tasks.length) throw inputError('Unknown task selection')
  if (diagnose && (!repair || !taskId || !hasProbes(taskId) || processCommand !== process.execPath
    || !['reliability-scoped','reliability-extended'].some(file =>
      dataset.path === fileURLToPath(new URL('../evals/' + file + '.json', import.meta.url))))) {
    throw inputError('Diagnosis requires --repair and a supported built-in task')
  }
  if (repair && (repeat !== 1 || baselinePath || dataset.tasks.some(task =>
    !task.editExistingPaths || task.setupScript || task.expectedTerminals
    || task.verifiers.some(v => !v.script || v.category !== 'behavior')))) {
    throw inputError('Repair requires a single scoped pass with independent behavioral checks')
  }
  const fingerprint = await datasetFingerprint(dataset)
  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-live-eval-'))
  const cli = path.resolve(cliPath)
  const results = []
  try {
    for (const task of dataset.tasks) {
      results.push(await runTaskRepeated(task, {
        runRoot, repeat, cli, processCommand, env, keep, provider, model, repair, diagnose,
      }))
    }
    const endFingerprint = await datasetFingerprint(dataset).catch(() => null)
    const report = {
      version: LIVE_EVAL_REPORT_VERSION,
      dataset: dataset.path,
      fingerprint,
      repeat,
      protocol: {
        platform: process.platform, arch: process.arch, nodeVersion: process.version,
        ...(repair ? { repair: 'single-scoped-assertion' } : {}),
        ...(diagnose ? { publicPreflight: true } : {}),
        watchdogGraceMs: WATCHDOG_GRACE_MS,
        inputsStable: endFingerprint === fingerprint,
        // Arbitrary argv or an alternate interpreter can consume files the dataset never declared.
        declaredInputsPinned: processCommand === process.execPath && dataset.tasks.every((task) => task.verifiers.every(
          (verifier) => verifier.script && verifier.args.slice(1).every((arg) => LIVE_EVAL_TASK_ID.test(arg) && arg !== '.' && arg !== '..'),
        )),
        tasks: dataset.tasks.map(({ id, mode, timeoutMs }) => ({ id, mode, timeoutMs })),
      },
      generatedAt: new Date().toISOString(),
      total: results.length,
      passed: results.filter((item) => item.passed).length,
      failed: results.filter((item) => !item.passed).length,
      // Aggregate over every repetition so a repeated run reports its real cost.
      metrics: summarizeLiveEvalCounts(results.flatMap((item) => item.runs)),
      results,
    }
    // Suite-level rates (success, pass@1, pass@k, false-completion) so a change
    // can be judged by one number instead of inferred from raw counts.
    report.summary = aggregateLiveEval(report)
    if (baseline) Object.assign(report, compareReports(report, baseline))
    if (outputPath) await fs.writeFile(path.resolve(outputPath), `${JSON.stringify(report, null, 2)}\n`)
    return report
  } finally {
    if (!keep) await fs.rm(runRoot, { recursive: true, force: true })
  }
}

function compareReports(current, baseline) {
  return { baseline: compareWithBaseline(current, baseline), comparison: liveEvalComparison(current, baseline) }
}

async function runFromArgs(args) {
  if (args['current-report']) {
    const [current, baseline] = await Promise.all([readReport(args['current-report']), readReport(args.baseline)])
    const report = compareReports(current, baseline)
    if (args.output) await fs.writeFile(path.resolve(args.output), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
    return report
  }
  return runLiveEvaluation({
    datasetPath: args.dataset, outputPath: args.output, baselinePath: args.baseline,
    provider: args.provider, model: args.model, repeat: args.repeat, keep: args.keep,
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.allowFingerprintChange) process.stderr.write('[live-eval] --allow-fingerprint-change is deprecated and does not override comparability.\n')
  const report = await runFromArgs(args)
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
