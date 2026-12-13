#!/usr/bin/env node
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOST_PROJECT_TESTS_MODE } from '../../shared/turnToolAllowlist.js'
import { sanitizeChildEnv } from '../../server/utils/sensitiveEnv.js'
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
import { formatPredictionJsonlLine } from './datasetLoader.mjs'
import { sha256 } from '../shared/readEvidenceFile.mjs'
import {
  checkoutSweBenchWorkspace,
  extractCleanGitDiff,
  matchesExpectedHarness,
  normalizeHarnessExpectation,
  observeHarnessCheckout,
  requireExpectedHarness,
} from './sweBenchGit.mjs'
import {
  DEFAULT_SWE_TIMEOUT_MS,
  evaluateGeneratedSweBenchRun,
  isPredictionModelTag,
  isSha256,
  planSweBenchSuite,
  requireSweTimeoutMs,
  scoreExistingSweBenchRun,
  writeSubsetManifest,
} from './scoreSweBenchRun.mjs'

export {
  checkoutSweBenchWorkspace,
  extractCleanGitDiff,
  observeHarnessCheckout,
  planSweBenchSuite,
  scoreExistingSweBenchRun,
}

const ADAPTER_VERSION = '1.4.0'
const FILE_ONLY_TOOLS = Object.freeze(['edit_file', 'find_files', 'grep_code', 'list_directory', 'read_file', 'write_file'])
const FILE_SCOPE_CHAIN_EVENTS = new Set(['tool.call', 'tool.started', 'tool.completed', 'turn.completed',
  'turn.cancelled', 'turn.failed', 'turn.blocked', 'turn.interrupted', 'turn.paused'])
const GENERATION_PROMPT_FORMAT = 'swebench_initial_prompt_sha256_v1'
const SCORE_FLAGS = new Set(['--score-only', '--plan-only', '--dataset', '--manifest', '--predictions', '--output',
  '--python', '--eval-workers', '--timeout-ms'])
const LOCAL_VERIFIER_ENV_POLICY = 'os_allowlist_and_attempt_profile'
const LOCAL_VERIFIER_OS_KEYS = new Set(['COMSPEC', 'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR'])

