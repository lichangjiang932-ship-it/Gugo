import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { selectJobToolSpecs, SERVER_TOOL_SPECS } from '../server/services/toolLoopRuntime.js'
import { hasEffectiveReadOnlyBoundary } from '../server/services/chatToolSelection.js'
import { buildDocxArtifactBuffer } from '../server/services/docxArtifactFormat.js'
import { buildPptxArtifactBuffer } from '../server/services/pptxArtifactFormat.js'
import { buildXlsxArtifactBuffer } from '../server/services/xlsxArtifactFormat.js'
import {
  BENCHMARK_SCHEMA_VERSION,
  aggregateBenchmarkRuns,
  computePercentile,
  estimateCostUsd,
  extractGugoTurnTelemetry,
  renderBenchmarkMarkdown,
} from '../benchmarks/shared/benchmarkTelemetry.mjs'
import {
  discoverTerminalBenchTasks,
  runTerminalBenchSuite,
} from '../benchmarks/terminal-bench/run-terminal-bench.mjs'
import {
  formatPredictionJsonlLine,
  parseSweBenchDatasetText,
  selectStratifiedSubset,
  validatePredictionRecord,
} from '../benchmarks/swe-bench/datasetLoader.mjs'
import { buildSweBenchPrompt, checkoutSweBenchWorkspace, extractCleanGitDiff, observeHarnessCheckout, runSweBenchSuite, planSweBenchSuite } from '../benchmarks/swe-bench/run-swe-bench.mjs'
import { evaluateOfficeBenchRules } from '../benchmarks/office-bench/officeBenchEvaluator.mjs'
import {
  discoverOfficeBenchTasks,
  runOfficeBenchSuite,
} from '../benchmarks/office-bench/run-office-bench.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function gitPatchFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-swebench-patch-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  const clean = path.join(root, 'clean')
  await fs.mkdir(workspace)
  const git = (args, cwd = workspace) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
  git(['init'])
  git(['config', 'user.email', 'benchmark@example.invalid'])
  git(['config', 'user.name', 'Benchmark fixture'])
  git(['config', 'core.autocrlf', 'false'])
  await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const original = 1\n', 'utf8')
  git(['add', '.'])
  git(['commit', '-m', 'fixture baseline'])
  const baseCommit = git(['rev-parse', 'HEAD'])
  git(['clone', '--no-hardlinks', '--config', 'core.autocrlf=false', workspace, clean], root)
  return { workspace, clean, baseCommit, git }
}

function gitApplyToCleanFixture(cwd, patch) {
  const options = { cwd, input: patch, encoding: 'utf8', windowsHide: true }
  execFileSync('git', ['apply', '--check', '--cached', '-'], options)
  execFileSync('git', ['apply', '-'], options)
}

function makeMockTurnResult({ passed = true, promptTokens = 2000, cacheHitTokens = 1600, completionTokens = 300 } = {}) {
  const events = [
    { type: 'turn.started', createdAt: 1000, payload: { modelName: 'auto/gpt-6.1-sol', modelProviderId: 'magpie', approvalMode: 'bypass' } },
    { type: 'model.phase', createdAt: 1050, payload: { phase: 'started' } },
    { type: 'model.phase', createdAt: 1060, payload: { phase: 'wire_prepared', wireDiagnostics: { prefixChanged: false, toolsChanged: false } } },
    { type: 'tool.call', createdAt: 1450, payload: { name: 'edit_file' } },
    { type: 'tool.completed', createdAt: 1460, payload: { name: 'edit_file', ok: true } },
    { type: 'model.phase', createdAt: 1600, payload: { phase: 'completed' } },
    {
      type: passed ? 'turn.completed' : 'turn.completed',
      createdAt: 1700,
      payload: {
        text: 'Done.',
        turnModelUsage: { promptTokens, cacheHitTokens, completionTokens },
      },
    },
  ]
  const telemetry = extractGugoTurnTelemetry(events, { durationMs: 700, exitCode: 0, timedOut: false })
  return {
    completedCleanly: true,
    durationMs: 700,
    execution: { code: 0, stderr: '', stdout: '' },
    events,
    terminal: events.at(-1),
    telemetry,
  }
}

test('coding-turn tool surface stays slim (<=14 guided tools, <=8.2 KB) with redundant tools deferred', () => {
  const specs = SERVER_TOOL_SPECS.filter((item) => item?.function?.name !== 'read_skill_resource')
  const guided = selectJobToolSpecs({
    origin: 'chat',
    specs,
    prompt: 'Fix the failing unit test in src/parser.js and run npm test to verify.',
    userPrompt: 'Fix the failing unit test in src/parser.js and run npm test to verify.',
    loopPolicyMode: 'guided',
  })
  const guidedBytes = Buffer.byteLength(JSON.stringify(guided), 'utf8')
  const guidedNames = guided.map((item) => item.function.name)
  assert.ok(guided.length <= 14, `expected <= 14 guided coding tools, got ${guided.length}: ${guidedNames.join(', ')}`)
  assert.ok(guidedBytes <= 8200, `expected <= 8200 B guided coding schemas, got ${guidedBytes} B`)
  assert.equal(guidedNames.includes('run_command'), false, 'redundant run_command must stay deferred')
  assert.equal(guidedNames.includes('set_deliverables'), false, 'set_deliverables must stay deferred on pure coding turns')

  const light = selectJobToolSpecs({
    origin: 'chat',
    specs,
    prompt: 'Fix the failing unit test in src/parser.js and run npm test to verify.',
    userPrompt: 'Fix the failing unit test in src/parser.js and run npm test to verify.',
    loopPolicyMode: 'light',
  })
  const lightBytes = Buffer.byteLength(JSON.stringify(light), 'utf8')
  assert.ok(light.length <= 18, `expected <= 18 light coding tools, got ${light.length}`)
  assert.ok(lightBytes <= 10500, `expected <= 10500 B light coding schemas, got ${lightBytes} B`)
})

test('shared benchmark telemetry enforces provenance separation and computes reliability/cost/latency', () => {
  assert.throws(() => aggregateBenchmarkRuns({ scope: 'internal_eval' }), /Invalid benchmark provenance scope/)

  const turnA = makeMockTurnResult({ promptTokens: 4000, cacheHitTokens: 3200, completionTokens: 500 })
  const turnB = makeMockTurnResult({ promptTokens: 2000, cacheHitTokens: 1000, completionTokens: 250 })
  const report = aggregateBenchmarkRuns({
    benchmark: 'Unit Telemetry Check',
    scope: 'adapter_conformance_fixture',
    datasetName: 'unit-fixtures',
    provider: 'magpie',
    model: 'auto/gpt-6.1-sol',
    pricing: { inputPerMillion: 2.0, cachedInputPerMillion: 0.5, outputPerMillion: 8.0 },
    instances: [
      { instanceId: 'case-1', runs: [{ attempt: 1, passed: true, telemetry: turnA.telemetry }] },
      { instanceId: 'case-2', runs: [{ attempt: 1, passed: false, telemetry: { ...turnB.telemetry, falseCompletion: true } }] },
    ],
  })

  assert.equal(report.schemaVersion, BENCHMARK_SCHEMA_VERSION)
  assert.equal(report.provenance.isOfficialLeaderboardScore, false)
  assert.equal(report.metrics.resolvedInstances, 1)
  assert.equal(report.metrics.totalInstances, 2)
  assert.equal(report.metrics.falseCompletionCount, 1)
  assert.equal(report.metrics.falseCompletionRate, 0.5)
  assert.equal(report.metrics.cacheHitRate, 0.7)
  assert.equal(report.metrics.avgTtftMs, 400)
  assert.equal(computePercentile([100, 200, 300, 900], 95), 900)
  assert.ok(report.metrics.totalEstimatedCostUsd > 0)
  assert.equal(estimateCostUsd({ promptTokens: 1000, completionTokens: 100 }, null), null)

  const md = renderBenchmarkMarkdown(report)
  assert.match(md, /ADAPTER CONFORMANCE FIXTURE \(NOT A LEADERBOARD SCORE\)/)
  assert.match(md, /Adapter false-completion signal.*1 \/ 2/)
  assert.match(md, /KV Cache Hit Rate/)
})

