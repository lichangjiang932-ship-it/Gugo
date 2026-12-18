#!/usr/bin/env node
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  aggregateBenchmarkRuns,
  fingerprintTaskInputs,
  renderBenchmarkMarkdown,
} from '../shared/benchmarkTelemetry.mjs'
import {
  getGitHeadCommit,
  parsePricingFlag,
  resolveRepoRoot,
  runGugoHeadlessTask,
} from '../shared/runGugoTask.mjs'
import { evaluateOfficeBenchRules } from './officeBenchEvaluator.mjs'

const ADAPTER_VERSION = '1.0.0'
const DEFAULT_FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')

function parseArgs(argv) {
  const opts = {
    tasksDir: DEFAULT_FIXTURES_DIR,
    output: '',
    provider: '',
    model: '',
    mode: 'bypass',
    loopPolicy: '',
    repeat: 1,
    timeoutMs: 15 * 60 * 1000,
    scope: '',
    datasetName: '',
    datasetVersion: 'officebench-v1',
    pricing: null,
    limit: 0,
    keep: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = String(argv[i])
    if (flag === '--keep') { opts.keep = true; continue }
    const val = String(argv[++i] || '').trim()
    if (!val) throw new Error(`${flag} requires a value`)
    if (flag === '--tasks-dir') opts.tasksDir = path.resolve(val)
    else if (flag === '--output') opts.output = path.resolve(val)
    else if (flag === '--provider') opts.provider = val
    else if (flag === '--model') opts.model = val
    else if (flag === '--mode') opts.mode = val
    else if (flag === '--loop-policy') opts.loopPolicy = val
    else if (flag === '--repeat') opts.repeat = Math.max(1, Number.parseInt(val, 10) || 1)
    else if (flag === '--timeout-ms') opts.timeoutMs = Math.max(5_000, Number.parseInt(val, 10) || opts.timeoutMs)
    else if (flag === '--scope') opts.scope = val
    else if (flag === '--dataset-name') opts.datasetName = val
    else if (flag === '--dataset-version') opts.datasetVersion = val
    else if (flag === '--pricing') opts.pricing = parsePricingFlag(val)
    else if (flag === '--limit') opts.limit = Math.max(0, Number.parseInt(val, 10) || 0)
    else throw new Error(`Unknown option: ${flag}`)
  }
  if (!opts.scope) {
    opts.scope = path.resolve(opts.tasksDir) === path.resolve(DEFAULT_FIXTURES_DIR)
      ? 'adapter_conformance_fixture'
      : 'third_party_public'
  }
  if (!opts.datasetName) {
    opts.datasetName = opts.scope === 'adapter_conformance_fixture'
      ? 'officebench-conformance-fixtures'
      : path.basename(opts.tasksDir)
  }
  return opts
}

export async function discoverOfficeBenchTasks(tasksDir) {
  const resolvedRoot = path.resolve(tasksDir)
  const taskDirs = (await fs.readdir(resolvedRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))

  const discovered = []
  for (const dirEntry of taskDirs) {
    const taskRoot = path.join(resolvedRoot, dirEntry.name)
    const testbedDir = path.join(taskRoot, 'testbed')
    const hasTestbed = await fs.stat(testbedDir).then((stat) => stat.isDirectory()).catch(() => false)
    const subtasksDir = path.join(taskRoot, 'subtasks')
    const hasSubtasksDir = await fs.stat(subtasksDir).then((stat) => stat.isDirectory()).catch(() => false)

    if (hasSubtasksDir) {
      const files = (await fs.readdir(subtasksDir))
        .filter((name) => name.endsWith('.json'))
        .sort((left, right) => left.localeCompare(right, 'en', { numeric: true }))
      for (const file of files) {
        const parsed = JSON.parse(await fs.readFile(path.join(subtasksDir, file), 'utf8'))
        const subtaskId = path.basename(file, '.json')
        discovered.push({
          id: `${dirEntry.name}/${subtaskId}`,
          taskId: dirEntry.name,
          subtaskId,
          testbedDir: hasTestbed ? testbedDir : null,
          spec: parsed,
        })
      }
      continue
    }

    const flatSpecPath = path.join(taskRoot, 'task.json')
    const hasFlatSpec = await fs.stat(flatSpecPath).then((stat) => stat.isFile()).catch(() => false)
    if (hasFlatSpec) {
      const parsed = JSON.parse(await fs.readFile(flatSpecPath, 'utf8'))
      discovered.push({
        id: dirEntry.name,
        taskId: dirEntry.name,
        subtaskId: '0',
        testbedDir: hasTestbed ? testbedDir : null,
        spec: parsed,
      })
    }
  }
  return discovered
}

