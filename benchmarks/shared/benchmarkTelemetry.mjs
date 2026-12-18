import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, readlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../../server/utils/toolSchemaMetadata.js'
import { isCommandExecutionTool } from '../../server/services/loop/heuristics/htmlArtifactInput.js'
import { officialEvidenceForInstances } from './officialEvidence.mjs'
import { extractFileExplorationTelemetry } from './fileExplorationTelemetry.mjs'
import {
  FINAL_ANSWER_CLAIM_REJECTED_PHASE,
  FINAL_ANSWER_EVIDENCE_CONTRADICTION,
  isFinalAnswerAuditCode,
} from '../../shared/finalAnswerAuditCodes.js'

export const BENCHMARK_SCHEMA_VERSION = 'gugo.public_benchmark_report.v2'

export const PROVENANCE_SCOPES = Object.freeze([
  'third_party_public',
  'third_party_pilot',
  'adapter_conformance_fixture',
])

const SCOPE_DISCLAIMER = Object.freeze({
  third_party_public: 'Public benchmark input. Adapter checks are not official evaluation or a leaderboard submission.',
  third_party_pilot: 'Selected pilot tasks. Even when evaluated by the upstream harness, this is not a full leaderboard score.',
  adapter_conformance_fixture: 'Executed on local protocol-conformance fixtures to verify adapter correctness; NOT an official public leaderboard score.',
})

const TERMINAL_EVENT_RE = /^turn\.(?:completed|failed|cancelled|paused|blocked|interrupted)$/u
const MAX_EVENT_LINES = 100_000

export function parseJsonlEvents(stdout) {
  const events = []
  const lines = String(stdout || '').split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop() // a trailing record delimiter is not another line
  for (const line of lines.slice(0, MAX_EVENT_LINES)) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) events.push(parsed)
    } catch {
      // Non-JSON diagnostic lines stay in captured stdout/stderr.
    }
  }
  return { events, lineLimitReached: lines.length > MAX_EVENT_LINES }
}