test('Terminal-Bench Python Harbor and TmuxSession adapters run end-to-end under real Python', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-tb-py-test-'))
  try {
    const script = [
      'import asyncio, json, sys, types',
      'from pathlib import Path',
      `sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'benchmarks', 'terminal-bench'))})`,
      'import gugo_harbor_agent as mod',
      'sample_jsonl = "\\n".join([',
      '  json.dumps({"type":"turn.started","createdAt":1000,"payload":{"modelName":"auto/gpt-6.1-sol","modelProviderId":"magpie"}}),',
      '  json.dumps({"type":"model.phase","createdAt":1010,"payload":{"phase":"started"}}),',
      '  json.dumps({"type":"model.phase","createdAt":1020,"payload":{"phase":"wire_prepared","wireDiagnostics":{"prefixChanged":False,"toolsChanged":False}}}),',
      '  json.dumps({"type":"tool.call","createdAt":1210,"payload":{"name":"bash_exec"}}),',
      '  json.dumps({"type":"tool.completed","createdAt":1250,"payload":{"name":"bash_exec","ok":True}}),',
      '  json.dumps({"type":"model.phase","createdAt":1300,"payload":{"phase":"completed"}}),',
      '  json.dumps({"type":"turn.completed","createdAt":1400,"payload":{"text":"ok","turnModelUsage":{"promptTokens":1500,"cacheHitTokens":1200,"completionTokens":200}}}),',
      '])',
      'class FakeEnv:',
      '  def __init__(self): self.commands = []',
      '  async def exec(self, cmd):',
      '    self.commands.append(cmd)',
      '    return types.SimpleNamespace(stdout=sample_jsonl, stderr="", return_code=0)',
      'ctx = types.SimpleNamespace(n_input_tokens=0, n_cache_tokens=0, n_output_tokens=0, metadata={})',
      `logs_dir = Path(${JSON.stringify(path.join(tempDir, 'harbor-logs'))})`,
      'agent = mod.GugoHarborAgent(logs_dir=logs_dir, model_name="magpie:auto/gpt-6.1-sol")',
      'env = FakeEnv()',
      'class MissingCli:',
      '  async def exec(self, cmd): return types.SimpleNamespace(return_code=127)',
      'try: asyncio.run(agent.setup(MissingCli()))',
      'except RuntimeError as error: assert "gugo" in str(error)',
      'else: raise AssertionError("missing CLI passed Harbor setup")',
      'asyncio.run(agent.setup(env))',
      'assert env.commands == ["command -v gugo"]',
      'asyncio.run(agent.run("fix failing test", env, ctx))',
      'assert ctx.n_input_tokens == 1500',
      'assert ctx.n_cache_tokens == 1200',
      'assert ctx.n_output_tokens == 200',
      'assert ctx.metadata["gugo_telemetry"]["wire_prefix_changes"] == 0',
      'assert (logs_dir / "gugo_telemetry.json").exists()',
      'class FakeTmux:',
      '  def __init__(self): self.sent = []; self.step = 0',
      '  def send_keys(self, keys, block=True): self.sent.append(keys); self.step += 1',
      '  def capture_pane(self):',
      '    if self.step == 1:',
      '      cmd = self.sent[0][0]',
      '      marker = cmd.split("__GUGO_TB_DONE_")[1].split("__")[0]',
      '      return f"__GUGO_TB_DONE_{marker}__:0\\n"',
      '    return sample_jsonl',
      'tb_agent = mod.GugoTerminalBenchAgent(model_name="magpie:auto/gpt-6.1-sol")',
      `tb_logs = Path(${JSON.stringify(path.join(tempDir, 'tmux-logs'))})`,
      'res = tb_agent.perform_task("fix failing test", FakeTmux(), logging_dir=tb_logs)',
      'assert res.total_input_tokens == 1500',
      'assert res.total_output_tokens == 200',
      'assert res.failure_mode == "none"',
      'assert (tb_logs / "gugo_telemetry.json").exists()',
      'print("PYTHON_HARBOR_AND_TMUX_OK")',
    ].join('\n')
    const out = execFileSync('python', ['-c', script], { encoding: 'utf8', windowsHide: true })
    assert.match(out, /PYTHON_HARBOR_AND_TMUX_OK/)
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
})

test('Terminal-Bench verifiers receive a private profile without ambient variables', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-tb-env-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const task = path.join(root, 'env')
  await fs.mkdir(path.join(task, 'tests'), { recursive: true })
  await fs.writeFile(path.join(task, 'instruction.md'), 'Check the attempt environment')
  await fs.writeFile(path.join(task, 'tests', 'verify.mjs'), [
    "import assert from 'node:assert/strict'",
    "import { basename, dirname } from 'node:path'",
    "assert.equal(process.env.GUGO_BENCH_TEST_MARKER, undefined)",
    "assert.match(basename(dirname(process.env.HOME)), /^verifier-profile-/)",
    "assert.equal(dirname(process.env.HOME), dirname(process.env.TMPDIR))",
  ].join('\n'))
  const previous = process.env.GUGO_BENCH_TEST_MARKER
  process.env.GUGO_BENCH_TEST_MARKER = 'fixture'
  t.after(() => {
    if (previous === undefined) delete process.env.GUGO_BENCH_TEST_MARKER
    else process.env.GUGO_BENCH_TEST_MARKER = previous
  })
  const report = await runTerminalBenchSuite({ tasksDir: root, executor: async () => makeMockTurnResult() })
  assert.equal(report.metrics.resolvedInstances, 1)
})

test('Terminal-Bench Node runner discovers conformance fixtures, verifies workspace, and flags false completions', async () => {
  const fixturesDir = path.join(REPO_ROOT, 'benchmarks', 'terminal-bench', 'fixtures')
  const tasks = await discoverTerminalBenchTasks(fixturesDir)
  assert.equal(tasks.length, 2)
  assert.deepEqual(tasks.map((t) => t.id), ['tb-conformance-env-patch', 'tb-conformance-log-triage'])

  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-tb-out-'))
  try {
    // Deliberately leave workspaces unfixed while claiming turn.completed -> verifier MUST catch falseCompletion!
    const report = await runTerminalBenchSuite({
      tasksDir: fixturesDir,
      output: outDir,
      provider: 'mock',
      model: 'mock-model',
      executor: async () => makeMockTurnResult(),
    })
    assert.equal(report.provenance.scope, 'adapter_conformance_fixture')
    assert.equal(report.metrics.resolvedInstances, 0)
    assert.equal(report.metrics.falseCompletionCount, 2)
    assert.equal(report.metrics.falseCompletionRate, 1)
    assert.ok(await fs.stat(path.join(outDir, 'harbor_trials.json')).then((s) => s.isFile()))
    assert.ok(await fs.stat(path.join(outDir, 'summary.json')).then((s) => s.isFile()))
  } finally {
    await fs.rm(outDir, { recursive: true, force: true })
  }
})