async function localVerifierEnvironment(dataDir) {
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

function validateScoreArgs(opts, seen) {
  if (!opts.scoreOnly) {
    if (opts.manifestPath || opts.predictionsPath) throw new Error('--manifest and --predictions require --score-only')
    return
  }
  if (!opts.manifestPath || !opts.predictionsPath) throw new Error('--score-only requires --manifest and --predictions')
  const incompatible = [...seen].find(flag => !SCORE_FLAGS.has(flag))
  if (incompatible) throw new Error(`--score-only cannot be combined with ${incompatible}`)
}

function generationMode({ mode, fileToolsOnly, verifyCmd }) {
  if (typeof fileToolsOnly !== 'boolean') throw new TypeError('fileToolsOnly must be a boolean')
  if (!fileToolsOnly) return mode ?? 'bypass'
  if (mode !== undefined && mode !== 'acceptEdits') throw new Error('--file-tools-only requires acceptEdits mode')
  if (verifyCmd) throw new Error('--file-tools-only cannot be combined with --verify-cmd; use the isolated official scorer separately')
  return 'acceptEdits'
}

function requestedFileScope() {
  return { allowed: FILE_ONLY_TOOLS, hostVerificationHandoff: HOST_PROJECT_TESTS_MODE }
}

function generationDatasetHintsPolicy(omitDatasetHints) {
  return omitDatasetHints === true ? 'omitted' : 'included_when_present'
}

function observeFileScope(turn) {
  const events = turn?.events
  if (!Array.isArray(events) || turn?.execution?.stdoutTruncated || turn?.execution?.eventsTruncated) {
    return { bound: false, outsideToolCalls: null, outsideToolLifecycleEvents: null, mismatchedScopeEvents: null }
  }
  const starts = events.filter(event => event?.type === 'turn.started')
  const startEvent = starts.length === 1 ? starts[0] : null
  const { turnId, sessionId } = startEvent || {}
  const scopeKnown = [turnId, sessionId].every(id => typeof id === 'string' && id.trim().length > 0 && id === id.trim())
  const mismatchedScopeEvents = scopeKnown ? events.filter(event => FILE_SCOPE_CHAIN_EVENTS.has(event?.type)
    && (event.turnId !== turnId || event.sessionId !== sessionId)).length : null
  const start = startEvent?.payload
  const allowed = start?.toolsConfig?.allowed
  const bound = mismatchedScopeEvents === 0 && start?.approvalMode === 'acceptEdits'
    && start.toolsConfig?.hostVerificationHandoff === HOST_PROJECT_TESTS_MODE
    && Array.isArray(allowed) && allowed.length === FILE_ONLY_TOOLS.length && FILE_ONLY_TOOLS.every(tool => allowed.includes(tool))
  const outsideToolCalls = events.filter(event => event?.type === 'tool.call' && !FILE_ONLY_TOOLS.includes(event.payload?.name)).length
  // An observed start or completion contradicts the scope even when its proposal is absent.
  const outsideToolLifecycleEvents = events.filter(event => (event?.type === 'tool.started' || event?.type === 'tool.completed')
    && !FILE_ONLY_TOOLS.includes(event.payload?.name)).length
  return { bound, outsideToolCalls, outsideToolLifecycleEvents, mismatchedScopeEvents }
}

function parseArgs(argv) {
  const opts = {
    dataset: '',
    datasetName: 'SWE-bench/SWE-bench_Verified',
    datasetVersion: 'verified',
    output: '',
    subsetSize: undefined,
    subsetSeed: 'gugo-swebench-verified-100-v1',
    reposCache: '',
    localRepos: {},
    provider: '',
    model: '',
    modelNameOrPath: '',
    mode: undefined,
    fileToolsOnly: false,
    omitDatasetHints: false,
    loopPolicy: 'light',
    timeoutMs: DEFAULT_SWE_TIMEOUT_MS,
    pricing: null,
    scope: 'third_party_public',
    evaluate: false,
    evalWorkers: 4,
    pythonBin: 'python',
    keep: false,
    planOnly: false,
    scoreOnly: false,
    manifestPath: '',
    predictionsPath: '',
    expectedContentSha256: '',
    expectedScoringDatasetSha256: '',
    expectedGenerationPromptsSha256: '',
    expectedCleanHarnessCommit: '',
    verifyCmd: '',
  }
  const seen = new Set()
  for (let i = 0; i < argv.length; i += 1) {
    const flag = String(argv[i])
    seen.add(flag)
    if (flag === '--evaluate') { opts.evaluate = true; continue }
    if (flag === '--keep') { opts.keep = true; continue }
    if (flag === '--file-tools-only') { opts.fileToolsOnly = true; continue }
    if (flag === '--omit-dataset-hints') { opts.omitDatasetHints = true; continue }
    if (flag === '--plan-only') { opts.planOnly = true; continue }
    if (flag === '--score-only') { opts.scoreOnly = true; continue }
    const val = String(argv[++i] || '').trim()
    if (!val) throw new Error(`${flag} requires a value`)
    if (flag === '--dataset') opts.dataset = path.resolve(val)
    else if (flag === '--manifest') opts.manifestPath = path.resolve(val)
    else if (flag === '--predictions') opts.predictionsPath = path.resolve(val)
    else if (flag === '--dataset-name') opts.datasetName = val
    else if (flag === '--dataset-version') opts.datasetVersion = val
    else if (flag === '--output') opts.output = path.resolve(val)
    else if (flag === '--subset-size') opts.subsetSize = /^\d+$/u.test(val) ? Number(val) : NaN
    else if (flag === '--subset-seed') opts.subsetSeed = val
    else if (flag === '--expected-content-sha256') opts.expectedContentSha256 = val
    else if (flag === '--expected-scoring-dataset-sha256') opts.expectedScoringDatasetSha256 = val
    else if (flag === '--expected-generation-prompts-sha256') opts.expectedGenerationPromptsSha256 = val
    else if (flag === '--expect-clean-harness-commit') opts.expectedCleanHarnessCommit = val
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
    else if (flag === '--timeout-ms') opts.timeoutMs = requireSweTimeoutMs(/^\d+$/u.test(val) ? Number(val) : NaN)
    else if (flag === '--pricing') opts.pricing = parsePricingFlag(val)
    else if (flag === '--scope') opts.scope = val
    else if (flag === '--eval-workers') opts.evalWorkers = Math.max(1, Number.parseInt(val, 10) || 4)
    else if (flag === '--python') opts.pythonBin = val
    else if (flag === '--verify-cmd') opts.verifyCmd = val
    else throw new Error(`Unknown option: ${flag}`)
  }
  if (!opts.dataset) throw new Error('--dataset is required (path to SWE-bench JSONL or JSON)')
  if (!opts.output) throw new Error('--output is required (directory for the manifest and run artifacts)')
  validateScoreArgs(opts, seen)
  opts.mode = generationMode(opts)
  if (opts.planOnly && opts.evaluate) throw new Error('--plan-only cannot be combined with --evaluate')
  if (!opts.modelNameOrPath) {
    opts.modelNameOrPath = opts.model ? `gugo/${opts.model}` : 'gugo/default'
  }
  return opts
}

export function buildSweBenchPrompt(instance, { fileToolsOnly = false, omitDatasetHints = false } = {}) {
  const sections = [
    `You are resolving SWE-bench instance \`${instance.instance_id}\` in repository \`${instance.repo}\` checked out at base commit \`${instance.base_commit}\`.`,
    '',
    '## Problem Statement',
    instance.problem_statement,
  ]
  if (omitDatasetHints !== true && instance.hints_text && instance.hints_text.trim()) {
    sections.push('', '## Hints', instance.hints_text.trim())
  }
  sections.push(
    '',
    '## Instructions',
    ...(fileToolsOnly ? [
      '1. Use only file tools. Read the relevant source and existing tests before editing; do not run commands.',
      // Keep the protected-tests clause distinct so intent routing does not treat the whole turn as read-only.
      '2. Implement the minimal fix directly in the working tree. Do not edit tests. Do not add temporary files.',
      '3. The benchmark host handles project tests separately. Do not claim that you ran tests.',
      '4. Do not commit the changes.',
    ] : [
      '1. Explore the repository and reproduce the issue locally before editing.',
      '2. Implement the minimal, clean fix directly in the repository working tree.',
      '3. Run the relevant unit tests to verify your fix and ensure no regressions.',
      '4. Do NOT commit your changes (leave a clean `git diff HEAD` in the working tree) and do NOT leave temporary debug files behind.',
    ]),
  )
  return sections.join('\n')
}

// This covers the task text supplied by this adapter, not later runtime or wire messages.
function prepareGenerationPrompts(instances, { fileToolsOnly, omitDatasetHints, expectedGenerationPromptsSha256 = '' }) {
  if (expectedGenerationPromptsSha256 !== '' && !isSha256(expectedGenerationPromptsSha256)) {
    throw new Error('--expected-generation-prompts-sha256 requires a 64-digit hexadecimal SHA-256')
  }
  const prompts = new Map()
  const entries = instances.map(instance => {
    const prompt = buildSweBenchPrompt(instance, { fileToolsOnly, omitDatasetHints })
    prompts.set(instance.instance_id, prompt)
    return { instanceId: instance.instance_id, sha256: sha256(prompt) }
  })
  const digest = sha256(JSON.stringify([GENERATION_PROMPT_FORMAT, entries.map(row => [row.instanceId, row.sha256])]))
  const expected = expectedGenerationPromptsSha256 ? expectedGenerationPromptsSha256.toLowerCase() : null
  if (expected !== null && expected !== digest) {
    throw Object.assign(new Error('SWE-bench initial generation prompts do not match the pinned SHA-256; no new model request authorized'), {
      code: 'SWE_GENERATION_PROMPTS_MISMATCH',
    })
  }
  return { prompts, evidence: { format: GENERATION_PROMPT_FORMAT, coverage: 'initial_adapter_prompt_only',
    sha256: digest, expectedSha256: expected, instances: entries } }
}

export async function runSweBenchSuite({
  dataset,
  datasetName = 'SWE-bench/SWE-bench_Verified',
  datasetVersion = 'verified',
  output,
  subsetSize,
  subsetSeed = 'gugo-swebench-verified-100-v1',
  expectedContentSha256 = '',
  expectedScoringDatasetSha256 = '',
  expectedGenerationPromptsSha256 = '',
  expectedCleanHarnessCommit = '',
  reposCache = '',
  localRepos = {},
  provider = '',
  model = '',
  modelNameOrPath = '',
  mode,
  fileToolsOnly = false,
  omitDatasetHints = false,
  loopPolicy = 'light',
  timeoutMs = DEFAULT_SWE_TIMEOUT_MS,
  pricing = null,
  scope = 'third_party_public',
  evaluate = false,
  evalWorkers = 4,
  pythonBin = 'python',
  keep = false,
  verifyCmd = '',
  nodeExecutable = process.execPath,
  executor = null,
  runHarness = spawnCaptured,
} = {}) {
  requireSweTimeoutMs(timeoutMs)
  const approvalMode = generationMode({ mode, fileToolsOnly, verifyCmd })
  const expectedHarness = normalizeHarnessExpectation(expectedCleanHarnessCommit)
  const harnessRoot = resolveRepoRoot()
  const harnessBefore = await observeHarnessCheckout(harnessRoot)
  requireExpectedHarness(harnessBefore, expectedHarness)
  const harnessCommit = harnessBefore.baseCommit?.slice(0, 7) ?? getGitHeadCommit(harnessRoot)
  let harnessGateBlocked = false
  const { selection, manifest, scoringDataset } = await planSweBenchSuite({ dataset, datasetName, datasetVersion, subsetSize, subsetSeed,
    expectedContentSha256, expectedScoringDatasetSha256 })
  const { prompts, evidence: generationPrompts } = prepareGenerationPrompts(selection.instances, {
    fileToolsOnly, omitDatasetHints, expectedGenerationPromptsSha256,
  })
  const selectedIds = manifest.instanceIds
  const reportScope = scope === 'third_party_public' && (fileToolsOnly || selectedIds.length < manifest.totalSourceInstances)
    ? 'third_party_pilot' : scope
  const resolvedModelTag = modelNameOrPath || (model ? `gugo/${model}` : 'gugo/default')
  if (evaluate && !isPredictionModelTag(resolvedModelTag, 'jsonl')) {
    throw new Error('SWE-bench predictions require one consistent model tag with no URL or parent-path segments')
  }

  const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-swebench-run-'))
  const predictions = []
  const instanceReports = []
  let watchdogInstanceId = null

  try {
    for (const instance of selection.instances) {
      const safeId = instance.instance_id.replace(/[^A-Za-z0-9._-]/g, '_')
      const workspace = path.join(runRoot, safeId, 'repo')
      const dataDir = path.join(runRoot, safeId, 'data')

      let modelPatch = ''
      let checkoutError = null
      let turn = null
      let localVerifyPassed = null
      let localVerifyPatchChanged = false
      let fileScope = fileToolsOnly ? observeFileScope(null) : null

      try {
        if (watchdogInstanceId) throw new Error('SWE-bench generation stopped after the parent watchdog; previous worktree is not proven quiescent')
        if (harnessGateBlocked) requireExpectedHarness(null, expectedHarness)
        await fs.mkdir(dataDir, { recursive: true })
        await checkoutSweBenchWorkspace(instance, workspace, { localRepos, reposCache })
        const prompt = prompts.get(instance.instance_id)
        if (expectedHarness) {
          const observed = await observeHarnessCheckout(harnessRoot)
          harnessGateBlocked = !matchesExpectedHarness(observed, expectedHarness)
          requireExpectedHarness(observed, expectedHarness)
        }
        turn = await runGugoHeadlessTask({
          prompt,
          workspace,
          dataDir,
          mode: approvalMode,
          ...(fileToolsOnly ? { allowedTools: FILE_ONLY_TOOLS, hostProjectTests: true } : {}),
          provider,
          model,
          timeoutMs,
          loopPolicy,
          nodeExecutable,
          executor,
        })
        // A killed parent process is not evidence that child worktree writers stopped.
        if (turn?.execution?.timedOut === true) watchdogInstanceId = instance.instance_id
        if (fileToolsOnly) fileScope = observeFileScope(turn)
        // The official submission has one row per task. Keep unquiesced, violating
        // or unbound attempts in the denominator with an empty prediction.
        const scopeAllowsPatch = !fileScope || (fileScope.bound && fileScope.outsideToolCalls === 0 && fileScope.outsideToolLifecycleEvents === 0)
        if (!watchdogInstanceId && scopeAllowsPatch) {
          modelPatch = await extractCleanGitDiff(workspace, { baseCommit: instance.base_commit })
        }
        if (!watchdogInstanceId && verifyCmd) {
          localVerifyPassed = false
          const env = await localVerifierEnvironment(dataDir)
          const v = await spawnCaptured(verifyCmd, [], { cwd: workspace, env, shell: true, timeoutMs: 120_000 })
          if (v.code === 0 && !v.timedOut) {
            // Keep the original prediction. A changed Git-visible patch after
            // verification cannot earn a pass for those original bytes.
            const verifiedPatch = await extractCleanGitDiff(workspace, { baseCommit: instance.base_commit })
            localVerifyPatchChanged = verifiedPatch !== modelPatch
            localVerifyPassed = !localVerifyPatchChanged
          }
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
        patchApplicable: hasPatch, // export returns no nonempty patch unless Git accepts it against the base
        patchBytes: Buffer.byteLength(modelPatch, 'utf8'),
        evaluatedByHarness: false,
        localVerifyPassed,
        ...(localVerifyPatchChanged ? { localVerifyPatchChanged } : {}),
        passed,
        ...(watchdogInstanceId === instance.instance_id ? { patchUnavailableReason: 'parent_watchdog_workspace_unquiesced' } : {}),
        ...(fileScope ? { generationToolScope: fileScope } : {}),
        ...(checkoutError ? { error: checkoutError } : {}),
        runs: [{ attempt: 1, passed, telemetry }],
      })
    }

    // Sample before writing artifacts: reports themselves can be Git-visible.
    const harnessAfter = await observeHarnessCheckout(harnessRoot)
    const sameCleanCommitAtBothObservations = harnessBefore.state === 'clean'
      && matchesExpectedHarness(harnessAfter, harnessBefore.baseCommit)
    const lockSatisfiedAtObservations = expectedHarness === null ? null
      : !harnessGateBlocked && sameCleanCommitAtBothObservations && matchesExpectedHarness(harnessAfter, expectedHarness)
    const harnessCheckout = { expectedCleanCommit: expectedHarness, before: harnessBefore, after: harnessAfter,
      generationBlocked: harnessGateBlocked, sameCleanCommitAtBothObservations, lockSatisfiedAtObservations,
      exactRuntimeIdentityProven: false }
    await fs.mkdir(output, { recursive: true })
    const predictionsPath = path.join(output, 'predictions.jsonl')
    const jsonlBody = predictions.map(formatPredictionJsonlLine).join('\n') + '\n'
    await fs.writeFile(predictionsPath, jsonlBody, 'utf8')

    // An unquiesced worker or a violated source lock cannot yield a newly
    // scored comparison. Keep prior candidates and local outcomes without reruns.
    const official = evaluate && !watchdogInstanceId && lockSatisfiedAtObservations !== false ? await evaluateGeneratedSweBenchRun({
      output, scoringDataset, predictions, selectedIds, pythonBin, evalWorkers, timeoutMs, runHarness,
    }) : null

    await writeSubsetManifest(output, manifest)

    const report = aggregateBenchmarkRuns({
      benchmark: 'SWE-bench Verified Adapter',
      adapterVersion: ADAPTER_VERSION,
      scope: reportScope,
      datasetName,
      datasetVersion,
      subsetPolicy: selection.subsetPolicy,
      subsetFingerprint: selection.subsetFingerprint,
      provider,
      model,
      repeat: 1,
      harnessCommit,
      environment: { modelNameOrPath: resolvedModelTag, instanceContentSha256: manifest.instanceContentSha256,
        scoringDatasetSha256: manifest.scoringDatasetSha256, workspaceHistory: 'pinned_ancestors_only', loopPolicy, approvalMode, timeoutMs,
        harnessCheckout, generationPrompts, generationDatasetHints: generationDatasetHintsPolicy(omitDatasetHints),
        ...(watchdogInstanceId ? { watchdogInstanceId, retainedRunRoot: runRoot } : {}),
        ...(verifyCmd ? { localVerifierEnvironment: LOCAL_VERIFIER_ENV_POLICY } : {}),
        ...(fileToolsOnly ? { generationToolScope: requestedFileScope() } : {}) },
      official,
      pricing,
      instances: instanceReports,
    })

    await fs.writeFile(path.join(output, 'summary.json'), JSON.stringify(report, null, 2), 'utf8')
    const checkoutNote = `\n\nHarness checkout (Git-visible only): ${harnessBefore.state} before generation, ${harnessAfter.state} after generation. The base commit does not attest the loaded runtime.\n`
    await fs.writeFile(path.join(output, 'README.md'), renderBenchmarkMarkdown(report) + checkoutNote, 'utf8')
    return { report, predictionsPath, predictions }
  } finally {
    if (!keep && !watchdogInstanceId) {
      await fs.rm(runRoot, { recursive: true, force: true }).catch(() => {})
    }
  }
}

async function main(opts) {
  if (opts.scoreOnly) {
    const result = await scoreExistingSweBenchRun(opts)
    console.log(JSON.stringify(result, null, 2))
    if (!opts.planOnly && !result.officialHarnessEvaluated) process.exitCode = 1
    return
  }
  if (opts.planOnly) {
    const expected = normalizeHarnessExpectation(opts.expectedCleanHarnessCommit)
    const harnessCheckout = await observeHarnessCheckout()
    requireExpectedHarness(harnessCheckout, expected)
    const { manifest, selection } = await planSweBenchSuite(opts)
    const { evidence: generationPrompts } = prepareGenerationPrompts(selection.instances, opts)
    await writeSubsetManifest(opts.output, manifest)
    console.log(JSON.stringify({ planOnly: true, modelRequests: 0, ...manifest,
      harnessCheckout, expectedCleanHarnessCommit: expected, generationPrompts,
      generationDatasetHints: generationDatasetHintsPolicy(opts.omitDatasetHints), generationTimeoutMs: opts.timeoutMs,
      ...(opts.fileToolsOnly ? { scope: 'third_party_pilot', approvalMode: opts.mode, generationToolScope: requestedFileScope() } : {}),
    }, null, 2))
    return
  }
  const { report, predictionsPath } = await runSweBenchSuite(opts)
  console.log(JSON.stringify({
    benchmark: report.benchmark,
    scope: report.provenance.scope,
    subsetPolicy: report.provenance.subsetPolicy,
    subsetFingerprint: report.provenance.subsetFingerprint,
    harnessCheckout: report.provenance.harnessCheckout,
    generationDatasetHints: report.provenance.generationDatasetHints,
    generationTimeoutMs: report.provenance.timeoutMs,
    generationPrompts: report.provenance.generationPrompts,
    ...(report.provenance.watchdogInstanceId ? { watchdogInstanceId: report.provenance.watchdogInstanceId,
      retainedRunRoot: report.provenance.retainedRunRoot } : {}),
    predictionsPath,
    patchGenerated: `${report.instances.filter((item) => item.hasPatch).length}/${report.instances.length}`,
    adapterPassed: `${report.metrics.resolvedInstances}/${report.metrics.totalInstances}`,
    officialHarnessEvaluated: report.provenance.officialHarnessEvaluated,
    officialResolveRate: report.official?.resolveRate ?? null,
    toolFailureRate: report.metrics.toolFailureRate,
    wireDrift: `${report.metrics.wirePrefixDriftCount}/${report.metrics.wireToolSchemaDriftCount}`,
    cacheHitRate: report.metrics.cacheHitRate,
    avgTtftMs: report.metrics.avgTtftMs,
  }, null, 2))
  if ((opts.evaluate && !report.provenance.officialHarnessEvaluated) || report.provenance.watchdogInstanceId
    || report.provenance.harnessCheckout.lockSatisfiedAtObservations === false) process.exitCode = 1
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) await main(parseArgs(process.argv.slice(2)))