export function findTerminalEvent(events = []) {
  let terminal = null
  for (const event of Array.isArray(events) ? events : []) {
    if (TERMINAL_EVENT_RE.test(String(event?.type || ''))) terminal = event
  }
  return terminal
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function extractFinalAssistantText(events, terminal) {
  if (typeof terminal?.payload?.text === 'string' && terminal.payload.text.trim()) {
    return terminal.payload.text
  }
  const chunks = []
  for (const event of events) {
    if (event?.type === 'assistant.delta' && typeof event?.payload?.text === 'string') {
      chunks.push(event.payload.text)
    }
  }
  return chunks.join('')
}

const HEARTBEAT_PHASES = new Set(['waiting_first_token', 'streaming', 'idle', 'tool_arguments'])
const nonNegativeInt = value => Number.isSafeInteger(value) && value >= 0 ? value : null

function observeHeartbeat(windows, { phase, elapsedMs, idleMs }) {
  if (!HEARTBEAT_PHASES.has(phase) || nonNegativeInt(elapsedMs) === null) return
  // A tracked call can reset its heartbeat for a compatibility fallback. A
  // provider retry can also emit another wire preparation without this reset.
  if (phase === 'waiting_first_token' && elapsedMs === 0 && idleMs === 0) {
    windows.push({ lastObservedPhase: phase, lastObservedElapsedMs: 0,
      maxObservedInitialWaitMs: 0, firstObservedProgressMs: null, maxObservedIdleMs: null })
    return
  }
  const window = windows.at(-1)
  if (!window || elapsedMs < window.lastObservedElapsedMs) return
  if (phase === 'waiting_first_token') window.maxObservedInitialWaitMs = elapsedMs
  if (phase === 'streaming' || phase === 'tool_arguments') window.firstObservedProgressMs ??= elapsedMs
  if (phase === 'idle' && nonNegativeInt(idleMs) !== null && idleMs <= elapsedMs) {
    window.maxObservedIdleMs = Math.max(window.maxObservedIdleMs ?? 0, idleMs)
  }
  window.lastObservedPhase = phase
  window.lastObservedElapsedMs = elapsedMs
}

function physicalPreparationKey({ modelRequestId, physicalAttempt }) {
  return typeof modelRequestId === 'string' && /^[A-Za-z0-9._:-]{1,200}$/u.test(modelRequestId)
    && nonNegativeInt(physicalAttempt) > 0 ? `${physicalAttempt}:${modelRequestId}` : null
}

/**
 * Project ordered CLI phases only. Durations are Gugo-side observations, not
 * provider latency or TTFT. Heartbeat windows can include buffered reasoning
 * and cannot be attributed to individual physical attempts. Nothing from the
 * wire identity, diagnostics, output text, errors or tool arguments is exported.
 */
function extractModelRequestTimings(events) {
  const rows = []
  const wireOwners = new Map()
  let active = null
  for (const event of events) {
    if (active?.turnId && event?.turnId && active.turnId !== event.turnId) continue
    if (event?.type === 'turn.started' || event?.type === 'turn.attempt' || TERMINAL_EVENT_RE.test(event?.type || '')) {
      active = null
      continue
    }
    if (event?.type !== 'model.phase') continue
    const payload = event.payload || {}
    const { phase, iteration } = payload
    if (phase === 'started') {
      active = null
      if (nonNegativeInt(iteration) === null) continue
      const row = { requestOrdinal: rows.length + 1, iteration, outcome: 'unobserved', phaseDurationMs: null,
        wirePreparationsObserved: 0, heartbeatWindows: [] }
      rows.push(row)
      active = { row, turnId: event.turnId, startAt: nonNegativeInt(event.createdAt) }
      continue
    }
    if (!active || active.row.iteration !== iteration) continue
    const { row, startAt } = active
    if (phase === 'wire_prepared') {
      const key = physicalPreparationKey(payload)
      if (key && !wireOwners.has(key)) {
        wireOwners.set(key, row.requestOrdinal)
        row.wirePreparationsObserved += 1
      }
    } else if (phase === 'completed' || phase === 'failed') {
      const key = physicalPreparationKey(payload)
      const observedOwner = key ? wireOwners.get(key) : undefined
      if ((observedOwner !== undefined && observedOwner !== row.requestOrdinal)
        || (key && row.wirePreparationsObserved > 0 && observedOwner === undefined)) continue
      const endAt = nonNegativeInt(event.createdAt)
      row.outcome = phase
      if (startAt !== null && endAt !== null && endAt >= startAt) row.phaseDurationMs = endAt - startAt
      active = null
    } else observeHeartbeat(row.heartbeatWindows, payload)
  }
  return rows
}

function completedToolFailed(payload) {
  return Boolean(payload?.error || payload?.failure) || payload?.ok === false || payload?.result?.ok === false
}

const absoluteEvidencePath = value => typeof value === 'string' && !value.includes('\0') && isAbsolute(value)

function isFileMutationReceipt({ type, payload } = {}) {
  const result = payload?.result
  const name = payload?.name
  if (type !== 'tool.completed' || completedToolFailed(payload)
    || result?.ok !== true || result.executed === false || result.changed === false || result.dryRun || result.dry_run) return false
  if (isCommandExecutionTool(name)) {
    return Array.isArray(result.verifiedOutputs) && result.verifiedOutputs.some(output => output?.type === 'file'
      && (output.contentChanged === true || output.status === 'created') && absoluteEvidencePath(output.absolutePath))
  }
  if (!BUILTIN_FILE_EDIT_TOOL_NAMES.includes(name)) return false
  // Unified patches include deletions in the touched paths, so only the
  // executor's surviving writes can contribute to this timing signal.
  const unified = name === 'apply_patch' || (name === 'patch_file' && (
    Array.isArray(result.writtenAbsolutePaths) || Boolean(typeof payload.args?.patch === 'string' && payload.args.patch.trim())
  ))
  if (!unified && (typeof result.sha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(result.sha256))) return false
  const paths = unified ? result.writtenAbsolutePaths : result.changedAbsolutePaths
  return Array.isArray(paths) && paths.some(absoluteEvidencePath)
}

/** Receipt timing is not test evidence and never changes the turn outcome. */
function extractFileMutationTiming(events, started, terminal) {
  const baseTime = nonNegativeInt(started?.createdAt)
  const turnId = started?.turnId
  if (baseTime === null || typeof turnId !== 'string' || !turnId) return null
  let first = null, last = null, modelStartsAfterLastReceipt = 0
  const seen = new Set()
  let receiptsObserved = 0
  let inTurn = false
  for (const event of events) {
    if (event === started) inTurn = true
    if (!inTurn || event?.turnId !== turnId) continue
    if (event === terminal) break
    if (event.type === 'model.phase' && event.payload?.phase === 'started' && last !== null) modelStartsAfterLastReceipt += 1
    if (!isFileMutationReceipt(event)) continue
    const observed = nonNegativeInt(event.createdAt)
    const sequence = nonNegativeInt(event.sequence)
    if (observed === null || observed < (last ?? baseTime) || (sequence !== null && seen.has(sequence))) continue
    if (sequence !== null) seen.add(sequence)
    receiptsObserved += 1
    first ??= observed
    last = observed
    modelStartsAfterLastReceipt = 0
  }
  const end = terminal?.turnId === turnId ? nonNegativeInt(terminal.createdAt) : null
  return { receiptsObserved, firstReceiptSinceTurnStartMs: first === null ? null : first - baseTime,
    lastReceiptSinceTurnStartMs: last === null ? null : last - baseTime, modelStartsAfterLastReceipt,
    terminalAfterLastReceiptMs: last !== null && end !== null && end >= last ? end - last : null }
}

function extractFinalAnswerAuditCodes(events, terminal, stdoutTruncated) {
  const terminalCode = terminal?.payload?.error?.code ?? terminal?.payload?.code
  if (stdoutTruncated || terminal?.type !== 'turn.failed' || !terminal.turnId
    || terminalCode !== FINAL_ANSWER_EVIDENCE_CONTRADICTION) return null
  const codes = new Set()
  for (let index = events.lastIndexOf(terminal) - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.turnId !== terminal.turnId) continue
    if (event.type === 'turn.started' || event.type === 'turn.attempt' || TERMINAL_EVENT_RE.test(event.type || '')
      || (event.type === 'model.phase' && event.payload?.phase === 'started')) break
    if (event.type === 'model.phase' && event.payload?.phase === FINAL_ANSWER_CLAIM_REJECTED_PHASE
      && isFinalAnswerAuditCode(event.payload.error)) codes.add(event.payload.error)
  }
  return codes.size ? [...codes].sort() : null
}