export function buildOfficeBenchPrompt(task) {
  const spec = task.spec || {}
  const contextLines = []
  if (spec.username) contextLines.push(`User: ${spec.username}`)
  if (spec.date || spec.weekday || spec.time) {
    contextLines.push(`Current Context Time: ${[spec.date, spec.weekday, spec.time].filter(Boolean).join(' ')}`)
  }
  if (Array.isArray(spec.apps) && spec.apps.length > 0) {
    contextLines.push(`Target Office Applications/Formats: ${spec.apps.join(', ')}`)
  }
  const sections = [
    ...(contextLines.length ? ['## Context', ...contextLines, ''] : []),
    '## Task',
    String(spec.task || '').trim(),
    '',
    '## Delivery Requirements',
    '- Inspect existing input files in the current workspace directory first.',
    '- Write all requested output files directly in the current workspace directory at the exact filenames requested.',
    '- Ensure every generated Office document (.xlsx, .docx, .pptx, .pdf) is structurally valid and verified before finishing.',
  ]
  return sections.join('\n')
}

export async function runOfficeBenchSuite({
  tasksDir = DEFAULT_FIXTURES_DIR,
  output = '',
  provider = '',
  model = '',
  mode = 'bypass',
  loopPolicy = '',
  repeat = 1,
  timeoutMs = 15 * 60 * 1000,
  scope = 'adapter_conformance_fixture',
  datasetName = 'officebench-conformance-fixtures',
  datasetVersion = 'officebench-v1',
  pricing = null,
  limit = 0,
  keep = false,
  nodeExecutable = process.execPath,
  executor = null,
} = {}) {
  const discovered = await discoverOfficeBenchTasks(tasksDir)
  const tasks = limit > 0 ? discovered.slice(0, limit) : discovered
  if (tasks.length === 0) throw new Error(`No OfficeBench tasks found in ${tasksDir}`)
  const subsetFingerprint = await fingerprintTaskInputs(tasks.map(task => ({
    id: task.id,
    spec: task.spec,
    inputDir: task.testbedDir,
  })))

  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-officebench-run-'))
  const instances = []

  try {
    for (const task of tasks) {
      const runs = []
      const safeId = task.id.replace(/[^A-Za-z0-9._-]/g, '_')
      for (let attempt = 1; attempt <= repeat; attempt += 1) {
        const workspace = path.join(runRoot, safeId, `attempt-${attempt}`, 'workspace')
        const dataDir = path.join(runRoot, safeId, `attempt-${attempt}`, 'data')
        await fs.mkdir(workspace, { recursive: true })
        await fs.mkdir(dataDir, { recursive: true })
        if (task.testbedDir) {
          await fs.cp(task.testbedDir, workspace, { recursive: true })
        }

        const prompt = buildOfficeBenchPrompt(task)
        const turn = await runGugoHeadlessTask({
          prompt,
          workspace,
          dataDir,
          mode,
          provider,
          model,
          timeoutMs,
          loopPolicy,
          nodeExecutable,
          executor,
        })
        const evaluation = await evaluateOfficeBenchRules(workspace, task.spec?.evaluation || [])
        const passed = Boolean(turn.completedCleanly && evaluation.passed)
        const telemetry = {
          ...turn.telemetry,
          falseCompletion: turn.telemetry?.terminalType === 'turn.completed' && !evaluation.passed,
        }
        runs.push({
          attempt,
          passed,
          completedCleanly: turn.completedCleanly,
          telemetry,
          evaluation,
          ...(keep ? { workspace } : {}),
        })
      }
      instances.push({
        instanceId: task.id,
        apps: task.spec?.apps || [],
        passed: runs.every((run) => run.passed),
        runs,
      })
    }

    const report = aggregateBenchmarkRuns({
      benchmark: 'OfficeBench Multi-Format Document Adapter',
      adapterVersion: ADAPTER_VERSION,
      scope: scope === 'third_party_public' && limit > 0 ? 'third_party_pilot' : scope,
      datasetName,
      datasetVersion,
      subsetPolicy: limit > 0 ? `first_${limit}` : 'all_discovered',
      subsetFingerprint,
      provider,
      model,
      repeat,
      harnessCommit: getGitHeadCommit(resolveRepoRoot()),
      pricing,
      instances,
    })

    if (output) {
      await fs.mkdir(output, { recursive: true })
      await fs.writeFile(path.join(output, 'summary.json'), JSON.stringify(report, null, 2), 'utf8')
      await fs.writeFile(path.join(output, 'README.md'), renderBenchmarkMarkdown(report), 'utf8')
    }
    return report
  } finally {
    if (!keep) {
      await fs.rm(runRoot, { recursive: true, force: true }).catch(() => {})
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const opts = parseArgs(process.argv.slice(2))
  const report = await runOfficeBenchSuite(opts)
  console.log(JSON.stringify({
    benchmark: report.benchmark,
    scope: report.provenance.scope,
    resolved: `${report.metrics.resolvedInstances}/${report.metrics.totalInstances}`,
    passAt1: report.metrics.passAt1,
    falseCompletionRate: report.metrics.falseCompletionRate,
    toolFailureRate: report.metrics.toolFailureRate,
    wireDrift: `${report.metrics.wirePrefixDriftCount}/${report.metrics.wireToolSchemaDriftCount}`,
    cacheHitRate: report.metrics.cacheHitRate,
    avgTtftMs: report.metrics.avgTtftMs,
  }, null, 2))
  if (report.metrics.resolvedInstances < report.metrics.totalInstances) {
    process.exitCode = 1
  }
}
