import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verificationFailures } from './liveRepair.mjs'
import { runLiveEvaluation } from './run-live-agent-evals.mjs'

const inherited = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|OS|TEMP|TMP|TMPDIR|LANG|LC_ALL|MODEL_BASE_URL|MODEL_NAME|MODEL_API_KEY)$/iu

export function engineeringEnvironment(source) {
  if (source.GUGO_LIVE_EVAL !== '1' || !source.MODEL_NAME?.trim() || !source.MODEL_BASE_URL) {
    throw new Error('Set MODEL_NAME and MODEL_BASE_URL, then GUGO_LIVE_EVAL=1 to authorize live evaluation. Provider charges may apply.')
  }
  const endpoint = new URL(source.MODEL_BASE_URL)
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || !(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)))) {
    throw new Error('Use a credential-free HTTPS endpoint or loopback HTTP.')
  }
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => inherited.test(key)))
  return { ...env, GUGO_LIVE_EVAL: '1', GUGO_EVAL_METER: 'gross', GUGO_LOAD_DOTENV: '0', CODEX_PLUGIN_ROOTS: '[]',
    CODEX_APP_SERVER_ENABLED: '0', MCP_STDIO_ENABLED: '0', MODEL_FAILOVER_CROSS_PROVIDER: '0' }
}

function confirmed(run) {
  return run.passed === true && (!Object.hasOwn(run,'probes') || run.probes?.failed.length === 0)
}

function repairSummary(run) {
  if (!run) return null
  const usage = run.metrics.usage
  return {
    ...(Object.hasOwn(run, 'probes') ? { probes:run.probes } : {}),
    passed: confirmed(run), originalVerifierPassed: run.passed, terminal: run.terminalType, reason: run.terminalCode ?? null, durationMs: run.durationMs,
    reasoningStopped: run.metrics.reasoningStopped === true, verified: run.verifications?.length > 0 && run.verifications.every(v => v.passed),
    verificationFailures: verificationFailures(run.verifications),
    receiptTokens: run.reportedUsage.tokens, tools: run.metrics.toolCalls,
    totalTokens: [usage?.promptTokens, usage?.completionTokens].every(n => Number.isSafeInteger(n) && n >= 0)
      ? usage.promptTokens + usage.completionTokens : null,
  }
}

export function engineeringSummary(report) {
  const runs = report.results.flatMap(task => task.runs).map(run => {
    const usage = run.metrics?.usage
    const measured = [usage?.promptTokens, usage?.completionTokens].every(n => Number.isSafeInteger(n) && n >= 0)
    return {
      ...(run.initialProbes ? { initialProbes:run.initialProbes, initialComparison:run.initialComparison } : {}),
      ...(Object.hasOwn(run, 'probes') ? { probes:run.probes, comparison:run.comparison } : {}),
      task: run.id, repair: repairSummary(run.repair), originalVerifierPassed: run.passed, passed: confirmed(run), durationMs: run.durationMs, terminal: run.terminalType,
      reason: run.terminalCode ?? null, reasoningStopped: run.metrics?.reasoningStopped === true,
      retries: run.recoveryCount, completedRequests: run.metrics?.modelRequests, tools: run.metrics?.toolCalls,
      receiptTokens: run.reportedUsage?.tokens ?? null, receiptRequests: run.reportedUsage?.requests ?? 0,
      failedTools: run.metrics?.toolFailures, verified: run.verifications?.length > 0 && run.verifications.every(v => v.passed),
      falseCompletion: run.metrics?.falseCompletion || (run.terminalType === 'turn.completed' && !confirmed(run)),
      verificationFailures: verificationFailures(run.verifications),
      requestedModel: run.metrics?.modelName ?? null, reportedModels: run.reportedModels || [], routeObserved: Boolean(run.observedModelRoute),
      promptTokens: usage?.promptTokens ?? null, completionTokens: usage?.completionTokens ?? null,
      totalTokens: measured ? usage.promptTokens + usage.completionTokens : null,
    }
  })
  const repairs = runs.flatMap(run => run.repair ? [run.repair] : [])
  const stages = [...runs, ...repairs]
  const measuredRuns = stages.filter(r => r.totalTokens !== null).length
  const passed = runs.filter(r => r.passed).length
  const repaired = runs.filter(r => r.repair?.passed && (!r.comparison || (r.repair.probes?.failed.length === 0 && r.comparison.verdict !== 'inconclusive'))).length
  const verifiedAfterRepair = passed + repaired
  const receipts = stages.filter(r => r.receiptTokens !== null)
  const totalTokens = measuredRuns && measuredRuns === stages.length ? stages.reduce((sum, r) => sum + r.totalTokens, 0) : null
  return {
    passed, total: runs.length, successRate: runs.length ? passed / runs.length : null,
    repairAttempts: repairs.length, repaired, verifiedAfterRepair,
    regressions: runs.filter(r => r.comparison?.verdict === 'regressed').length,
    finalSuccessRate: runs.length ? verifiedAfterRepair / runs.length : null,
    reasoningStops: stages.filter(r => r.reasoningStopped).length,
    toolCalls: stages.reduce((n, run) => n + (run.tools || 0), 0),
    falseCompletions: runs.filter(run => run.falseCompletion).length,
    durationMs: stages.reduce((sum, r) => sum + r.durationMs, 0), measuredRuns,
    totalTokens, tokensPerVerifiedSuccess: totalTokens !== null && verifiedAfterRepair ? Math.round(totalTokens / verifiedAfterRepair) : null,
    receiptTokens: receipts.length ? receipts.reduce((sum, r) => sum + r.receiptTokens, 0) : null,
    runs,
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('Usage: npm run eval:reliability -- [--long | --extended] [--task=ID] [--repair] [--diagnose]\nDefault: 3 scoped repairs. --long: 1 multi-module task. --extended: 8 additional tasks. --repair: at most one extra scoped attempt per assertion failure within the task budget. Live model use requires explicit authorization and may incur charges.')
    return
  }
  if (args.some(arg => !['--repair', '--long', '--extended', '--diagnose'].includes(arg) && !/^--task=[a-z0-9-]+$/u.test(arg))
    || new Set(args).size !== args.length || args.filter(arg => arg.startsWith('--task=')).length > 1
    || (args.includes('--long') && args.includes('--extended'))) throw new Error('Unknown option. Use --help.')
  const env = engineeringEnvironment(process.env)
  const taskId = args.find(arg => arg.startsWith('--task='))?.slice(7) || ''
  const repair = args.includes('--repair')
  const diagnose = args.includes('--diagnose')
  const dataset = args.includes('--long') ? 'reliability-long' : args.includes('--extended') ? 'reliability-extended' : 'reliability-scoped'
  const datasetPath = fileURLToPath(new URL('../evals/' + dataset + '.json', import.meta.url))
  const report = await runLiveEvaluation({ datasetPath, repair, taskId, diagnose, model: env.MODEL_NAME, env: {
    ...env, JOB_MAX_MODEL_CALLS: dataset === 'reliability-long' ? '24' : '10',
    JOB_MAX_MODEL_TOKENS: dataset === 'reliability-long' ? '180000' : '85000',
  } })
  const summary = engineeringSummary(report)
  console.log(JSON.stringify({ dataset, repair, taskId, diagnose, fingerprint: report.fingerprint, inputsStable: report.protocol.inputsStable, ...summary }, null, 2))
  if (summary.verifiedAfterRepair !== summary.total || !report.protocol.inputsStable) process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