export function extractGugoTurnTelemetry(events = [], {
  durationMs = 0,
  exitCode = null,
  timedOut = false,
  stdoutTruncated = false,
  terminal = null,
  verifierPassed = null,
} = {}) {
  const list = Array.isArray(events) ? events : []
  const resolvedTerminal = stdoutTruncated ? null : terminal || findTerminalEvent(list)
  const startEvent = list.find((event) => event?.type === 'turn.started')
  const started = startEvent?.payload || {}
  const toolCalls = list.filter((event) => event?.type === 'tool.call')
  const toolFailures = list.filter((event) => event?.type === 'tool.completed' && completedToolFailed(event.payload)).length
  const wireEvents = list.filter((event) => (
    event?.type === 'model.phase' && event?.payload?.phase === 'wire_prepared'
  ))
  const wirePrefixChanges = wireEvents.filter((event) => event?.payload?.wireDiagnostics?.prefixChanged === true).length
  const wireToolSchemaChanges = wireEvents.filter((event) => event?.payload?.wireDiagnostics?.toolsChanged === true).length
  const toolNames = [...new Set(
    toolCalls.map((event) => String(event?.payload?.name || '').trim()).filter(Boolean),
  )].sort()

  const usage = resolvedTerminal?.payload?.turnModelUsage || resolvedTerminal?.payload?.usage || null
  const promptTokens = finiteOrNull(usage?.promptTokens)
  const completionTokens = finiteOrNull(usage?.completionTokens)
  const cacheHitTokens = finiteOrNull(usage?.cacheHitTokens)
  const cacheCreationTokens = finiteOrNull(usage?.cacheCreationTokens)

  const firstModelStart = list.find((event) => (
    event?.type === 'model.phase' && event?.payload?.phase === 'started'
  ))
  const firstSignal = list.find((event) => (
    event?.type === 'assistant.delta'
    || event?.type === 'reasoning.delta'
    || event?.type === 'tool.call'
  ))
  const firstTokenMs = finiteOrNull(firstModelStart?.createdAt) !== null && finiteOrNull(firstSignal?.createdAt) !== null
    ? Math.max(0, Number(firstSignal.createdAt) - Number(firstModelStart.createdAt))
    : null

  const terminalType = String(resolvedTerminal?.type || '') || null
  const falseCompletion = terminalType === 'turn.completed' && verifierPassed === false

  return {
    terminalType,
    exitCode,
    timedOut: Boolean(timedOut),
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    modelName: started.modelName || started.model || null,
    modelProviderId: started.modelProviderId || null,
    approvalMode: started.approvalMode || null,
    modelRequests: list.filter((event) => event?.type === 'model.phase' && event?.payload?.phase === 'completed').length,
    modelFailures: list.filter((event) => event?.type === 'model.phase' && event?.payload?.phase === 'failed').length,
    modelFailovers: list.filter((event) => event?.type === 'model.failover').length,
    modelRequestTimings: extractModelRequestTimings(list),
    finalAnswerAuditCodes: extractFinalAnswerAuditCodes(list, resolvedTerminal, stdoutTruncated),
    fileMutationTiming: extractFileMutationTiming(list, startEvent, resolvedTerminal),
    fileExploration: extractFileExplorationTelemetry(list, startEvent, {
      isFileMutationReceipt, isTerminalEvent: event => TERMINAL_EVENT_RE.test(event.type || ''), stdoutTruncated,
    }),
    toolCalls: toolCalls.length,
    toolFailures,
    toolNames,
    wirePrefixChanges,
    wireToolSchemaChanges,
    promptTokens,
    completionTokens,
    cacheHitTokens,
    cacheCreationTokens,
    firstTokenMs,
    approvalRequests: list.filter((event) => event?.type === 'approval.required').length,
    falseCompletion,
    finalText: extractFinalAssistantText(list, resolvedTerminal),
  }
}

