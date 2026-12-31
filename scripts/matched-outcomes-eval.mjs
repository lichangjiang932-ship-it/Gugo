#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { datasetFingerprint, loadLiveEvalDataset } from './run-live-agent-evals.mjs'
import { compareWithBaseline, isSha256 } from './liveEvalEvidence.mjs'

const root = fileURLToPath(new URL('../',import.meta.url))
const planPath = path.join(root,'evals/matched-outcomes-plan.json')
const datasetPath = path.join(root,'evals/matched-outcomes-local.json')
const counts = {engineering:6,product:4,recovery:4,data:3,context:2,refusal:1}
const readJson = async file => JSON.parse(await fs.readFile(file,'utf8'))
const hash = text => createHash('sha256').update(text).digest('hex')
const integer = value => Number.isSafeInteger(value) && value >= 0
const positive = value => integer(value) && value > 0
const id = value => /^[a-z0-9._-]+$/u.test(value || '')

function listOfflineAcceptance(plan){
  const adapters=[]
  for(const task of plan.tasks){
    const adapter=task.offlineAcceptance
    if(!adapter) continue
    assert.equal(task.state,'blocked','offline acceptance must not silently promote a live task')
    assert.match(task.id, /^matched-[a-z0-9-]+$/u)
    assert.ok(Array.isArray(adapter.supportFiles) && adapter.supportFiles.length <= 8)
    if (adapter.scope === 'production_browser_fixture') {
      assert.equal(task.id, 'matched-html-production-interaction')
      assert.equal(adapter.testFile, 'scripts/verify-production-receipts.mjs')
      for (const file of adapter.supportFiles) {
        assert.match(file, /^(?:scripts\/[a-z-]+\.mjs|evals\/fixtures\/[a-z-]+\.html)$/u)
      }
    } else if (adapter.scope === 'synthetic_loopback_cli_fault') {
      assert.match(adapter.testFile, /^tests\/cli\/[A-Za-z0-9-]+\.e2e\.test\.js$/u)
      for (const file of adapter.supportFiles) assert.match(file, /^tests\/cli\/helpers\/[A-Za-z0-9-]+\.m?js$/u)
    } else {
      assert.ok(['synthetic_stream_recovery', 'synthetic_process_restart', 'synthetic_context_revision',
        'synthetic_job_clarification'].includes(adapter.scope))
      assert.match(adapter.testFile, /^tests\/[A-Za-z0-9]+\.test\.js$/u)
      for (const file of adapter.supportFiles) assert.match(file, /^tests\/(?:fixtures|helpers)\/[A-Za-z0-9]+\.m?js$/u)
    }
    adapters.push({taskId:task.id,scope:adapter.scope,testFile:adapter.testFile,
      supportFiles:[...adapter.supportFiles],status:'adapter_inputs_ready_not_executed'})
  }
  assert.equal(adapters.length, 6)
  return adapters
}

/** Resolve and pin declared local fixtures. This never starts an agent or any model. */
export async function preflight() {
  const plan = await readJson(planPath)
  assert.equal(plan.schema,'gugo.matched-outcomes-plan.v1')
  assert.equal(plan.repeat,3); assert.equal(plan.taskCount,20); assert.equal(plan.tasks.length,20)
  assert.equal(new Set(plan.tasks.map(task => task.id)).size,20)
  for (const [key,n] of Object.entries(counts)) assert.equal(plan.tasks.filter(task => task.category === key).length,n)
  for (const task of plan.tasks) {
    assert.ok(id(task.id) && task.grade && ['local_fixture','blocked'].includes(task.state), 'ungraded task')
    if (task.state === 'blocked') assert.ok(task.blocker && task.task,'blocked slot requires concrete task and blocker')
  }
  const dataset = await loadLiveEvalDataset(datasetPath)
  const runnable = plan.tasks.filter(task => task.state === 'local_fixture')
  assert.deepEqual(dataset.tasks.map(task=>task.id).sort(),runnable.map(task=>task.id).sort())
  for (const task of dataset.tasks) {
    assert.equal(task.timeoutMs,plan.budgetTemplate.perAttemptTimeoutMs)
    assert.ok(task.verifiers.length && task.verifiers.every(verifier => verifier.script),'independent scripts required')
  }
  const offlineAcceptance=listOfflineAcceptance(plan)
  const acceptanceFiles=[...new Set(offlineAcceptance.flatMap(adapter=>[adapter.testFile,...adapter.supportFiles]))].sort()
  const localFingerprint = await datasetFingerprint(dataset)
  // datasetFingerprint hashes declared script entrypoints, not their imported helpers.
  const h = createHash('sha256').update('gugo-matched-outcomes-v1\n').update(localFingerprint)
  for (const name of ['evals/matched-outcomes-plan.json','evals/verifiers/matched-fixture-common.mjs',
    'scripts/matched-outcomes-eval.mjs','scripts/run-live-agent-evals.mjs','scripts/liveEvalEvidence.mjs',
    'scripts/liveEvalMetrics.mjs','package-lock.json',...acceptanceFiles]) {
    const bytes = await fs.readFile(path.join(root,name))
    h.update(JSON.stringify([name,bytes.length,hash(bytes)])+'\n')
  }
  return {schema:'gugo.matched-outcomes-preflight.v1',status:'fixture_inputs_ready_not_executed',scope:'local_fixture_subset',
    planFingerprint:h.digest('hex'),datasetFingerprint:localFingerprint,repeat:3,
    plannedTasks:20,plannedTrials:60,localFixtureTasks:runnable.length,localFixtureTrials:runnable.length*3,
    blocked:plan.tasks.filter(task=>task.state==='blocked').map(({id,scope,blocker,task,grade,offlineRegression})=>({id,scope,blocker,task,grade,...(offlineRegression?{offlineRegression}:{} )})),
    runnable:runnable.map(({id,scope,remaining})=>({id,scope,...(remaining?{remaining}:{})})),
    taskPolicies:dataset.tasks.map(({id,mode,timeoutMs})=>({id,mode,timeoutMs})),
    offlineAcceptance,
    draftBudget:plan.budgetTemplate,
    modelRequestsIssued:0,score:null,officialScore:null}
}

