#!/usr/bin/env node
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  aggregateBenchmarkRuns,
  fingerprintItems,
  renderBenchmarkMarkdown,
} from '../shared/benchmarkTelemetry.mjs'
import {
  getGitHeadCommit,
  parsePricingFlag,
  resolveRepoRoot,
  runGugoHeadlessTask,
  spawnCaptured,
} from '../shared/runGugoTask.mjs'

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
    datasetVersion: '2.0',
    pricing: null,
    limit: 0,
    keep: false,
    docker: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = String(argv[i])
    if (flag === '--keep') { opts.keep = true; continue }
    if (flag === '--docker') { opts.docker = true; continue }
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
      ? 'terminal-bench-conformance-fixtures'
      : path.basename(opts.tasksDir)
  }
  return opts
}

function parseSimpleYamlScalar(text, key) {
  const match = String(text || '').match(new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm'))
  return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : ''
}

export async function discoverTerminalBenchTasks(tasksDir) {
  const resolvedRoot = path.resolve(tasksDir)
  const entries = (await fs.readdir(resolvedRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))

  const tasks = []
  for (const entry of entries) {
    const taskDir = path.join(resolvedRoot, entry.name)
    const instructionFile = path.join(taskDir, 'instruction.md')
    const taskYamlFile = path.join(taskDir, 'task.yaml')
    const workspaceDir = path.join(taskDir, 'workspace')
    const nodeVerifier = path.join(taskDir, 'tests', 'verify.mjs')
    const shVerifier = path.join(taskDir, 'tests', 'test.sh')

    let instruction = ''
    let metadata = {}
    const yamlText = await fs.readFile(taskYamlFile, 'utf8').catch(() => '')
    if (yamlText) {
      metadata = {
        difficulty: parseSimpleYamlScalar(yamlText, 'difficulty') || 'unspecified',
        category: parseSimpleYamlScalar(yamlText, 'category') || 'unspecified',
      }
      const inlineInstruction = parseSimpleYamlScalar(yamlText, 'instruction')
      if (inlineInstruction) instruction = inlineInstruction
    }
    const mdText = await fs.readFile(instructionFile, 'utf8').catch(() => '')
    if (mdText.trim()) instruction = mdText.trim()
    if (!instruction) continue

    const hasNodeVerifier = await fs.stat(nodeVerifier).then((stat) => stat.isFile()).catch(() => false)
    const hasShVerifier = await fs.stat(shVerifier).then((stat) => stat.isFile()).catch(() => false)
    const hasWorkspace = await fs.stat(workspaceDir).then((stat) => stat.isDirectory()).catch(() => false)
    if (!hasNodeVerifier && !hasShVerifier) {
      throw new Error(`Terminal-Bench task "${entry.name}" must provide tests/verify.mjs or tests/test.sh`)
    }

    tasks.push({
      id: entry.name,
      taskDir,
      instruction,
      metadata,
      workspaceDir: hasWorkspace ? workspaceDir : null,
      verifier: hasNodeVerifier
        ? { kind: 'node', path: nodeVerifier }
        : { kind: 'shell', path: shVerifier },
    })
  }
  return tasks
}

async function runVerifier(task, workspace, { nodeExecutable = process.execPath, timeoutMs = 120_000 } = {}) {
  if (task.verifier.kind === 'node') {
    const res = await spawnCaptured(nodeExecutable, [task.verifier.path, workspace], {
      cwd: workspace,
      timeoutMs,
    })
    return {
      passed: res.code === 0 && !res.timedOut,
      exitCode: res.code,
      timedOut: res.timedOut,
      stdout: res.stdout,
      stderr: res.stderr,
    }
  }
  const shellBin = process.platform === 'win32' ? 'bash' : '/bin/sh'
  const res = await spawnCaptured(shellBin, [task.verifier.path], {
    cwd: workspace,
    env: { ...process.env, TEST_DIR: path.dirname(task.verifier.path), WORKSPACE_DIR: workspace },
    timeoutMs,
  })
  return {
    passed: res.code === 0 && !res.timedOut,
    exitCode: res.code,
    timedOut: res.timedOut,
    stdout: res.stdout,
    stderr: res.stderr,
  }
}

export async function runTerminalBenchSuite({
  tasksDir = DEFAULT_FIXTURES_DIR,
  output = '',
  provider = '',
  model = '',
  mode = 'bypass',
  loopPolicy = '',
  repeat = 1,
  timeoutMs = 15 * 60 * 1000,
  scope = 'adapter_conformance_fixture',
  datasetName = 'terminal-bench-conformance-fixtures',
  datasetVersion = '2.0',
  pricing = null,
  limit = 0,
  keep = false,
  nodeExecutable = process.execPath,
  executor = null,
} = {}) {
  const discovered = await discoverTerminalBenchTasks(tasksDir)
  const tasks = limit > 0 ? discovered.slice(0, limit) : discovered
  if (tasks.length === 0) throw new Error(`No Terminal-Bench tasks found in ${tasksDir}`)

  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-tb-run-'))
  const instances = []

  try {
    for (const task of tasks) {
      const runs = []
      for (let attempt = 1; attempt <= repeat; attempt += 1) {
        const workspace = path.join(runRoot, task.id, `attempt-${attempt}`, 'workspace')
        const dataDir = path.join(runRoot, task.id, `attempt-${attempt}`, 'data')
        await fs.mkdir(workspace, { recursive: true })
        await fs.mkdir(dataDir, { recursive: true })
        if (task.workspaceDir) {
          await fs.cp(task.workspaceDir, workspace, { recursive: true })
        }

        const turn = await runGugoHeadlessTask({
          prompt: task.instruction,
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
        const verification = await runVerifier(task, workspace, {
          nodeExecutable,
          timeoutMs: Math.min(timeoutMs, 180_000),
        })
        const passed = Boolean(turn.completedCleanly && verification.passed)
        const telemetry = {
          ...turn.telemetry,
          falseCompletion: turn.telemetry?.terminalType === 'turn.completed' && !verification.passed,
        }
        runs.push({
          attempt,
          passed,
          completedCleanly: turn.completedCleanly,
          telemetry,
          verification: {
            kind: task.verifier.kind,
            passed: verification.passed,
            exitCode: verification.exitCode,
            timedOut: verification.timedOut,
            stdout: verification.stdout.slice(0, 4000),
            stderr: verification.stderr.slice(0, 4000),
          },
          harborTrialResult: {
            task_name: task.id,
            agent_name: 'gugo',
            agent_version: ADAPTER_VERSION,
            is_resolved: passed,
            n_input_tokens: telemetry.promptTokens ?? 0,
            n_cache_tokens: telemetry.cacheHitTokens ?? 0,
            n_output_tokens: telemetry.completionTokens ?? 0,
          },
          ...(keep ? { workspace } : {}),
        })
      }
      instances.push({
        instanceId: task.id,
        metadata: task.metadata,
        passed: runs.every((run) => run.passed),
        runs,
      })
    }

    const report = aggregateBenchmarkRuns({
      benchmark: 'Terminal-Bench 2.0 (Harbor Adapter)',
      adapterVersion: ADAPTER_VERSION,
      scope: scope === 'third_party_public' && limit > 0 ? 'third_party_pilot' : scope,
      datasetName,
      datasetVersion,
      subsetPolicy: limit > 0 ? `first_${limit}` : 'all_discovered',
      subsetFingerprint: fingerprintItems(tasks.map((task) => `${task.id}:${task.instruction.length}`)),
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
      const trials = instances.flatMap((inst) => inst.runs.map((run) => run.harborTrialResult))
      await fs.writeFile(path.join(output, 'harbor_trials.json'), JSON.stringify(trials, null, 2), 'utf8')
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
  const report = await runTerminalBenchSuite(opts)
  console.log(JSON.stringify({
    benchmark: report.benchmark,
    scope: report.provenance.scope,
    adapterPassed: `${report.metrics.resolvedInstances}/${report.metrics.totalInstances}`,
    officialHarnessEvaluated: report.provenance.officialHarnessEvaluated,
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