export function estimateCostUsd({ promptTokens = null, completionTokens = null, cacheHitTokens = null } = {}, pricing = null) {
  if (!pricing || typeof pricing !== 'object') return null
  const inputRate = finiteOrNull(pricing.inputPerMillion)
  const outputRate = finiteOrNull(pricing.outputPerMillion)
  if (inputRate === null || outputRate === null) return null
  const prompt = finiteOrNull(promptTokens)
  const completion = finiteOrNull(completionTokens)
  if (prompt === null && completion === null) return null
  const cached = Math.min(Math.max(0, finiteOrNull(cacheHitTokens) || 0), Math.max(0, prompt || 0))
  const uncachedPrompt = Math.max(0, (prompt || 0) - cached)
  const cachedRate = finiteOrNull(pricing.cachedInputPerMillion) ?? inputRate
  const usd = ((uncachedPrompt * inputRate) + (cached * cachedRate) + (Math.max(0, completion || 0) * outputRate)) / 1_000_000
  return Number(usd.toFixed(6))
}

export function computePercentile(values = [], percentile = 95) {
  const nums = (Array.isArray(values) ? values : [])
    .map((item) => finiteOrNull(item))
    .filter((item) => item !== null)
    .sort((left, right) => left - right)
  if (nums.length === 0) return null
  const rank = Math.min(nums.length - 1, Math.max(0, Math.ceil((percentile / 100) * nums.length) - 1))
  return Math.round(nums[rank])
}

function mean(values) {
  if (!values.length) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function safeRate(numerator, denominator) {
  return denominator > 0 ? Number((numerator / denominator).toFixed(4)) : 0
}

export function fingerprintItems(items = []) {
  const hash = createHash('sha256')
  for (const item of Array.isArray(items) ? items : []) {
    hash.update(`${String(item)}\n`)
  }
  return hash.digest('hex')
}

async function fingerprintFile(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function fingerprintDirectory(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const records = []
  for (const entry of entries) {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) records.push(['directory', entry.name, await fingerprintDirectory(file)])
    else if (entry.isFile()) records.push(['file', entry.name, await fingerprintFile(file)])
    else if (entry.isSymbolicLink()) records.push(['link', entry.name, await readlink(file)])
    else throw new Error(`Unsupported benchmark input: ${file}`)
  }
  return fingerprintItems(records.map(record => JSON.stringify(record)).sort())
}

function sortedObjectKeys(key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]))
}