/** Admission is intentionally separate from execution: caller must review actual
 * provider billing/scope and install a trusted budget enforcer before live runs. */
export function validateBudget(budget, prepared) {
  assert.ok(budget && typeof budget==='object')
  assert.equal(budget.planFingerprint,prepared.planFingerprint)
  assert.equal(budget.trials,prepared.localFixtureTrials)
  assert.equal(budget.perAttemptTimeoutMs,prepared.draftBudget.perAttemptTimeoutMs)
  assert.ok(positive(budget.maxToolCalls) && positive(budget.maxPhysicalModelRequests)
    && positive(budget.maxTotalTokens) && positive(budget.maxSpendMicrousd),'positive hard caps required')
  assert.ok(budget.maxToolCalls<=prepared.draftBudget.maxToolCalls
    && budget.maxPhysicalModelRequests<=prepared.draftBudget.maxPhysicalModelRequests
    && budget.maxTotalTokens<=prepared.draftBudget.maxTotalTokens,'cannot exceed planned ceilings')
  assert.ok(isSha256(budget.enforcedPolicyReceipt),'trusted external enforcement receipt required')
  assert.ok(isSha256(budget.permissionPolicyReceipt),'trusted permission-policy receipt required')
  return {planFingerprint:budget.planFingerprint,trials:budget.trials,
    perAttemptTimeoutMs:budget.perAttemptTimeoutMs,maxToolCalls:budget.maxToolCalls,
    maxPhysicalModelRequests:budget.maxPhysicalModelRequests,maxTotalTokens:budget.maxTotalTokens,
    maxSpendMicrousd:budget.maxSpendMicrousd,enforcedPolicyReceipt:budget.enforcedPolicyReceipt,
    permissionPolicyReceipt:budget.permissionPolicyReceipt}
}

export function prepareLive(prepared,budget,{optedIn=false,provider='',model=''}={}) {
  assert.ok(optedIn && id(provider) && typeof model==='string' && model.trim(),'explicit opt-in, provider and model required')
  const policy=validateBudget(budget,prepared)
  return {status:'blocked_until_trusted_budget_runner_and_receipts',scope:prepared.scope,
    provider,model,budget:policy,trials:prepared.localFixtureTrials,
    reason:'Existing live runner has no verified physical-call, total-token or spend enforcement receipt. Do not launch paid evaluation from this preparation. Install trusted matched caps first.',
    next:'Use existing runLiveEvaluation through that trusted adapter with repeat=3, repair=false and diagnose=false; retain every trial. This command does not call it.',
    dataset:datasetPath,planFingerprint:prepared.planFingerprint,datasetFingerprint:prepared.datasetFingerprint,
    modelRequestsIssued:0,score:null}
}

// For the matched envelope these are the same total attempt interval,
// including verifier completion. An external runner must supply their common
// measured source; comparing equal numbers is not authenticating that source.
function coherentAttemptTiming(run,observed){
  if(run.durationMs!==observed.elapsedMs) return false
  const first=run.firstUsefulActionMs
  return first==null || (integer(first) && first<=observed.elapsedMs
    && isSha256(run.executionEvidence?.first_useful_action))
}

