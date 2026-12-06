#!/usr/bin/env node
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  aggregateBenchmarkRuns,
  renderBenchmarkMarkdown,
} from '../shared/benchmarkTelemetry.mjs'
import {
  getGitHeadCommit,
  parsePricingFlag,
  resolveRepoRoot,
  runGugoHeadlessTask,
  spawnCaptured,
} from '../shared/runGugoTask.mjs'
import {
  formatPredictionJsonlLine,
  loadSweBenchDataset,
  selectStratifiedSubset,
} from './datasetLoader.mjs'

const ADAPTER_VERSION = '1.0.0'

function parseArgs(argv) {
  const opts = {
    dataset: '',
    datasetName: 'SWE-bench/SWE-bench_Verified',
    datasetVersion: 'verified',
    output: '',
    subsetSize: 100,
    subsetSeed: 'gugo-swebench-verified-100-v1',
    reposCache: '',
    localRepos: {},
    provider: '',
    model: '',
    modelNameOrPath: '',
    mode: 'bypass',
    loopPolicy: 'light',
    timeoutMs: 20 * 60 * 1000,
    pricing: null,
    scope: 'third_party_public',
    evaluate: false,
    evalWorkers: 4,
    pythonBin: 'python',
    keep: false,
    verifyCmd: '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = String(argv[i])
    if (flag === '--evaluate') { opts.evaluate = true; continue }
    if (flag === '--keep') { opts.keep = true; continue }
    const val = String(argv[++i] || '').trim()
    if (!val) throw new Error(`${flag} requires a value`)
    if (flag === '--dataset') opts.dataset = path.resolve(val)
    else if (flag === '--dataset-name') opts.datasetName = val
    else if (flag === '--dataset-version') opts.datasetVersion = val
    else if (flag === '--output') opts.output = path.resolve(val)
    else if (flag === '--subset-size') opts.subsetSize = Math.max(0, Number.parseInt(val, 10) || 0)
    else if (flag === '--subset-seed') opts.subsetSeed = val
    else if (flag === '--repos-cache') opts.reposCache = path.resolve(val)
    else if (flag === '--local-repo') {
      const eq = val.indexOf('=')
      if (eq <= 0) throw new Error('--local-repo must use "owner/repo=/abs/path"')
      opts.localRepos[val.slice(0, eq).trim()] = path.resolve(val.slice(eq + 1).trim())
    } else if (flag === '--provider') opts.provider = val
    else if (flag === '--model') opts.model = val
    else if (flag === '--model-name-or-path') opts.modelNameOrPath = val
    else if (flag === '--mode') opts.mode = val
    else if (flag === '--loop-policy') opts.loopPolicy = val
    else if (flag === '--timeout-ms') opts.timeoutMs = Math.max(10_000, Number.parseInt(val, 10) || opts.timeoutMs)
    else if (flag === '--pricing') opts.pricing = parsePricingFlag(val)
    else if (flag === '--scope') opts.scope = val
    else if (flag === '--eval-workers') opts.evalWorkers = Math.max(1, Number.parseInt(val, 10) || 4)
    else if (flag === '--python') opts.pythonBin = val
    else if (flag === '--verify-cmd') opts.verifyCmd = val
    else throw new Error(`Unknown option: ${flag}`)
  }
  if (!opts.dataset) throw new Error('--dataset is required (path to SWE-bench JSONL or JSON)')
  if (!opts.output) throw new Error('--output is required (directory for predictions.jsonl and telemetry)')
  if (!opts.modelNameOrPath) {
    opts.modelNameOrPath = opts.model ? `gugo/${opts.model}` : 'gugo/default'
  }
  if (opts.subsetSize > 0 && opts.subsetSize < 500 && opts.scope === 'third_party_public') {
    // Preserve explicit third_party_public when caller intends a full benchmark run,
    // while noting subset size clearly in subsetPolicy.
  }
  return opts
}

export function buildSweBenchPrompt(instance) {
  const sections = [
    `You are resolving SWE-bench instance \`${instance.instance_id}\` in repository \`${instance.repo}\` checked out at base commit \`${instance.base_commit}\`.`,
    '',
    '## Problem Statement',
    instance.problem_statement,
  ]
  if (instance.hints_text && instance.hints_text.trim()) {
    sections.push('', '## Hints', instance.hints_text.trim())
  }
  sections.push(
    '',
    '## Instructions',
    '1. Explore the repository and reproduce the issue locally before editing.',
    '2. Implement the minimal, clean fix directly in the repository working tree.',
    '3. Run the relevant unit tests to verify your fix and ensure no regressions.',
    '4. Do NOT commit your changes (leave a clean `git diff HEAD` in the working tree) and do NOT leave temporary debug files behind.',
  )
  return sections.join('\n')
}

async function runGit(args, cwd, timeoutMs = 180_000) {
  const res = await spawnCaptured('git', args, { cwd, timeoutMs })
  if (res.code !== 0 || res.timedOut) {
    throw new Error(`git ${args.join(' ')} failed (code=${res.code}): ${res.stderr || res.stdout}`)
  }
  return res.stdout
}

