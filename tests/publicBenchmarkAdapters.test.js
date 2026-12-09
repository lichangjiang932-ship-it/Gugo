import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { selectJobToolSpecs, SERVER_TOOL_SPECS } from '../server/services/toolLoopRuntime.js'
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
import {
  extractCleanGitDiff,
  runSweBenchSuite,
} from '../benchmarks/swe-bench/run-swe-bench.mjs'
import { evaluateOfficeBenchRules } from '../benchmarks/office-bench/officeBenchEvaluator.mjs'
import {
  discoverOfficeBenchTasks,
  runOfficeBenchSuite,
} from '../benchmarks/office-bench/run-office-bench.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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
      'asyncio.run(agent.setup(env))',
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
    await fs.writeFile(path.join(repoDir, 'math.mjs'), 'export const add = (a, b) => a - b\n', 'utf8')
    git(['add', '.'])
    git(['commit', '-m', 'base buggy commit'])
    const baseCommit = git(['rev-parse', 'HEAD']).trim()

    const outDir = path.join(tempRoot, 'out')
    const { report, predictionsPath, predictions } = await runSweBenchSuite({
      dataset: [{
        instance_id: 'acme__demo-0001',
        repo: 'acme/demo',
        base_commit: baseCommit,
        problem_statement: 'Fix add(a, b) to add instead of subtract.',
      }],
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
      executor: async ({ workspace }) => {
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
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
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