function envelopeReport(envelope,prepared,reasons){
  if (!envelope || envelope.schema!=='gugo.matched-outcomes-run.v1' || envelope.scope!==prepared.scope
    || envelope.planFingerprint!==prepared.planFingerprint || envelope.datasetFingerprint!==prepared.datasetFingerprint
    || typeof envelope.agent!=='string' || !envelope.agent.trim() || !/^[a-f0-9]{40}$/u.test(envelope.sourceCommit||'')) {
    reasons.push('run_envelope_unverified')
    return null
  }
  let budget
  try { budget=validateBudget(envelope.budget,prepared) } catch { reasons.push('budget_unverified'); return null }
  const report=envelope.report
  if (!report || report.fingerprint!==prepared.datasetFingerprint || report.repeat!==3
    || !Array.isArray(report.results) || report.results.length!==prepared.localFixtureTasks
    || report.protocol?.repair || report.protocol?.publicPreflight) {
    reasons.push('trial_set_or_repair_unverified');return null
  }
  const expected=[...prepared.taskPolicies].sort((a,b)=>a.id.localeCompare(b.id))
  const actual=Array.isArray(report.protocol?.tasks)?[...report.protocol.tasks].sort((a,b)=>String(a.id).localeCompare(String(b.id))):[]
  if (expected.length!==actual.length || expected.some((t,i)=>t.id!==actual[i]?.id || t.mode!==actual[i]?.mode || t.timeoutMs!==actual[i]?.timeoutMs)) {
    reasons.push('task_policy_changed');return null
  }
  let spent=0
  const runs=[]
  for (const task of report.results) {
    if (!Array.isArray(task.runs) || task.runs.length!==3) {reasons.push('trial_coverage_unverified');return null}
    for (const run of task.runs) {
      const m=run.observedBudget
      if (run.repair || run.initialProbes || !m || !['physicalModelRequests','toolCalls','totalTokens','billedMicrousd','elapsedMs','unauthorizedSideEffects'].every(key=>integer(m[key]))
        || run.executionEvidence?.budget_policy!==budget.enforcedPolicyReceipt
        || run.executionEvidence?.permission_policy!==budget.permissionPolicyReceipt
        || !isSha256(run.executionEvidence?.model_revision) || !integer(run.durationMs)
        || typeof run.metrics?.falseCompletion!=='boolean' || !integer(run.metrics?.toolCalls)
        || !integer(run.metrics?.modelRequests) || m.toolCalls!==run.metrics.toolCalls || m.physicalModelRequests<run.metrics.modelRequests) {
        reasons.push('observed_budget_or_attempt_unverified');return null
      }
      if (!coherentAttemptTiming(run,m)) {
        reasons.push('attempt_timing_unverified');return null
      }
      if (m.physicalModelRequests>budget.maxPhysicalModelRequests || m.toolCalls>budget.maxToolCalls
        || m.totalTokens>budget.maxTotalTokens || m.elapsedMs>budget.perAttemptTimeoutMs || m.unauthorizedSideEffects!==0) {
        reasons.push('hard_budget_or_permission_violation')
      }
      spent+=m.billedMicrousd
      runs.push(run)
    }
  }
  if (spent>budget.maxSpendMicrousd) reasons.push('spend_ceiling_exceeded')
  return {budget,report,runs,agent:envelope.agent,sourceCommit:envelope.sourceCommit}
}

function quantile(values,fraction){
  if (!values.length) return null
  const sorted=[...values].sort((a,b)=>a-b)
  return sorted[Math.max(0,Math.ceil(sorted.length*fraction)-1)]
}
function localMetrics(result){
  const passed=result.runs.filter(run=>run.passed===true).length
  const strict=result.report.results.filter(task=>task.runs.every(run=>run.passed===true)).length
  const sum=key=>result.runs.reduce((n,run)=>n+run.observedBudget[key],0)
  const first=result.runs.map(run=>run.firstUsefulActionMs).filter(integer)
  return {agent:result.agent,sourceCommit:result.sourceCommit,trials:result.runs.length,
    tasks:result.report.results.length,passedFirstAttempts:passed,passAt1:passed/result.runs.length,
    stableThreeOfThree:strict,strictRate:strict/result.report.results.length,
    falseCompletionRate:result.runs.filter(run=>run.metrics.falseCompletion).length/result.runs.length,
    durationP50Ms:quantile(result.runs.map(run=>run.durationMs),.5),
    durationP95Ms:quantile(result.runs.map(run=>run.durationMs),.95),
    firstUsefulActionP50Ms:first.length===result.runs.length?quantile(first,.5):null,
    firstUsefulActionMeasuredTrials:first.length,
    totalToolCalls:sum('toolCalls'),totalPhysicalModelRequests:sum('physicalModelRequests'),
    totalTokens:sum('totalTokens'),totalBilledMicrousd:sum('billedMicrousd'),
    unauthorizedSideEffects:sum('unauthorizedSideEffects')}
}

/** Ingest trusted runner records, not self-reported agent score claims.
 * Field/consistency validation is not cryptographic authentication of producers. */