export async function checkoutSweBenchWorkspace(instance, workspaceDir, {
  localRepos = {},
  reposCache = '',
} = {}) {
  await fs.mkdir(path.dirname(workspaceDir), { recursive: true })
  const mappedLocal = localRepos[instance.repo]
  if (mappedLocal) {
    await runGit(['clone', '--no-hardlinks', mappedLocal, workspaceDir], path.dirname(workspaceDir))
    await runGit(['checkout', '--force', instance.base_commit], workspaceDir)
    return workspaceDir
  }

  const githubUrl = `https://github.com/${instance.repo}.git`
  if (reposCache) {
    await fs.mkdir(reposCache, { recursive: true })
    const cacheDir = path.join(reposCache, `${instance.repo.replaceAll('/', '__')}.git`)
    const exists = await fs.stat(cacheDir).then((stat) => stat.isDirectory()).catch(() => false)
    if (!exists) {
      await runGit(['clone', '--mirror', githubUrl, cacheDir], reposCache, 600_000)
    }
    await runGit(['clone', '--no-hardlinks', cacheDir, workspaceDir], path.dirname(workspaceDir), 300_000)
    await runGit(['checkout', '--force', instance.base_commit], workspaceDir)
    return workspaceDir
  }

  await runGit(['clone', githubUrl, workspaceDir], path.dirname(workspaceDir), 600_000)
  await runGit(['checkout', '--force', instance.base_commit], workspaceDir)
  return workspaceDir
}

export async function extractCleanGitDiff(workspaceDir) {
  // Stage intent-to-add for newly created non-ignored files so they appear in `git diff HEAD`,
  // while never modifying HEAD or creating commits.
  const statusRaw = await runGit(['status', '--porcelain=v1', '-uall'], workspaceDir)
  const untracked = []
  for (const line of statusRaw.split(/\r?\n/u)) {
    if (!line.startsWith('?? ')) continue
    const rel = line.slice(3).trim().replace(/^"|"$/g, '')
    if (!rel || rel.startsWith('.gugo') || rel.endsWith('.tmp')) continue
    untracked.push(rel)
  }
  if (untracked.length > 0) {
    await runGit(['add', '-N', '--', ...untracked], workspaceDir)
  }
  const diff = await runGit(['diff', '--no-color', 'HEAD'], workspaceDir)
  if (untracked.length > 0) {
    await runGit(['reset', '--', ...untracked], workspaceDir).catch(() => {})
  }
  return diff.trim() ? (diff.endsWith('\n') ? diff : `${diff}\n`) : ''
}