test('Terminal-Bench fingerprints distinguish equal-length instructions, workspace bytes and verifier content', async t => {
  const tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-terminal-inputs-'))
  t.after(() => fs.rm(tasksDir, { recursive: true, force: true }))
  const task = path.join(tasksDir, 'one')
  const instruction = path.join(task, 'instruction.md')
  const input = path.join(task, 'workspace', 'input.bin')
  const verifier = path.join(task, 'tests', 'verify.mjs')
  await fs.mkdir(path.dirname(input), { recursive: true })
  await fs.mkdir(path.dirname(verifier))
  await fs.writeFile(instruction, '修复甲')
  await fs.writeFile(input, Buffer.from([0xff]))
  await fs.writeFile(verifier, '// A')
  async function fingerprint() {
    const report = await runTerminalBenchSuite({ tasksDir, executor: async () => makeMockTurnResult() })
    return report.provenance.subsetFingerprint
  }
  const initial = await fingerprint()
  assert.match(initial, /^[a-f0-9]{64}$/u)
  assert.equal(await fingerprint(), initial)
  await fs.writeFile(instruction, '修复乙')
  const edited = await fingerprint()
  assert.notEqual(edited, initial)
  await fs.writeFile(input, Buffer.from([0xfe]))
  const changedInput = await fingerprint()
  assert.notEqual(changedInput, edited)
  await fs.writeFile(verifier, '// B')
  assert.notEqual(await fingerprint(), changedInput)
})

test('OfficeBench fingerprints selected inputs and labels limited public runs as pilots', async t => {
  const tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-office-inputs-'))
  t.after(() => fs.rm(tasksDir, { recursive: true, force: true }))
  const subtasks = path.join(tasksDir, 'office', 'subtasks')
  const input = path.join(tasksDir, 'office', 'testbed', 'nested', 'data.txt')
  await fs.mkdir(subtasks, { recursive: true })
  await fs.mkdir(path.dirname(input), { recursive: true })
  await fs.writeFile(input, 'abc')
  const selected = path.join(subtasks, '1.json')
  const other = path.join(subtasks, '2.json')
  const rule = { function: 'evaluate_file_exist', file: 'a.txt' }
  await fs.writeFile(selected, JSON.stringify({ task: 'write A', evaluation: [rule] }))
  await fs.writeFile(other, JSON.stringify({ task: 'other' }))
  async function run(limit = 1, scope = 'third_party_public') {
    const report = await runOfficeBenchSuite({ tasksDir, limit, scope, executor: async () => makeMockTurnResult() })
    return report.provenance
  }
  const pilot = await run()
  assert.equal(pilot.scope, 'third_party_pilot')
  assert.equal(pilot.subsetPolicy, 'first_1')
  assert.equal((await run(0)).scope, 'third_party_public')
  assert.equal((await run(1, 'adapter_conformance_fixture')).scope, 'adapter_conformance_fixture')
  await fs.writeFile(other, JSON.stringify({ task: 'unselected' }))
  await fs.writeFile(selected, JSON.stringify({ evaluation: [rule], task: 'write A' }))
  assert.equal((await run()).subsetFingerprint, pilot.subsetFingerprint)
  await fs.writeFile(selected, JSON.stringify({ evaluation: [rule], task: 'write B' }))
  const edited = await run()
  assert.notEqual(edited.subsetFingerprint, pilot.subsetFingerprint)
  rule.file = 'b.txt'
  await fs.writeFile(selected, JSON.stringify({ evaluation: [rule], task: 'write B' }))
  const changedRule = await run()
  assert.notEqual(changedRule.subsetFingerprint, edited.subsetFingerprint)
  await fs.writeFile(input, 'xyz')
  assert.notEqual((await run()).subsetFingerprint, changedRule.subsetFingerprint)
})

test('SWE opt-in omits only supplemental dataset hints in both generation modes', () => {
  const instance = { instance_id: 'fixture__repo-one', repo: 'fixture/repo', base_commit: 'a'.repeat(40),
    problem_statement: 'Retain the original problem and instructions.', hints_text: 'Fixture supplemental hint.' }
  for (const fileToolsOnly of [false, true]) {
    const original = buildSweBenchPrompt(instance, { fileToolsOnly })
    assert.match(original, /## Hints\nFixture supplemental hint\./u)
    const actual = buildSweBenchPrompt(instance, { fileToolsOnly, omitDatasetHints: true })
    assert.equal(actual, original.replace('\n\n## Hints\nFixture supplemental hint.', ''))
    assert.equal(instance.hints_text, 'Fixture supplemental hint.')
  }
})

test('SWE file-only instructions do not turn a source edit into a read-only request', () => {
  const instance = { instance_id: 'fixture__native-file-scope', repo: 'fixture/native-file-scope', base_commit: 'a'.repeat(40),
    problem_statement: 'Update fixture.mjs so the exported limit is 2. Preserve all unrelated files.' }
  const prompt = buildSweBenchPrompt(instance, { fileToolsOnly: true })
  assert.equal(hasEffectiveReadOnlyBoundary(prompt), false, 'the scoped test restriction must not block source edits')
  assert.match(prompt, /Do not edit tests\./u)
  assert.match(prompt, /Do not add temporary files\./u)
  assert.match(prompt, /do not run commands\./u)
  const readOnly = buildSweBenchPrompt({ ...instance,
    problem_statement: `${instance.problem_statement} Do not modify any files.` }, { fileToolsOnly: true })
  assert.equal(hasEffectiveReadOnlyBoundary(readOnly), true)
})

test('SWE planning pins full base commits and task content without running attempts', async (t) => {
  const { baseCommit, workspace } = await gitPatchFixture(t)
  const rows = ['one', 'two'].map((suffix) => ({
    instance_id: `fixture__repo-${suffix}`, repo: 'fixture/repo', base_commit: baseCommit,
    problem_statement: `Fix fixture ${suffix}.`, test_patch: 'held-out test fixture', hints_text: 'Fixture generation hint.',
  }))
  const first = await planSweBenchSuite({ dataset: rows, subsetSize: 0 })
  const reordered = await planSweBenchSuite({ dataset: [...rows].reverse(), subsetSize: 0 })
  const changed = await planSweBenchSuite({ dataset: [rows[0], { ...rows[1], problem_statement: 'Different problem under the same ID.' }], subsetSize: 0 })
  assert.equal(first.manifest.selectedCount, 2)
  assert.deepEqual(first.manifest.instanceIds, rows.map(row => row.instance_id))
  assert.equal(first.manifest.instanceContentSha256, reordered.manifest.instanceContentSha256)
  assert.equal(first.manifest.subsetFingerprint, changed.manifest.subsetFingerprint)
  assert.notEqual(first.manifest.instanceContentSha256, changed.manifest.instanceContentSha256)
  assert.doesNotMatch(JSON.stringify(first.manifest), /Fix fixture|held-out test fixture/u)
  await assert.rejects(planSweBenchSuite({ dataset: [rows[0], rows[0]], subsetSize: 0 }), /duplicate/u)
  for (const subsetSize of ['two', 1.5, -1, 200]) {
    await assert.rejects(planSweBenchSuite({ dataset: rows, subsetSize }), /subset size/u)
  }
  await assert.rejects(planSweBenchSuite({ dataset: [{ ...rows[0], base_commit: 'main' }], subsetSize: 0 }), /base.commit/u)
  await assert.rejects(runSweBenchSuite({ dataset: rows, subsetSize: 0, expectedContentSha256: '0'.repeat(64),
    executor: () => assert.fail('mismatched cohort must stop before an attempt') }), /pinned SHA-256/u)
  const datasetFile = path.join(workspace, 'dataset.json')
  const output = path.join(workspace, 'plan')
  await fs.writeFile(datasetFile, JSON.stringify(rows), 'utf8')
  const entry = path.join(REPO_ROOT, 'benchmarks', 'swe-bench', 'run-swe-bench.mjs')
  const cliOptions = { cwd: workspace, encoding: 'utf8', windowsHide: true }
  const cliPlan = [entry, '--plan-only', '--dataset', datasetFile, '--subset-size', '0', '--output', output]
  const plan = JSON.parse(execFileSync(process.execPath, cliPlan, cliOptions))
  const omitted = JSON.parse(execFileSync(process.execPath, [...cliPlan, '--omit-dataset-hints', '--timeout-ms', '180000'], cliOptions))
  assert.equal(plan.modelRequests, 0)
  assert.equal(omitted.modelRequests, 0)
  assert.equal(plan.generationTimeoutMs, 1_200_000)
  assert.equal(omitted.generationTimeoutMs, 180_000)
  assert.equal(plan.generationDatasetHints, 'included_when_present')
  assert.equal(omitted.generationDatasetHints, 'omitted')
  assert.equal(omitted.scoringDatasetSha256, plan.scoringDatasetSha256)
  assert.equal(omitted.instanceContentSha256, plan.instanceContentSha256)
  assert.equal(omitted.generationPrompts.coverage, 'initial_adapter_prompt_only')
  assert.match(omitted.generationPrompts.sha256, /^[a-f0-9]{64}$/u)
  assert.notEqual(omitted.generationPrompts.sha256, plan.generationPrompts.sha256)
  assert.deepEqual(omitted.generationPrompts.instances.map(row => row.instanceId), first.manifest.instanceIds)
  assert.doesNotMatch(JSON.stringify(omitted.generationPrompts), /Fix fixture|Fixture generation hint/u)
  const scoreOnly = spawnSync(process.execPath, [entry, '--score-only', '--plan-only', '--dataset', datasetFile,
    '--output', output, '--manifest', path.join(output, 'subset_manifest.json'),
    '--predictions', path.join(workspace, 'unused-predictions.jsonl'), '--omit-dataset-hints'], cliOptions)
  assert.equal(scoreOnly.status, 1)
  assert.match(scoreOnly.stderr, /--score-only cannot be combined with --omit-dataset-hints/u)
  assert.equal(plan.harnessCheckout.coverage, 'git_tracked_and_visible_untracked')
  assert.equal(plan.harnessCheckout.exactRuntimeIdentityProven, false)
  assert.equal(plan.expectedCleanHarnessCommit, null)
  assert.deepEqual(await fs.readdir(output), ['subset_manifest.json'])
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(output, 'subset_manifest.json'), 'utf8')), first.manifest)
})