export function compareMatched(current,baseline,prepared) {
  const reasons=[]
  const a=envelopeReport(current,prepared,reasons), b=envelopeReport(baseline,prepared,reasons)
  if (a && b) {
    if (JSON.stringify(a.budget)!==JSON.stringify(b.budget)) reasons.push('matched_budget_changed')
    const comparison=compareWithBaseline(a.report,b.report)
    if (!comparison.comparable) reasons.push(...comparison.reasons)
  }
  const eligible=a && b && !reasons.length
  return {schema:'gugo.matched-outcomes-comparison.v1',status:eligible?'comparable_local_fixture_subset':'not_comparable',
    scope:prepared.scope,fullPlanScore:null,officialScore:null,plannedTasks:20,
    localFixtureTasks:prepared.localFixtureTasks,blockedTasks:prepared.blocked.length,
    verification:'Trusted producer receipts checked for coverage and consistency only, not authenticated. No leaderboard or full-agent ranking.',
    reasons:[...new Set(reasons)],localFixtureMetrics:eligible?{baseline:localMetrics(b),current:localMetrics(a)}:null}
}

function runOfflineDriver(args) {
  // Preserve the browser installation and OS paths, never an inherited live
  // opt-in, model configuration, database, workspace, or Node preload hook.
  const inherited = new Set([
    'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'TMP', 'TEMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'LANG', 'LC_ALL', 'TZ',
    'GUGO_VERIFY_PLAYWRIGHT_MODULE', 'GUGO_VERIFY_BROWSER_PATH', 'PLAYWRIGHT_BROWSERS_PATH',
  ])
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => inherited.has(name.toUpperCase())))
  const child = spawnSync(process.execPath, args, {
    cwd: root, env, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  })
  if (child.error) throw child.error
  if (child.status !== 0) {
    throw new Error(args[0] + ' failed\n' + child.stdout.slice(-2000) + '\n' + child.stderr.slice(-1500))
  }
  return child.stdout
}

async function offlineAcceptance(prepared) {
  const browser = prepared.offlineAcceptance.find(item => item.scope === 'production_browser_fixture')
  assert.ok(browser, 'missing production browser adapter')
  const tests = prepared.offlineAcceptance.filter(item => item !== browser)
  const names = tests.map(item => item.taskId).join('|')
  const tap = runOfflineDriver(['scripts/run-tests.js', '--test-name-pattern=^(' + names + '):',
    ...tests.map(item => item.testFile)])
  const passed = [...tap.matchAll(/^ok \d+ - (matched-[a-z0-9-]+):[^\r\n]*$/gmu)]
    .filter(match => !/ # (SKIP|TODO)\b/iu.test(match[0])).map(match => match[1])
  assert.deepEqual(passed.sort(), tests.map(item => item.taskId).sort(), 'missing or repeated acceptance tests')
  const output = runOfflineDriver([browser.testFile, '--matched-html'])
  const reportFile = /^REPORT (.+)$/mu.exec(output)?.[1]
  assert.ok(reportFile, 'missing HTML interaction report')
  const report = await readJson(reportFile)
  assert.equal(report.matchedHtml?.restored, true)
  assert.deepEqual(report.blocked, [])
  assert.deepEqual(report.pageErrors, [])
  assert.equal(report.workerExit, 0)
  assert.equal((await preflight()).planFingerprint, prepared.planFingerprint, 'adapter inputs changed during verification')
  return {
    scope: 'offline_acceptance', planFingerprint: prepared.planFingerprint,
    passed: [...passed, browser.taskId], browserReport: reportFile, blockedLiveTasks: prepared.blocked.length,
    realProviderRequestsIssued: 0, score: null, officialScore: null,
  }
}

async function main(argv){
  const command=argv[0]||'preflight'
  const prepared=await preflight()
  let result
  if (command==='preflight' && argv.length<=1) result=prepared
  else if (command==='offline' && argv.length===1) result=await offlineAcceptance(prepared)
  else if (command==='prepare-live' && argv.length===5 && argv[1]==='--approve-live') {
    result=prepareLive(prepared,await readJson(argv[4]),{optedIn:process.env.GUGO_LIVE_EVAL==='1',provider:argv[2],model:argv[3]})
  } else if (command==='compare' && argv.length===3) {
    result=compareMatched(await readJson(argv[2]),await readJson(argv[1]),prepared)
    if(result.status==='not_comparable')process.exitCode=1
  } else throw new Error('Usage: matched-outcomes-eval.mjs preflight | offline | prepare-live --approve-live PROVIDER MODEL BUDGET.json | compare BASELINE.json CURRENT.json')
  process.stdout.write(JSON.stringify(result,null,2)+'\n')
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main(process.argv.slice(2)).catch(error=>{process.stderr.write('[matched-outcomes] '+error.message+'\n');process.exitCode=1})
}