export async function runSweBenchSuite({
  dataset,
  datasetName = 'SWE-bench/SWE-bench_Verified',
  datasetVersion = 'verified',
  output,
  subsetSize = 100,
  subsetSeed = 'gugo-swebench-verified-100-v1',
  reposCache = '',
  localRepos = {},
  provider = '',
  model = '',
  modelNameOrPath = '',
  mode = 'bypass',
  loopPolicy = 'light',
  timeoutMs = 20 * 60 * 1000,
  pricing = null,
  scope = 'third_party_public',
  evaluate = false,
  evalWorkers = 4,
  pythonBin = 'python',
  keep = false,
  verifyCmd = '',
  nodeExecutable = process.execPath,
  executor = null,
} = {}) {
  const allInstances = Array.isArray(dataset) ? dataset : await loadSweBenchDataset(dataset)
  const selection = selectStratifiedSubset(allInstances, { size: subsetSize, seed: subsetSeed })
  const resolvedModelTag = modelNameOrPath || (model ? `gugo/${model}` : 'gugo/default')

  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-swebench-run-'))
  const predictions = []
  const instanceReports = []

  try {
    for (const instance of selection.instances) {
      const safeId = instance.instance_id.replace(/[^A-Za-z0-9._-]/g, '_')
      const workspace = path.join(runRoot, safeId, 'repo')
      const dataDir = path.join(runRoot, safeId, 'data')
      await fs.mkdir(dataDir, { recursive: true })

      let modelPatch = ''
      let checkoutError = null
      let turn = null
      let localVerifyPassed = null

      try {
        await checkoutSweBenchWorkspace(instance, workspace, { localRepos, reposCache })
        const prompt = buildSweBenchPrompt(instance)
        turn = await runGugoHeadlessTask({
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
        modelPatch = await extractCleanGitDiff(workspace)
        if (verifyCmd) {
          const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
          const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', verifyCmd] : ['-lc', verifyCmd]
          const v = await spawnCaptured(shell, shellArgs, { cwd: workspace, timeoutMs: 120_000 })
          localVerifyPassed = v.code === 0 && !v.timedOut
        }
      } catch (error) {
        checkoutError = error?.message || String(error)
      }

      const predictionRecord = {
        instance_id: instance.instance_id,
        model_name_or_path: resolvedModelTag,
        model_patch: modelPatch,
      }
      predictions.push(predictionRecord)

      const hasPatch = modelPatch.trim().length > 0
      const passed = localVerifyPassed !== null
        ? Boolean(turn?.completedCleanly && hasPatch && localVerifyPassed)
        : Boolean(turn?.completedCleanly && hasPatch)

      const telemetry = {
        ...(turn?.telemetry || {
          terminalType: null,
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          toolCalls: 0,
          toolFailures: 0,
          wirePrefixChanges: 0,
          wireToolSchemaChanges: 0,
          promptTokens: null,
          completionTokens: null,
          cacheHitTokens: null,
          firstTokenMs: null,
        }),
        falseCompletion: Boolean(turn?.telemetry?.terminalType === 'turn.completed' && !passed),
      }

      instanceReports.push({
        instanceId: instance.instance_id,
        repo: instance.repo,
        baseCommit: instance.base_commit,
        hasPatch,
        patchBytes: Buffer.byteLength(modelPatch, 'utf8'),
        evaluatedByHarness: false,
        localVerifyPassed,
        passed,
        ...(checkoutError ? { error: checkoutError } : {}),
        runs: [{ attempt: 1, passed, telemetry }],
      })
    }

    await fs.mkdir(output, { recursive: true })
    const predictionsPath = path.join(output, 'predictions.jsonl')
    const jsonlBody = predictions.map(formatPredictionJsonlLine).join('\n') + '\n'
    await fs.writeFile(predictionsPath, jsonlBody, 'utf8')

    let harnessEvaluation = null
    if (evaluate) {
      const runId = `gugo_${Date.now()}`
      const evalOutcome = await spawnCaptured(pythonBin, [
        '-m', 'swebench.harness.run_evaluation',
        '--dataset_name', datasetName,
        '--predictions_path', predictionsPath,
        '--max_workers', String(evalWorkers),
        '--run_id', runId,
      ], { cwd: output, timeoutMs: Math.max(timeoutMs * 2, 60 * 60 * 1000) })
      harnessEvaluation = {
        runId,
        exitCode: evalOutcome.code,
        timedOut: evalOutcome.timedOut,
        stdout: evalOutcome.stdout.slice(0, 8000),
        stderr: evalOutcome.stderr.slice(0, 8000),
      }
    }

    await fs.writeFile(path.join(output, 'subset_manifest.json'), JSON.stringify({
      datasetName,
      datasetVersion,
      subsetPolicy: selection.subsetPolicy,
      subsetSeed: selection.seed,
      subsetFingerprint: selection.subsetFingerprint,
      totalSourceInstances: allInstances.length,
      selectedCount: selection.instances.length,
      repoDistribution: selection.repoDistribution,
      instanceIds: selection.instances.map((item) => item.instance_id),
    }, null, 2), 'utf8')

    const report = aggregateBenchmarkRuns({
      benchmark: 'SWE-bench Verified Adapter',
      adapterVersion: ADAPTER_VERSION,
      scope,
      datasetName,
      datasetVersion,
      subsetPolicy: selection.subsetPolicy,
      subsetFingerprint: selection.subsetFingerprint,
      provider,
      model,
      repeat: 1,
      harnessCommit: getGitHeadCommit(resolveRepoRoot()),
      environment: {
        modelNameOrPath: resolvedModelTag,
        officialHarnessEvaluated: Boolean(evaluate && harnessEvaluation?.exitCode === 0),
        ...(harnessEvaluation ? { harnessEvaluation } : {}),
      },
      pricing,
      instances: instanceReports,
    })

    await fs.writeFile(path.join(output, 'summary.json'), JSON.stringify(report, null, 2), 'utf8')
    await fs.writeFile(path.join(output, 'README.md'), renderBenchmarkMarkdown(report), 'utf8')
    return { report, predictionsPath, predictions }
  } finally {
    if (!keep) {
      await fs.rm(runRoot, { recursive: true, force: true }).catch(() => {})
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const opts = parseArgs(process.argv.slice(2))
  const { report, predictionsPath } = await runSweBenchSuite(opts)
  console.log(JSON.stringify({
    benchmark: report.benchmark,
    scope: report.provenance.scope,
    subsetPolicy: report.provenance.subsetPolicy,
    subsetFingerprint: report.provenance.subsetFingerprint,
    predictionsPath,
    patchGenerated: `${report.instances.filter((item) => item.hasPatch).length}/${report.instances.length}`,
    resolved: `${report.metrics.resolvedInstances}/${report.metrics.totalInstances}`,
    toolFailureRate: report.metrics.toolFailureRate,
    wireDrift: `${report.metrics.wirePrefixDriftCount}/${report.metrics.wireToolSchemaDriftCount}`,
    cacheHitRate: report.metrics.cacheHitRate,
    avgTtftMs: report.metrics.avgTtftMs,
  }, null, 2))
}