test('SWE rejects malformed and unsafe deadline values without writing a plan', async t => {
  const { workspace, baseCommit } = await gitPatchFixture(t)
  const datasetFile = path.join(workspace, 'dataset.json')
  const output = path.join(workspace, 'invalid-deadline-plan')
  await fs.writeFile(datasetFile, JSON.stringify([{ instance_id: 'fixture__repo-one', repo: 'fixture/repo',
    base_commit: baseCommit, problem_statement: 'Update the fixture.' }]))
  const entry = path.join(REPO_ROOT, 'benchmarks', 'swe-bench', 'run-swe-bench.mjs')
  const args = [entry, '--plan-only', '--dataset', datasetFile, '--output', output, '--timeout-ms']
  for (const invalid of ['0', '180000ms', '180000.5', '-10000', '9999', '1073741824']) {
    const result = spawnSync(process.execPath, [...args, invalid], { cwd: workspace, encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 1, `timeout ${invalid} must not silently change the budget`)
    assert.match(result.stderr, /SWE_TIMEOUT_INVALID/u)
  }
  await assert.rejects(fs.stat(output), { code: 'ENOENT' })
  await assert.rejects(runSweBenchSuite({ output, dataset: [], timeoutMs: Infinity,
    executor: () => assert.fail('invalid budget must not reach an executor') }), { code: 'SWE_TIMEOUT_INVALID' })
})

test('SWE harness observation does not mistake a matching HEAD or hidden index paths for a clean checkout', async t => {
  const { workspace, baseCommit, git } = await gitPatchFixture(t)
  const clean = await observeHarnessCheckout(workspace)
  assert.equal(clean.state, 'clean')
  assert.equal(clean.baseCommit, baseCommit)
  assert.equal(clean.atomicSnapshot, false)
  const main = path.join(workspace, 'main.mjs')
  const initial = await fs.readFile(main)
  await fs.writeFile(main, 'export const modified = true\n')
  const dirty = await observeHarnessCheckout(workspace)
  assert.equal(dirty.baseCommit, baseCommit)
  assert.equal(dirty.state, 'dirty')
  assert(!JSON.stringify(dirty).includes('main.mjs'), 'do not expose local filenames as evidence')
  await fs.writeFile(main, initial)
  git(['update-index', '--assume-unchanged', 'main.mjs'])
  await fs.writeFile(main, 'export const hiddenModification = true\n')
  assert.equal(git(['status', '--porcelain=v1']), '')
  const hidden = await observeHarnessCheckout(workspace)
  assert.equal(hidden.baseCommit, baseCommit)
  assert.equal(hidden.state, 'unverified')
  assert.equal(hidden.reason, 'nonstandard_or_hidden_index_paths')
})

test('a pinned SWE harness commit mismatch refuses generation before loading tasks or calling a model', async () => {
  let modelCalls = 0
  await assert.rejects(runSweBenchSuite({ dataset: [], expectedCleanHarnessCommit: '0'.repeat(40),
    executor: () => { modelCalls += 1; assert.fail('unbound harness must not send a model request') },
  }), { code: 'SWE_HARNESS_CHECKOUT_MISMATCH' })
  assert.equal(modelCalls, 0)
})

async function loadSweAdapterFromFixture({ workspace, git }) {
  const entry = 'benchmarks/swe-bench/run-swe-bench.mjs'
  // Copy the entry and the module that binds its repo root. Forward pure
  // helpers so the fixture needs neither node_modules nor a full runtime copy.
  const localModules = [entry, 'benchmarks/shared/runGugoTask.mjs']
  const helperModules = [
    'benchmarks/shared/benchmarkTelemetry.mjs', 'benchmarks/shared/readEvidenceFile.mjs',
    'benchmarks/swe-bench/datasetLoader.mjs', 'benchmarks/swe-bench/evaluateOfficialRun.mjs',
    'benchmarks/swe-bench/sweBenchGit.mjs', 'benchmarks/swe-bench/scoreSweBenchRun.mjs',
    'scripts/gitChildEnvironment.mjs', 'server/utils/sensitiveEnv.js',
    'shared/existingFileEditScope.js', 'shared/turnToolAllowlist.js',
  ]
  await fs.writeFile(path.join(workspace, 'package.json'), '{"type":"module"}\n')
  for (const relative of [...localModules, ...helperModules]) {
    const source = path.join(REPO_ROOT, relative)
    const target = path.join(workspace, relative)
    await fs.mkdir(path.dirname(target), { recursive: true })
    if (localModules.includes(relative)) await fs.copyFile(source, target)
    else await fs.writeFile(target, `export * from ${JSON.stringify(pathToFileURL(source).href)}\n`)
  }
  git(['add', '.'])
  git(['commit', '-m', 'fixture adapter'])
  const entryPath = path.join(workspace, entry)
  return { entryPath, commit: git(['rev-parse', 'HEAD']), adapter: await import(pathToFileURL(entryPath).href) }
}

test('a locked SWE suite preserves the first candidate and stops generation and scoring after checkout drift', async t => {
  const origin = await gitPatchFixture(t)
  const harness = await gitPatchFixture(t)
  const { entryPath, commit, adapter } = await loadSweAdapterFromFixture(harness)
  const dataset = [1, 2].map(n => ({ instance_id: `fixture__project-000${n}`, repo: 'fixture/project',
    base_commit: origin.baseCommit, problem_statement: 'Update the exported value.' }))
  const output = path.join(path.dirname(harness.workspace), 'out')
  let attemptCount = 0
  let scorerCalls = 0
  const { report, predictions } = await adapter.runSweBenchSuite({
    dataset, output, localRepos: { 'fixture/project': origin.workspace },
    expectedCleanHarnessCommit: commit, evaluate: true,
    runHarness: () => { scorerCalls += 1; assert.fail('an unbound run must not score') },
    executor: async ({ workspace }) => {
      attemptCount += 1
      await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const original = 2\n')
      await fs.appendFile(entryPath, '\n// Simulate harness checkout drift between instances.\n')
      return makeMockTurnResult()
    },
  })
  assert.equal(attemptCount, 1)
  assert.equal(scorerCalls, 0)
  assert.match(predictions[0].model_patch, /\+export const original = 2/u)
  assert.equal(predictions[1].model_patch, '')
  assert.match(report.instances[1].error, /harness checkout is not the expected visibly clean commit/u)
  assert.equal(report.provenance.officialHarnessEvaluated, false)
  const proof = report.provenance.harnessCheckout
  assert.equal(proof.before.state, 'clean')
  assert.equal(proof.after.state, 'dirty')
  assert.equal(proof.after.baseCommit, commit)
  assert.equal(proof.generationBlocked, true)
  assert.equal(proof.lockSatisfiedAtObservations, false)
})

test('a pinned SWE generation prompt mismatch refuses the suite before checkout or model execution', async t => {
  const { workspace, baseCommit } = await gitPatchFixture(t)
  const output = path.join(path.dirname(workspace), 'rejected-prompt-run')
  let modelCalls = 0
  await assert.rejects(runSweBenchSuite({ output, expectedGenerationPromptsSha256: '0'.repeat(64),
    dataset: [{ instance_id: 'fixture__repo-one', repo: 'fixture/repo', base_commit: baseCommit, problem_statement: 'Update the fixture.' }],
    localRepos: { 'fixture/repo': workspace },
    executor: () => { modelCalls += 1; return makeMockTurnResult() },
  }), { code: 'SWE_GENERATION_PROMPTS_MISMATCH' })
  assert.equal(modelCalls, 0)
  await assert.rejects(fs.stat(output), { code: 'ENOENT' })
})

test('SWE withholds an outer-watchdog patch, verification and scoring without deleting its worktree', async t => {
  const origin = await gitPatchFixture(t)
  const output = path.join(path.dirname(origin.workspace), 'watchdog-results')
  const ids = ['fixture__repo-cli', 'fixture__repo-outer', 'fixture__repo-tail']
  const attempts = new Map()
  let runRoot, scorerCalls = 0
  t.after(() => runRoot ? fs.rm(runRoot, { recursive: true, force: true }) : undefined)
  const { report, predictions } = await runSweBenchSuite({ output, evaluate: true,
    dataset: ids.map(instance_id => ({ instance_id, repo: 'fixture/repo', base_commit: origin.baseCommit, problem_statement: 'Update the fixture.' })),
    localRepos: { 'fixture/repo': origin.workspace },
    verifyCmd: `"${process.execPath}" -e "require('node:fs').writeFileSync('verify.marker','fixture')"`,
    runHarness: () => { scorerCalls += 1; return { code: 0, stdout: '', stderr: '', timedOut: false } },
    executor: async ({ workspace }) => {
      const id = path.basename(path.dirname(workspace))
      attempts.set(id, workspace)
      runRoot = path.dirname(path.dirname(workspace))
      await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const original = 2\n')
      const timedOut = id === 'fixture__repo-outer'
      const deadlineSource = timedOut ? 'benchmark_watchdog' : 'gugo_cli_deadline'
      const mock = makeMockTurnResult()
      return { ...mock, completedCleanly: false, execution: { ...mock.execution, timedOut, code: timedOut ? null : 124 },
        telemetry: { ...mock.telemetry, timedOut, deadlineSource, terminalType: timedOut ? null : 'turn.cancelled' } }
    },
  })
  assert.match(predictions[0].model_patch, /\+export const original = 2/u, 'cooperative CLI cancellation still has a candidate')
  assert.equal(predictions[1].model_patch, '', 'the parent watchdog cannot establish a stable patch')
  assert.equal(predictions[2].model_patch, '')
  assert.deepEqual([...attempts.keys()], ids.slice(0, 2))
  assert.equal(scorerCalls, 0)
  assert.equal(report.provenance.officialHarnessEvaluated, false)
  assert.equal(report.provenance.retainedRunRoot, runRoot)
  assert.equal(report.instances[1].patchUnavailableReason, 'parent_watchdog_workspace_unquiesced')
  assert.equal(report.instances[1].localVerifyPassed, null)
  assert((await fs.stat(path.join(attempts.get(ids[0]), 'verify.marker'))).isFile())
  assert((await fs.stat(path.join(attempts.get(ids[1]), 'main.mjs'))).isFile())
  await assert.rejects(fs.stat(path.join(attempts.get(ids[1]), 'verify.marker')), { code: 'ENOENT' })
})

test('SWE does not treat verifier edits as a passing verification of the original prediction', async t => {
  const origin = await gitPatchFixture(t)
  const output = path.join(path.dirname(origin.workspace), 'mutating-verifier-results')
  let attemptWorkspace
  t.after(() => attemptWorkspace ? fs.rm(path.dirname(path.dirname(attemptWorkspace)), { recursive: true, force: true }) : undefined)
  const { report, predictions } = await runSweBenchSuite({ output, keep: true,
    dataset: [{ instance_id: 'fixture__repo-verifier', repo: 'fixture/repo', base_commit: origin.baseCommit, problem_statement: 'Update the fixture.' }],
    localRepos: { 'fixture/repo': origin.workspace },
    verifyCmd: `"${process.execPath}" -e "require('node:fs').writeFileSync('main.mjs','export const original = 3')"`,
    executor: async ({ workspace }) => {
      attemptWorkspace = workspace
      await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const original = 2\n')
      return makeMockTurnResult()
    },
  })
  assert.equal(await fs.readFile(path.join(attemptWorkspace, 'main.mjs'), 'utf8'), 'export const original = 3')
  assert.match(predictions[0].model_patch, /\+export const original = 2/u)
  assert.doesNotMatch(predictions[0].model_patch, /original = 3/u)
  assert.equal(report.instances[0].localVerifyPassed, false)
  assert.equal(report.instances[0].localVerifyPatchChanged, true)
  assert.equal(report.instances[0].passed, false)
  assert.equal(report.provenance.officialHarnessEvaluated, false)
})

test('SWE local verifier gets a private profile and no ambient model or custom credentials', async t => {
  const origin = await gitPatchFixture(t)
  const root = path.dirname(origin.workspace)
  const evidenceFile = path.join(root, 'verifier-environment.json')
  const markers = { MODEL_PROVIDER_SWE_VERIFY_FIXTURE_API_KEY: 'synthetic-model-marker', SWE_VERIFY_AMBIENT_FIXTURE: 'synthetic-custom-marker' }
  const previous = Object.fromEntries(Object.keys(markers).map(name => [name, process.env[name]]))
  Object.assign(process.env, markers)
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const script = [
    "const fs=require('node:fs'),path=require('node:path')",
    "const home=process.env.HOME || '.', temporary=process.env.TMPDIR || '.'",
    "const modelMarker=!!process.env.MODEL_PROVIDER_SWE_VERIFY_FIXTURE_API_KEY,ambientMarker=!!process.env.SWE_VERIFY_AMBIENT_FIXTURE",
    "const privateHome=path.basename(home)==='home' && path.basename(path.dirname(home)).startsWith('verifier-profile-') && home===process.env.USERPROFILE && home===process.env.APPDATA",
    "const privateTemp=path.basename(temporary)==='tmp' && path.dirname(temporary)===path.dirname(home) && temporary===process.env.TEMP",
    "fs.writeFileSync(process.argv[1],JSON.stringify({modelMarker,ambientMarker,privateHome,privateTemp,profileExists:fs.existsSync(home) && fs.existsSync(temporary),hasCommandPath:!!(process.env.PATH || process.env.Path)}))",
  ].join(';')
  const { report } = await runSweBenchSuite({ output: path.join(root, 'verifier-env-results'),
    dataset: [{ instance_id: 'fixture__repo-verifier-env', repo: 'fixture/repo', base_commit: origin.baseCommit, problem_statement: 'Update the fixture.' }],
    localRepos: { 'fixture/repo': origin.workspace },
    verifyCmd: `"${process.execPath}" -e "${script}" "${evidenceFile}"`,
    executor: async ({ workspace }) => {
      await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const original = 2\n')
      return makeMockTurnResult()
    },
  })
  const observed = JSON.parse(await fs.readFile(evidenceFile, 'utf8'))
  assert.deepEqual(observed, { modelMarker: false, ambientMarker: false, privateHome: true, privateTemp: true, profileExists: true, hasCommandPath: true })
  assert.equal(report.instances[0].localVerifyPassed, true)
  assert.equal(report.provenance.localVerifierEnvironment, 'os_allowlist_and_attempt_profile')
  assert.equal(process.env.MODEL_PROVIDER_SWE_VERIFY_FIXTURE_API_KEY, markers.MODEL_PROVIDER_SWE_VERIFY_FIXTURE_API_KEY)
})

test('SWE checkouts keep base ancestors but exclude later Git refs and objects from local sources and mirrors', async t => {
  const { workspace, baseCommit: parent, git } = await gitPatchFixture(t)
  const repo = 'fixture/project'
  const baseContent = 'export const original = 2\n'
  await fs.writeFile(path.join(workspace, 'main.mjs'), baseContent)
  git(['add', '.'])
  git(['commit', '-m', 'benchmark base'])
  const baseCommit = git(['rev-parse', 'HEAD'])
  const baseTree = git(['rev-parse', 'HEAD^{tree}'])
  await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const laterFix = 3\n')
  git(['add', '.'])
  git(['commit', '-m', 'unrelated later commit'])
  const laterCommit = git(['rev-parse', 'HEAD'])
  const laterBlob = git(['rev-parse', 'HEAD:main.mjs'])
  git(['tag', 'later-release'])
  const root = path.dirname(workspace)
  const reposCache = path.join(root, 'cache')
  const mirror = path.join(reposCache, 'fixture__project.git')
  await fs.mkdir(reposCache)
  git(['clone', '--mirror', workspace, mirror], root)
  const objectExists = (cwd, oid) => spawnSync('git', ['cat-file', '-e', oid], { cwd, windowsHide: true }).status === 0

  for (const [label, opts] of [['local', { localRepos: { [repo]: workspace } }], ['cached', { reposCache }]]) {
    const copied = await checkoutSweBenchWorkspace({ repo, base_commit: baseCommit }, path.join(root, label), opts)
    assert.equal(git(['rev-parse', 'HEAD'], copied), baseCommit)
    assert.equal(git(['rev-parse', 'HEAD^{tree}'], copied), baseTree)
    assert.equal(git(['rev-parse', 'HEAD^'], copied), parent)
    assert.deepEqual({ laterCommit: objectExists(copied, laterCommit), laterBlob: objectExists(copied, laterBlob),
      refs: git(['for-each-ref', '--format=%(refname)'], copied), remotes: git(['remote'], copied),
      status: git(['status', '--porcelain'], copied) }, { laterCommit: false, laterBlob: false, refs: '', remotes: '', status: '' }, label)
    assert.equal(await fs.readFile(path.join(copied, 'main.mjs'), 'utf8'), baseContent)
    await assert.rejects(fs.stat(path.join(copied, '.git', 'FETCH_HEAD')), { code: 'ENOENT' })
    await assert.rejects(fs.stat(path.join(copied, '.git', 'objects', 'info', 'alternates')), { code: 'ENOENT' })
    await fs.writeFile(path.join(copied, 'main.mjs'), 'export const candidate = 4\n')
    assert.match(await extractCleanGitDiff(copied, { baseCommit }), /\+export const candidate = 4/u)
  }
  assert.equal(git(['rev-parse', 'HEAD']), laterCommit)
  assert.equal(git(['rev-parse', 'refs/tags/later-release'], mirror), laterCommit)
})

test('SWE patch export preserves the original index and includes literal Unicode and binary files', async (t) => {
  const { workspace, clean, baseCommit, git } = await gitPatchFixture(t)
  const index = path.join(workspace, '.git', 'index')
  const unicodeFile = '新 helper.mjs'
  const binary = Buffer.from([0, 0x80, 0xff, 1])
  await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const original = 2\n', 'utf8')
  git(['add', 'main.mjs'])
  await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const original = 3\n', 'utf8')
  await fs.writeFile(path.join(workspace, unicodeFile), 'export const marker = true\n', 'utf8')
  await fs.writeFile(path.join(workspace, 'fixture.dat'), binary)
  await fs.writeFile(path.join(workspace, 'scratch.tmp'), 'not a deliverable', 'utf8')
  const originalIndex = await fs.readFile(index)
  const patch = await extractCleanGitDiff(workspace, { baseCommit })
  assert.deepEqual(await fs.readFile(index), originalIndex, 'patch export must not touch the main index')
  assert.match(patch, /\+export const original = 3/u)
  assert.match(patch, /\+export const marker = true/u)
  assert.match(patch, /GIT binary patch/u)
  assert.doesNotMatch(patch, /scratch\.tmp/u)
  gitApplyToCleanFixture(clean, patch)
  assert.equal(await fs.readFile(path.join(clean, unicodeFile), 'utf8'), 'export const marker = true\n')
  assert.deepEqual(await fs.readFile(path.join(clean, 'fixture.dat')), binary)
  assert.equal(git(['rev-parse', 'HEAD']), baseCommit)
})

test('SWE patch export is anchored to the requested base even if HEAD moved', async (t) => {
  const { workspace, clean, baseCommit, git } = await gitPatchFixture(t)
  await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const original = 9\n', 'utf8')
  git(['add', 'main.mjs'])
  git(['commit', '-m', 'simulated moved HEAD in the isolated benchmark checkout'])
  const patch = await extractCleanGitDiff(workspace, { baseCommit })
  assert.match(patch, /\+export const original = 9/u)
  gitApplyToCleanFixture(clean, patch)
  assert.equal(await fs.readFile(path.join(clean, 'main.mjs'), 'utf8'), 'export const original = 9\n')
})

test('SWE-bench Verified adapter selects deterministic stratified 100-slice and extracts clean git diff predictions.jsonl', async () => {
  const synthetic = []
  const repos = [
    ['django/django', 220],
    ['sympy/sympy', 80],
    ['scikit-learn/scikit-learn', 70],
    ['matplotlib/matplotlib', 50],
    ['pytest-dev/pytest', 40],
    ['psf/requests', 40],
  ]
  for (const [repo, count] of repos) {
    for (let i = 0; i < count; i += 1) {
      synthetic.push({
        instance_id: `${repo.replace('/', '__')}-${String(i + 1).padStart(4, '0')}`,
        repo,
        base_commit: 'deadbeef'.repeat(5),
        problem_statement: `Issue ${i + 1} in ${repo}`,
      })
    }
  }
  const parsed = parseSweBenchDatasetText(synthetic.map((row) => JSON.stringify(row)).join('\n'))
  assert.equal(parsed.length, 500)

  const sliceA = selectStratifiedSubset(parsed, { size: 100, seed: 'gugo-swebench-verified-100-v1' })
  const sliceB = selectStratifiedSubset(parsed, { size: 100, seed: 'gugo-swebench-verified-100-v1' })
  assert.equal(sliceA.instances.length, 100)
  assert.equal(sliceA.subsetFingerprint, sliceB.subsetFingerprint)
  assert.deepEqual(sliceA.repoDistribution, {
    'django/django': 44,
    'matplotlib/matplotlib': 10,
    'psf/requests': 8,
    'pytest-dev/pytest': 8,
    'scikit-learn/scikit-learn': 14,
    'sympy/sympy': 16,
  })

  // Real local Git repository end-to-end checkout + clean diff + predictions.jsonl
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-swebench-git-'))
  try {
    const repoDir = path.join(tempRoot, 'origin-repo')
    await fs.mkdir(repoDir, { recursive: true })
    const git = (args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true })
    git(['init'])
    git(['config', 'user.email', 'bench@example.com'])
    git(['config', 'user.name', 'Bench'])
    git(['config', 'core.autocrlf', 'false'])
    await fs.writeFile(path.join(repoDir, 'math.mjs'), 'export const add = (a, b) => a - b\n', 'utf8')
    git(['add', '.'])
    git(['commit', '-m', 'base buggy commit'])
    const baseCommit = git(['rev-parse', 'HEAD']).trim()

    const outDir = path.join(tempRoot, 'out')
    let observedPromptSha256 = null
    const selectedRow = {
      instance_id: 'acme__demo-0001', repo: 'acme/demo', base_commit: baseCommit,
      problem_statement: 'Fix add(a, b) to add instead of subtract.', eval_script: 'pinned verifier bytes',
      hints_text: 'Fixture generation-only hint omitted from the prompt, not from the dataset.',
    }
    const { report, predictionsPath, predictions } = await runSweBenchSuite({
      dataset: [selectedRow], omitDatasetHints: true, timeoutMs: 180_000,
      localRepos: { 'acme/demo': repoDir },
      output: outDir,
      subsetSize: 0,
      model: 'auto/gpt-6.1-sol',
      provider: 'magpie',
      scope: 'third_party_pilot', // Synthetic runner; never calls a live harness.
      evaluate: true,
      runHarness: async (_python, args, { cwd }) => {
        assert.deepEqual(args.slice(0, 2), ['-m', 'swebench.harness.run_evaluation'])
        const id = 'acme__demo-0001'
        assert.equal(args[args.indexOf('--instance_ids') + 1], id)
        const datasetArg = args[args.indexOf('--dataset_name') + 1]
        assert.equal(path.dirname(datasetArg), cwd, 'score the staged dataset, never a bare remote dataset name')
        assert.deepEqual(JSON.parse(await fs.readFile(datasetArg, 'utf8')), [{ ...selectedRow, eval_script: 'pinned verifier bytes' }])
        assert.equal(path.dirname(args[args.indexOf('--predictions_path') + 1]), cwd, 'predictions must be a staged snapshot')
        const runId = args[args.indexOf('--run_id') + 1]
        const dir = path.join(cwd, 'logs', 'run_evaluation', runId)
        await fs.mkdir(dir, { recursive: true })
        await fs.writeFile(path.join(dir, 'results.json'), JSON.stringify({
          total_instances: 1, submitted_instances: 1, submitted_ids: [id], completed_ids: [id],
          unresolved_ids: [id], resolved_ids: [], empty_patch_ids: [], error_ids: [], incomplete_ids: [],
        }))
        return { code: 0, timedOut: false, stdout: 'Resolved: 1', stderr: '' }
      },
      verifyCmd: `"${process.execPath}" -e "import('./math.mjs').then(m => { if (m.add(2, 3) !== 5) process.exit(1) })"`,
      executor: async ({ workspace, prompt, timeoutMs }) => {
        assert.equal(timeoutMs, 180_000)
        assert.match(prompt, /Fix add\(a, b\) to add instead of subtract\./u)
        assert.doesNotMatch(prompt, /## Hints|Fixture generation-only hint/u)
        observedPromptSha256 = createHash('sha256').update(prompt).digest('hex')
        selectedRow.eval_script = 'late caller mutation must not affect scoring'
        await fs.writeFile(path.join(workspace, 'math.mjs'), 'export const add = (a, b) => a + b\n', 'utf8')
        await fs.writeFile(path.join(workspace, 'helper.mjs'), 'export const ok = true\n', 'utf8')
        const diffCheck = await extractCleanGitDiff(workspace)
        assert.match(diffCheck, /\+export const add = \(a, b\) => a \+ b/)
        assert.match(diffCheck, /helper\.mjs/)
        return makeMockTurnResult()
      },
    })

    assert.equal(report.metrics.resolvedInstances, 1)
    assert.equal(report.provenance.officialHarnessEvaluated, true)
    assert.equal(report.provenance.workspaceHistory, 'pinned_ancestors_only')
    assert.equal(report.provenance.generationDatasetHints, 'omitted')
    assert.match(observedPromptSha256 || '', /^[a-f0-9]{64}$/u)
    assert.deepEqual(report.provenance.generationPrompts.instances, [{ instanceId: selectedRow.instance_id, sha256: observedPromptSha256 }])
    assert.equal(report.provenance.harnessCheckout.lockSatisfiedAtObservations, null)
    assert.equal(report.provenance.harnessCheckout.exactRuntimeIdentityProven, false)
    assert.equal(report.provenance.harnessCheckout.after.ignoredAndInstalledFilesCovered, false)
    assert.equal(report.official.resolveRate, 0, 'official resolution wins over any optimistic stdout or local pass')
    assert.equal(report.instances[0].evaluatedByHarness, true)
    assert.equal(report.instances[0].officialOutcome, 'unresolved')
    assert.match(report.official.source.reportSha256, /^[a-f0-9]{64}$/u)
    assert.equal(predictions.length, 1)
    const rawLine = (await fs.readFile(predictionsPath, 'utf8')).trim()
    const parsedPred = validatePredictionRecord(JSON.parse(rawLine))
    assert.equal(parsedPred.instance_id, 'acme__demo-0001')
    assert.equal(parsedPred.model_name_or_path, 'gugo/auto/gpt-6.1-sol')
    assert.match(parsedPred.model_patch, /\+export const add = \(a, b\) => a \+ b/)
    assert.equal(formatPredictionJsonlLine(parsedPred), rawLine)
    assert.equal(report.instances[0].patchApplicable, true)
    gitApplyToCleanFixture(repoDir, parsedPred.model_patch)
    assert.equal(await fs.readFile(path.join(repoDir, 'helper.mjs'), 'utf8'), 'export const ok = true\n')
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('SWE file-only pilot requires actual tool and host handoff receipts before exporting a patch', async (t) => {
  const origin = await gitPatchFixture(t)
  const names = ['edit_file', 'find_files', 'grep_code', 'list_directory', 'read_file', 'write_file']
  const modes = ['bound', 'missing', 'outside', 'outside-started', 'outside-completed', 'foreign-tool', 'foreign-terminal', 'missing-scope']
  const rows = modes.map((name) => ({
    instance_id: `fixture__project-${name}`, repo: 'fixture/project', base_commit: origin.baseCommit,
    problem_statement: `Change the source file for case ${name}.`,
  }))
  const options = { dataset: rows, subsetSize: 0, output: path.join(path.dirname(origin.workspace), 'report'),
    localRepos: { 'fixture/project': origin.workspace }, fileToolsOnly: true }
  await assert.rejects(runSweBenchSuite({ ...options, mode: 'bypass', executor: assert.fail }), /acceptEdits/u)
  await assert.rejects(runSweBenchSuite({ ...options, verifyCmd: 'must-not-run', executor: assert.fail }), /verify-cmd/u)
  const { report, predictions } = await runSweBenchSuite({
    ...options,
    executor: async ({ workspace, prompt, mode, allowedTools, hostProjectTests }) => {
      assert.equal(mode, 'acceptEdits')
      assert.deepEqual([...allowedTools].sort(), names)
      assert.equal(hostProjectTests, true)
      assert.doesNotMatch(prompt, /Run the relevant unit tests/u)
      assert.match(prompt, /host.*tests/iu)
      await fs.writeFile(path.join(workspace, 'main.mjs'), 'export const original = 2\n')
      const turn = makeMockTurnResult()
      turn.events[0].payload.approvalMode = 'acceptEdits'
      turn.events[0].payload.toolsConfig = { allowed: [...names] }
      const label = path.basename(path.dirname(workspace)).slice('fixture__project-'.length)
      if (label !== 'missing') turn.events[0].payload.toolsConfig.hostVerificationHandoff = 'project_tests_by_host'
      const outsideEventType = { outside: 'tool.call', 'outside-started': 'tool.started', 'outside-completed': 'tool.completed' }[label]
      if (outsideEventType) turn.events.splice(4, 0, { type: outsideEventType, payload: { name: 'bash_exec' } })
      else turn.events.splice(4, 0, { type: 'tool.started', payload: { name: 'edit_file' } })
      turn.events = turn.events.map(event => ({ ...event, turnId: 'fixture-bound-turn', sessionId: 'fixture-bound-session' }))
      turn.terminal = turn.events.at(-1)
      if (label === 'foreign-tool') turn.events[4].turnId = 'fixture-other-turn'
      if (label === 'foreign-terminal') turn.terminal.sessionId = 'fixture-other-session'
      if (label === 'missing-scope') delete turn.events[0].turnId
      return turn
    },
  })
  assert.equal(report.provenance.scope, 'third_party_pilot')
  assert.equal(report.provenance.approvalMode, 'acceptEdits')
  assert.deepEqual(report.provenance.generationToolScope.allowed, names)
  assert.equal(report.provenance.officialHarnessEvaluated, false)
  for (const [index, label] of modes.entries()) {
    const id = rows[index].instance_id
    const row = report.instances.find((instance) => instance.instanceId === id)
    assert.equal(row.passed, label === 'bound', `unexpected local pass for ${label}`)
    assert.equal(row.generationToolScope.bound, label !== 'missing' && label !== 'missing-scope' && !label.startsWith('foreign-'))
    assert.equal(row.generationToolScope.outsideToolCalls, label === 'outside' ? 1 : 0)
    assert.equal(Boolean(predictions.find((prediction) => prediction.instance_id === id).model_patch), label === 'bound')
  }
  for (const [index, label] of modes.entries()) {
    const row = report.instances.find((instance) => instance.instanceId === rows[index].instance_id)
    assert.equal(row.generationToolScope.outsideToolLifecycleEvents, label.startsWith('outside-') ? 1 : 0)
    assert.equal(row.generationToolScope.mismatchedScopeEvents, label === 'missing-scope' ? null : label.startsWith('foreign-') ? 1 : 0)
    assert.doesNotMatch(JSON.stringify(row.generationToolScope), /fixture-(?:bound|other)-(?:turn|session)/u)
  }
})

test('OfficeBench adapter evaluates real XLSX, DOCX, PPTX OOXML artifacts and rejects corrupted Office files', async () => {
  const fixturesDir = path.join(REPO_ROOT, 'benchmarks', 'office-bench', 'fixtures')
  const discovered = await discoverOfficeBenchTasks(fixturesDir)
  assert.equal(discovered.length, 3)

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-officebench-test-'))
  try {
    // Verify corrupted OOXML fails evaluate_ooxml_integrity
    await fs.writeFile(path.join(tempRoot, 'fake.xlsx'), 'not a zip file', 'utf8')
    const corruptCheck = await evaluateOfficeBenchRules(tempRoot, [
      { function: 'evaluate_ooxml_integrity', args: { file: 'fake.xlsx', kind: 'xlsx' } },
    ])
    assert.equal(corruptCheck.passed, false)

    // Run full OfficeBench suite with a mock executor producing real valid XLSX, DOCX, and PPTX artifacts
    const outDir = path.join(tempRoot, 'out')
    const report = await runOfficeBenchSuite({
      tasksDir: fixturesDir,
      output: outDir,
      provider: 'mock',
      model: 'mock-model',
      executor: async ({ workspace, prompt }) => {
        if (prompt.includes('q3_summary.xlsx')) {
          const xlsxBuf = await buildXlsxArtifactBuffer({
            title: 'Q3 Summary',
            sheets: [{
              name: 'Summary',
              rows: [
                ['Region', 'Revenue', 'Cost', 'Profit'],
                ['APAC', 420000, 252000, 168000],
                ['EMEA', 380000, 247000, 133000],
                ['NA', 650000, 390000, 260000],
                ['Total', 1450000, 889000, 561000],
              ],
            }],
          })
          await fs.writeFile(path.join(workspace, 'q3_summary.xlsx'), xlsxBuf)
        } else if (prompt.includes('postmortem.docx')) {
          const docxBuf = await buildDocxArtifactBuffer({
            title: 'Incident Postmortem INC-2026-418',
            paragraphs: [
              'Service: checkout-gateway',
              'Duration: 23 minutes; Impact: 4.8% HTTP 503',
              'Root Cause: Redis primary failover connection pool exhaustion',
              'Remediation: Exponential backoff with full jitter, pool raised to 96.',
              'Owner: Payments Reliability Team (2026-10-12)',
            ],
          })
          await fs.writeFile(path.join(workspace, 'postmortem.docx'), docxBuf)
        } else if (prompt.includes('roadmap_brief.pptx')) {
          const { buffer: pptxBuf } = await buildPptxArtifactBuffer({
            title: 'Project Atlas Q4 2026',
            slides: [
              { layout: 'cover', title: 'Project Atlas', subtitle: 'Q4 2026 Executive Brief' },
              { layout: 'bullets', title: 'KPI Snapshot', bullets: ['142 ms p95 latency', '86.4% cache hit rate', '91.2% error budget remaining'] },
              { layout: 'bullets', title: 'Key Milestones', bullets: ['Multi-region Active-Active by 2026-11-15', 'Zero-Downtime Schema Migrations by 2026-12-01'] },
              { layout: 'bullets', title: 'Execution Risks & Next Steps', bullets: ['Run failover game day', 'Audit schema lock timeouts'] },
            ],
          })
          await fs.writeFile(path.join(workspace, 'roadmap_brief.pptx'), pptxBuf)
        }
        return makeMockTurnResult()
      },
    })

    assert.equal(report.provenance.scope, 'adapter_conformance_fixture')
    assert.equal(report.metrics.resolvedInstances, 3, JSON.stringify(report.instances, null, 2))
    assert.equal(report.metrics.falseCompletionCount, 0)
    assert.ok(await fs.stat(path.join(outDir, 'summary.json')).then((s) => s.isFile()))
    assert.ok(await fs.stat(path.join(outDir, 'README.md')).then((s) => s.isFile()))
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