export async function fingerprintTaskInputs(tasks) {
  const directories = new Map()
  const records = []
  for (const { id, spec, inputDir, verifier } of tasks) {
    // Office subtasks can share a large testbed. Hash it once per selection.
    if (inputDir && !directories.has(inputDir)) directories.set(inputDir, await fingerprintDirectory(inputDir))
    const inputs = directories.get(inputDir) ?? null
    const check = verifier ? [verifier.kind, await fingerprintFile(verifier.path)] : null
    records.push(JSON.stringify({ id, spec, inputs, check }, sortedObjectKeys))
  }
  return fingerprintItems(records)
}

export function aggregateBenchmarkRuns({
  benchmark,
  adapterVersion = '1.0.0',
  scope,
  datasetName,
  datasetVersion = 'unspecified',
  subsetPolicy = 'full',
  subsetFingerprint = '',
  provider = '',
  model = '',
  repeat = 1,
  harnessCommit = null,
  environment = {},
  pricing = null,
  instances = [],
  official = null,
} = {}) {
  if (!PROVENANCE_SCOPES.includes(scope)) {
    throw new Error(`Invalid benchmark provenance scope "${scope}"; expected one of: ${PROVENANCE_SCOPES.join(', ')}`)
  }
  const list = Array.isArray(instances) ? instances : []
  const evidence = officialEvidenceForInstances(official, list, scope)
  const officialOutcomes = new Map(evidence?.outcomes.map(row => [row.instanceId, row.outcome]))
  let resolvedInstances = 0
  let anyResolvedInstances = 0
  let totalRuns = 0
  let passedRuns = 0
  let falseCompletionCount = 0
  let totalToolCalls = 0
  let totalToolFailures = 0
  let wirePrefixDriftCount = 0
  let wireToolSchemaDriftCount = 0
  let totalPromptTokens = 0
  let totalCachedTokens = 0
  let totalCacheMeasuredPromptTokens = 0
  let totalCompletionTokens = 0
  let cacheMeasuredRuns = 0
  let costMeasuredRuns = 0
  let totalEstimatedCostUsd = 0
  const durations = []
  const ttftValues = []

  for (const instance of list) {
    const runs = Array.isArray(instance?.runs) && instance.runs.length > 0 ? instance.runs : [instance]
    const instancePassedRuns = runs.filter((run) => run?.passed === true).length
    totalRuns += runs.length
    passedRuns += instancePassedRuns
    if (instancePassedRuns === runs.length && runs.length > 0) resolvedInstances += 1
    if (instancePassedRuns > 0) anyResolvedInstances += 1
    for (const run of runs) {
      const telemetry = run?.telemetry || {}
      if (telemetry.falseCompletion === true || (telemetry.terminalType === 'turn.completed' && run?.passed === false)) {
        falseCompletionCount += 1
      }
      if (finiteOrNull(telemetry.durationMs) !== null) durations.push(Number(telemetry.durationMs))
      if (finiteOrNull(telemetry.firstTokenMs) !== null) ttftValues.push(Number(telemetry.firstTokenMs))
      totalToolCalls += Number(telemetry.toolCalls) || 0
      totalToolFailures += Number(telemetry.toolFailures) || 0
      wirePrefixDriftCount += Number(telemetry.wirePrefixChanges) || 0
      wireToolSchemaDriftCount += Number(telemetry.wireToolSchemaChanges) || 0
      const prompt = finiteOrNull(telemetry.promptTokens)
      const completion = finiteOrNull(telemetry.completionTokens)
      const cached = finiteOrNull(telemetry.cacheHitTokens)
      if (prompt !== null) {
        totalPromptTokens += prompt
        if (cached !== null) {
          cacheMeasuredRuns += 1
          totalCacheMeasuredPromptTokens += prompt
          totalCachedTokens += cached
        }
      }
      if (completion !== null) totalCompletionTokens += completion
      const runCost = finiteOrNull(run?.estimatedCostUsd) ?? estimateCostUsd({
        promptTokens: prompt,
        completionTokens: completion,
        cacheHitTokens: cached,
      }, pricing)
      if (runCost !== null) {
        costMeasuredRuns += 1
        totalEstimatedCostUsd += runCost
      }
    }
  }

  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    benchmark: String(benchmark || 'unknown'),
    adapterVersion: String(adapterVersion || '1.0.0'),
    provenance: {
      disclaimer: SCOPE_DISCLAIMER[scope],
      datasetName: String(datasetName || 'unspecified'),
      datasetVersion: String(datasetVersion || 'unspecified'),
      subsetPolicy: String(subsetPolicy || 'full'),
      subsetFingerprint: subsetFingerprint || fingerprintItems(list.map((item) => item?.instanceId || item?.id || '')),
      harnessCommit: harnessCommit || null,
      provider: provider || null,
      model: model || null,
      repeat: Number(repeat) || 1,
      nodeVersion: process.version,
      runtimeAbi: process.versions.modules,
      platform: process.platform,
      ...environment,
      scope,
      isOfficialLeaderboardScore: false,
      officialHarnessEvaluated: evidence?.status === 'complete',
    },
    official: evidence,
    metrics: {
      scoreBasis: 'adapter_checks',
      totalInstances: list.length,
      resolvedInstances,
      anyResolvedInstances,
      totalRuns,
      passedRuns,
      resolveRate: safeRate(resolvedInstances, list.length),
      passAt1: safeRate(passedRuns, totalRuns),
      passAtK: safeRate(anyResolvedInstances, list.length),
      falseCompletionCount,
      falseCompletionRate: safeRate(falseCompletionCount, totalRuns),
      totalToolCalls,
      totalToolFailures,
      toolFailureRate: safeRate(totalToolFailures, totalToolCalls),
      wirePrefixDriftCount,
      wireToolSchemaDriftCount,
      cacheHitRate: safeRate(totalCachedTokens, totalCacheMeasuredPromptTokens),
      cacheMeasuredRuns,
      avgTtftMs: ttftValues.length ? Math.round(mean(ttftValues)) : null,
      p95TtftMs: computePercentile(ttftValues, 95),
      avgDurationMs: durations.length ? Math.round(mean(durations)) : null,
      p95DurationMs: computePercentile(durations, 95),
      totalPromptTokens,
      totalCachedTokens,
      totalCompletionTokens,
      totalEstimatedCostUsd: costMeasuredRuns > 0 ? Number(totalEstimatedCostUsd.toFixed(6)) : null,
      avgCostPerInstanceUsd: costMeasuredRuns > 0 && list.length > 0
        ? Number((totalEstimatedCostUsd / list.length).toFixed(6))
        : null,
    },
    instances: list.map(row => {
      const outcome = officialOutcomes.get(row?.instanceId || row?.id) || 'not_evaluated'
      return { ...row, officialOutcome: outcome, evaluatedByHarness: ['resolved', 'unresolved'].includes(outcome) }
    }),
  }
}

function pct(rate) {
  return `${(Number(rate || 0) * 100).toFixed(1)}%`
}

export function renderBenchmarkMarkdown(report) {
  const provenance = report?.provenance || {}
  const metrics = report?.metrics || {}
  const official = report?.official
  const scopeLabel = provenance.scope === 'third_party_public'
    ? 'THIRD-PARTY PUBLIC DATASET'
    : provenance.scope === 'third_party_pilot'
      ? 'THIRD-PARTY PILOT SLICE'
      : 'ADAPTER CONFORMANCE FIXTURE (NOT A LEADERBOARD SCORE)'

  const lines = [
    `# ${report?.benchmark || 'Public Benchmark'} Report`,
    '',
    `> **[${scopeLabel}]** ${provenance.disclaimer || ''}`,
    '',
    '## Provenance & Runtime',
    '',
    `- **Dataset**: \`${provenance.datasetName || 'unspecified'}\` (version: \`${provenance.datasetVersion || 'unspecified'}\`)`,
    `- **Subset Policy**: \`${provenance.subsetPolicy || 'full'}\` · Fingerprint: \`${String(provenance.subsetFingerprint || '').slice(0, 16)}\``,
    `- **Model**: \`${provenance.provider || 'default'}\` / \`${provenance.model || 'default'}\` · Repeat: \`${provenance.repeat || 1}\``,
    `- **Harness**: commit \`${provenance.harnessCommit || 'unknown'}\` · Node \`${provenance.nodeVersion || process.version}\` (ABI \`${provenance.runtimeAbi || process.versions.modules}\`, \`${provenance.platform || process.platform}\`)`,
    '',
    '## Official evaluator evidence',
    '',
    official?.status === 'complete'
      ? `Official selected-set resolution: ${official.resolved} / ${official.selectedCount} (${pct(official.resolveRate)}).`
      : `Official score unavailable: ${official?.reason || 'no validated upstream result'}.`,
    '',
    '## Adapter Checks, Cost & Latency',
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Adapter pass rate (all attempts) | ${metrics.resolvedInstances ?? 0} / ${metrics.totalInstances ?? 0} (${pct(metrics.resolveRate)}) |`,
    `| Adapter pass@1 / pass@k | ${pct(metrics.passAt1)} / ${pct(metrics.passAtK)} |`,
    `| Adapter false-completion signal | ${metrics.falseCompletionCount ?? 0} / ${metrics.totalRuns ?? 0} (${pct(metrics.falseCompletionRate)}) |`,
    `| Tool Failure Rate | ${metrics.totalToolFailures ?? 0} / ${metrics.totalToolCalls ?? 0} (${pct(metrics.toolFailureRate)}) |`,
    `| Wire Drift (Prefix / Tool Schema) | ${metrics.wirePrefixDriftCount ?? 0} / ${metrics.wireToolSchemaDriftCount ?? 0} |`,
    `| KV Cache Hit Rate | ${metrics.cacheMeasuredRuns > 0 ? pct(metrics.cacheHitRate) : 'n/a'} (${metrics.totalCachedTokens ?? 0} / ${metrics.totalPromptTokens ?? 0} prompt tok) |`,
    `| Avg / P95 TTFT | ${metrics.avgTtftMs ?? 'n/a'} ms / ${metrics.p95TtftMs ?? 'n/a'} ms |`,
    `| Avg / P95 Duration | ${metrics.avgDurationMs ?? 'n/a'} ms / ${metrics.p95DurationMs ?? 'n/a'} ms |`,
    `| Tokens (Prompt / Completion) | ${metrics.totalPromptTokens ?? 0} / ${metrics.totalCompletionTokens ?? 0} |`,
    `| Estimated Cost (Total / Per Instance) | ${metrics.totalEstimatedCostUsd !== null && metrics.totalEstimatedCostUsd !== undefined ? `$${metrics.totalEstimatedCostUsd.toFixed(4)} / $${Number(metrics.avgCostPerInstanceUsd || 0).toFixed(4)}` : 'n/a (pricing not provided)'} |`,
    '',
    '## Per-Instance Results',
    '',
    '| Instance | Adapter check | Official outcome | Terminal | Tool Calls (Fail) | Wire Drift | Duration (ms) |',
    '|---|---|---|---|---|---|---|',
  ]

  for (const instance of Array.isArray(report?.instances) ? report.instances : []) {
    const id = instance?.instanceId || instance?.id || 'unknown'
    const runs = Array.isArray(instance?.runs) && instance.runs.length > 0 ? instance.runs : [instance]
    const passed = runs.filter((run) => run?.passed === true).length
    const last = runs[runs.length - 1] || {}
    const telemetry = last?.telemetry || {}
    const drift = `${telemetry.wirePrefixChanges ?? 0}/${telemetry.wireToolSchemaChanges ?? 0}`
    lines.push(
      `| \`${id}\` | ${passed === runs.length ? 'PASS' : 'FAIL'} (${passed}/${runs.length}) | ${instance.officialOutcome || 'not_evaluated'} | \`${telemetry.terminalType || 'none'}\` | ${telemetry.toolCalls ?? 0} (${telemetry.toolFailures ?? 0}) | ${drift} | ${telemetry.durationMs ?? 0} |`,
    )
  }

  lines.push('')
  return lines.join('\n')
}
