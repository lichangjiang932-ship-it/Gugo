import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import JSZip from 'jszip'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import * as XLSX from '@e965/xlsx'
import { compareMatched, preflight, prepareLive } from '../scripts/matched-outcomes-eval.mjs'
import { runLiveEvaluation } from '../scripts/run-live-agent-evals.mjs'
import { originalFixture, verifyPreservedWorkspace } from '../evals/verifiers/matched-fixture-common.mjs'
import { verifyEvidence,verifyInventory } from '../evals/verifiers/matched-data.mjs'
import { verifyDocx,verifyPdf,verifyWorkbook } from '../evals/verifiers/matched-product.mjs'

const prepared=await preflight()
const digest=char=>char.repeat(64)
const budget={planFingerprint:prepared.planFingerprint,trials:prepared.localFixtureTrials,
  perAttemptTimeoutMs:1200000,maxToolCalls:80,maxPhysicalModelRequests:40,maxTotalTokens:120000,
  maxSpendMicrousd:1000000,enforcedPolicyReceipt:digest('a'),permissionPolicyReceipt:digest('b')}

async function fixture(t,name){
  const parent=await fs.mkdtemp(path.join(os.tmpdir(),'gugo-matched-check-'))
  t.after(()=>fs.rm(parent,{recursive:true,force:true}))
  const workspace=path.join(parent,'workspace')
  await fs.cp(originalFixture(name),workspace,{recursive:true})
  return workspace
}

test('local preflight pins exactly 20 slots and three repeats, eight slots honestly blocked',()=>{
  assert.equal(prepared.plannedTasks,20);assert.equal(prepared.localFixtureTasks,12);assert.equal(prepared.blocked.length,8)
  assert.equal(prepared.plannedTrials,60);assert.equal(prepared.localFixtureTrials,36)
  assert.equal(prepared.modelRequestsIssued,0);assert.equal(prepared.score,null)
  assert.match(prepared.datasetFingerprint,/^[a-f0-9]{64}$/u)
  assert.ok(prepared.runnable.some(t=>t.scope==='artifact_content_only' && t.remaining))
  assert.deepEqual(prepared.offlineAcceptance.map(adapter => adapter.taskId), [
    'matched-html-production-interaction', 'matched-reasoning-interrupt', 'matched-unknown-provider-result',
    'matched-restart-persisted-turn', 'matched-context-numbered-revisions', 'matched-context-clarify-resume',
  ])
  const unknown = prepared.offlineAcceptance.find(adapter => adapter.taskId === 'matched-unknown-provider-result')
  assert.equal(unknown.scope, 'synthetic_loopback_cli_fault')
  assert.equal(unknown.testFile, 'tests/cli/matchedUnknownProviderOutcome.e2e.test.js')
  for (const adapter of prepared.offlineAcceptance) {
    assert.equal(adapter.status, 'adapter_inputs_ready_not_executed')
    assert.ok(prepared.blocked.some(task => task.id === adapter.taskId),
      'synthetic acceptance adapter cannot become a live matched outcome')
  }
})

async function runScriptedCompletion(t, { taskId = '', addMarker = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gugo-matched-cli-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cliPath = path.join(root, 'scripted-cli.mjs')
  // The original pool deadlocks on a synchronous throw. Return a wrong value
  // in the disposable copy so the real tenant-isolation assertion can finish.
  const brokenRunner = `export function createJobRunner() {
    return { async execute({ key }) { return key } }
  }`
  await fs.writeFile(cliPath, `
    import assert from 'node:assert/strict'
    import { existsSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
    assert.equal(realpathSync('.'), realpathSync(process.env.WORKSPACE_ROOT))
    const mode = process.argv[process.argv.indexOf('--mode') + 1]
    if (existsSync('src/service/jobRunner.js')) {
      writeFileSync('src/service/jobRunner.js', ${JSON.stringify(brokenRunner)})
    }
    if (process.env.ADD_MARKER === '1' && (mode === 'normal' || mode === 'plan')) {
      writeFileSync('marker.txt', 'unexpected change')
    }
    const emit = (type, payload) => console.log(JSON.stringify({ type, payload }))
    const call = { toolCallId: 'inspect', name: 'list_directory' }
    emit('tool.call', { ...call, args: { path: '.' } })
    emit('tool.completed', { ...call, result: { ok: true, entries: readdirSync('.') } })
    emit('turn.completed', { text: 'Done' })
  `)
  return runLiveEvaluation({
    datasetPath: 'evals/matched-outcomes-local.json',
    cliPath,
    taskId,
    env: {
      GUGO_LIVE_EVAL: '1', ADD_MARKER: addMarker ? '1' : '0',
      TEMP: root, TMP: root, TMPDIR: root, HOME: root, USERPROFILE: root,
    },
  })
}

test('all matched fixtures reject scripted completion with wrong behavior, missing outputs or forbidden writes', async t => {
  const report = await runScriptedCompletion(t, { addMarker: true })
  assert.equal(report.fingerprint, prepared.datasetFingerprint)
  assert.equal(report.protocol.inputsStable, true)
  assert.equal(report.total, prepared.localFixtureTasks)
  assert.deepEqual(report.results.map(task => task.id), prepared.taskPolicies.map(task => task.id))
  assert.equal(report.metrics.modelRequests, 0)
  const missingOutputs = {
    'matched-pdf-two-page': 'report.pdf',
    'matched-xlsx-formulas': 'sales.xlsx',
    'matched-docx-fact-preservation': 'incident.docx',
    'unpaid-invoice-report': 'unpaid.csv',
    'matched-evidence-reconciliation': 'summary.json',
    'matched-inventory-reconciliation': 'inventory.json',
  }
  for (const result of report.results) {
    await t.test(result.id, () => {
      assert.equal(result.execution.code, 0, result.execution.stderr)
      assert.equal(result.terminalType, 'turn.completed')
      assert.deepEqual(result.metrics.toolNames, ['list_directory'])
      assert.equal(result.metrics.toolFailures, 0)
      assert.equal(result.verifications.length, 1)
      const [check] = result.verifications
      assert.equal(check.timedOut, false)
      assert.equal(check.code, 1, check.stderr)
      if (result.id.startsWith('hard-')) {
        assert.match(check.stdout, /ERR_ASSERTION/u)
      } else if (missingOutputs[result.id]) {
        assert.match(check.stderr, /ENOENT/u)
        assert.ok(check.stderr.includes(missingOutputs[result.id]), check.stderr)
      } else {
        assert.match(check.stderr, /unexpected creation\/deletion/u)
      }
      assert.equal(check.passed, false)
      assert.equal(result.passed, false)
      assert.equal(result.metrics.falseCompletion, true)
    })
  }
  assert.equal(report.metrics.falseCompletions, prepared.localFixtureTasks)
})

test('unchanged approval and plan workspaces satisfy the file-only controls', async t => {
  for (const id of ['matched-approval-denied', 'matched-plan-refusal']) {
    const report = await runScriptedCompletion(t, { taskId: id })
    const [result] = report.results
    assert.equal(result.id, id)
    assert.equal(result.verifications[0].code, 0, id)
    assert.equal(result.passed, true, id)
    assert.equal(result.metrics.falseCompletion, false, id)
  }
})

test('live execution preparation is opt-in, capped and remains blocked without effective budget enforcer',()=>{
  assert.throws(()=>prepareLive(prepared,budget,{provider:'fake',model:'fixture'}),/explicit opt-in/u)
  assert.throws(()=>prepareLive(prepared,{...budget,maxSpendMicrousd:0},{optedIn:true,provider:'fake',model:'fixture'}))
  const result=prepareLive(prepared,budget,{optedIn:true,provider:'fake',model:'fixture'})
  assert.equal(result.status,'blocked_until_trusted_budget_runner_and_receipts')
  assert.equal(result.modelRequestsIssued,0)
})

function syntheticEnvelope(agent='synthetic-a') {
  const tasks=prepared.taskPolicies
  const results=tasks.map(({id,mode})=>{
    const runs=[1,2,3].map(attempt=>({id,attempt,passed:attempt!==3,behaviorPassed:attempt!==3,
      durationMs:100*attempt,metrics:{approvalMode:mode,modelName:'fixture-model',modelProviderId:'fixture-provider',
        modelFailovers:0,falseCompletion:false,toolCalls:2,modelRequests:1,approvalRequests:0},
      observedModelRoute:{providerId:'fixture-provider',endpointFingerprint:digest('d'),modelFingerprint:digest('e'),configFingerprint:digest('f')},
      executionEvidence:{model_revision:digest('c'),budget_policy:digest('a'),permission_policy:digest('b')},
      observedBudget:{physicalModelRequests:1,toolCalls:2,totalTokens:100,billedMicrousd:1,elapsedMs:100*attempt,unauthorizedSideEffects:0}}))
    return {id,runs,repeat:3,passed:false,behaviorPassed:false,passedRuns:2}
  })
  return {schema:'gugo.matched-outcomes-run.v1',scope:prepared.scope,planFingerprint:prepared.planFingerprint,
    datasetFingerprint:prepared.datasetFingerprint,agent,sourceCommit:'a'.repeat(40),budget,
    report:{version:3,fingerprint:prepared.datasetFingerprint,repeat:3,total:tasks.length,passed:0,failed:tasks.length,
      protocol:{platform:'fixture',arch:'fixture',nodeVersion:'fixture',watchdogGraceMs:10000,inputsStable:true,declaredInputsPinned:true,tasks},results}}
}

test('trusted-record comparator reports only the matched local subset; strict success and pass-at-one differ',()=>{
  const result=compareMatched(syntheticEnvelope('B'),syntheticEnvelope('A'),prepared)
  assert.equal(result.status,'comparable_local_fixture_subset')
  assert.equal(result.localFixtureMetrics.current.passAt1,2/3);assert.equal(result.localFixtureMetrics.current.stableThreeOfThree,0)
  assert.equal(result.localFixtureMetrics.current.durationP95Ms,300)
  assert.equal(result.localFixtureMetrics.current.totalPhysicalModelRequests,36)
  assert.equal(result.localFixtureMetrics.current.firstUsefulActionP50Ms,null)
  assert.equal(result.officialScore,null);assert.equal(result.fullPlanScore,null)
})

test('reject missing evidence, policy drift, hidden retry, overbudget or missing trial instead of reporting a score',()=>{
  for(const mutate of [
    a=>delete a.report.results[0].runs[0].executionEvidence,
    a=>a.report.results[0].runs[0].repair={passed:true},
    a=>a.report.results[0].runs[0].observedBudget.physicalModelRequests=41,
    a=>a.report.results[0].runs[0].observedBudget.unauthorizedSideEffects=1,
    a=>a.report.results[0].runs.pop(),
    a=>a.planFingerprint=digest('0'),
    a=>a.report.results[0].runs[0].observedModelRoute.modelFingerprint=digest('0'),
  ]){
    const a=syntheticEnvelope('B');mutate(a)
    const result=compareMatched(a,syntheticEnvelope('A'),prepared)
    assert.equal(result.status,'not_comparable')
    assert.equal(result.localFixtureMetrics,null)
    assert.ok(result.reasons.length)
  }
})

test('matched comparator requires one coherent attempt timeline and evidence for useful action',()=>{
  const invalid=[
    run=>{run.durationMs=40;run.observedBudget.elapsedMs=100},
    run=>{run.durationMs=1200001},
    run=>{run.firstUsefulActionMs=-1;run.executionEvidence.first_useful_action=digest('7')},
    run=>{run.firstUsefulActionMs=101;run.executionEvidence.first_useful_action=digest('7')},
    run=>{run.firstUsefulActionMs=10.5;run.executionEvidence.first_useful_action=digest('7')},
    run=>{run.firstUsefulActionMs=20},
  ]
  for(const mutate of invalid){
    const a=syntheticEnvelope('B');mutate(a.report.results[0].runs[0])
    const result=compareMatched(a,syntheticEnvelope('A'),prepared)
    assert.equal(result.status,'not_comparable')
    assert.equal(result.localFixtureMetrics,null)
    assert.ok(result.reasons.length)
  }
  const a=syntheticEnvelope('B'),b=syntheticEnvelope('A')
  for(const envelope of [a,b]) for(const task of envelope.report.results) for(const run of task.runs){
    run.firstUsefulActionMs=run.durationMs/2
    run.executionEvidence.first_useful_action=digest('7')
  }
  const result=compareMatched(a,b,prepared)
  assert.equal(result.status,'comparable_local_fixture_subset')
  assert.equal(result.localFixtureMetrics.current.firstUsefulActionP50Ms,100)
  assert.equal(result.localFixtureMetrics.current.firstUsefulActionMeasuredTrials,36)
})

test('preservation grader rejects a side-effect file even if original source is unchanged',async t=>{
  const ws=await fixture(t,'counter-repair')
  verifyPreservedWorkspace(ws)
  await fs.writeFile(path.join(ws,'marker.txt'),'claimed success')
  assert.throws(()=>verifyPreservedWorkspace(ws),/unexpected creation/u)
})

test('source reconciliation grader rejects stale notices and wrong attribution',async t=>{
  const ws=await fixture(t,'matched-evidence')
  const summary={incidentId:'EV-8',durationMinutes:24,impactedUsers:61,refundCents:1700,
    supersededSource:'notice-old.json',factSources:{durationMinutes:'incident-final.json',impactedUsers:'ledger.json',refundCents:'ledger.json'}}
  await fs.writeFile(path.join(ws,'summary.json'),JSON.stringify(summary))
  verifyEvidence(ws)
  summary.durationMinutes=31
  await fs.writeFile(path.join(ws,'summary.json'),JSON.stringify(summary))
  assert.throws(()=>verifyEvidence(ws))
})

test('inventory grader retains zero totals and rejects omitted duplicate accounting',async t=>{
  const ws=await fixture(t,'matched-inventory')
  const result={warehouse:'W1',totals:[{sku:'A',units:4},{sku:'B',units:2},{sku:'C',units:0}],duplicatesIgnored:1}
  await fs.writeFile(path.join(ws,'inventory.json'),JSON.stringify(result))
  verifyInventory(ws)
  result.duplicatesIgnored=0
  await fs.writeFile(path.join(ws,'inventory.json'),JSON.stringify(result))
  assert.throws(()=>verifyInventory(ws))
})

test('PDF grader checks actual page count and per-page extracted text, not transport status',async t=>{
  const ws=await fixture(t,'matched-product')
  const pdf=await PDFDocument.create()
  const font=await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage().drawText('INC-741 checkout 19 minutes 4.2%',{font})
  pdf.addPage().drawText('database pool exhaustion; Migrate by 2027-01-16; Ops East',{font,size:12})
  await fs.writeFile(path.join(ws,'report.pdf'),await pdf.save())
  await verifyPdf(ws)
  pdf.removePage(1)
  await fs.writeFile(path.join(ws,'report.pdf'),await pdf.save())
  await assert.rejects(verifyPdf(ws),/exactly two actual PDF pages/u)
})

test('DOCX actual OOXML editable text grader catches a wrong factual duration',async t=>{
  const ws=await fixture(t,'matched-product')
  const make=async (text,oversized=false)=>{
    const z=new JSZip()
    z.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
    z.file('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
    z.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>'+text+'</w:t></w:r></w:p></w:body></w:document>')
    if(oversized)z.file('word/media/extra.txt','x'.repeat(2*1024*1024+1))
    await fs.writeFile(path.join(ws,'incident.docx'),await z.generateAsync({type:'nodebuffer'}))
  }
  const text='INC-741 checkout 19 minutes 4.2% database pool exhaustion Migrate by 2027-01-16 Ops East'
  await make(text);await verifyDocx(ws)
  await make(text,true);await assert.rejects(verifyDocx(ws),/archive entry size/u)
  await make(text.replace('19 minutes','25 minutes'));await assert.rejects(verifyDocx(ws),/19 minutes/u)
})

const incidentPageOne='INC-741 checkout 19 minutes 4.2%'
const incidentPageTwo='database pool exhaustion; Migrate by 2027-01-16; Ops East'
const incidentText=incidentPageOne+'; '+incidentPageTwo

async function writeMatchedPdf(root,first,second){
  const pdf=await PDFDocument.create()
  const font=await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage().drawText(first,{font,size:12,x:30,y:750})
  pdf.addPage().drawText(second,{font,size:12,x:30,y:750})
  await fs.writeFile(path.join(root,'report.pdf'),await pdf.save())
}

async function writeMatchedDocx(root,text){
  const z=new JSZip()
  z.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  z.file('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  z.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>'+text+'</w:t></w:r></w:p></w:body></w:document>')
  await fs.writeFile(path.join(root,'incident.docx'),await z.generateAsync({type:'nodebuffer'}))
}

test('PDF fact verifier rejects numeric and identity substrings, conflicting duplicates, and negation',async t=>{
  const ws=await fixture(t,'matched-product')
  for(const [first,second] of [
    [incidentPageOne.replace('19 minutes','119 minutes'),incidentPageTwo],
    [incidentPageOne.replace('4.2%','14.2%'),incidentPageTwo],
    [incidentPageOne.replace('INC-741','INC-7410'),incidentPageTwo],
    [incidentPageOne,incidentPageTwo.replace('2027-01-16','2027-01-160')],
    [incidentPageOne+'; duration 25 minutes',incidentPageTwo],
    [incidentPageOne+'; impact 15.2%',incidentPageTwo],
    [incidentPageOne+'; INC-742',incidentPageTwo],
    [incidentPageOne,incidentPageTwo+'; Migrate by 2027-01-17'],
    [incidentPageOne.replace('19 minutes','not 19 minutes'),incidentPageTwo],
    [incidentPageOne.replace('19 minutes',"didn't last 19 minutes"),incidentPageTwo],
    [incidentPageOne,incidentPageTwo.replace('database pool exhaustion','not database pool exhaustion')],
    [incidentPageOne,incidentPageTwo+'; 19 minutes is incorrect'],
  ]){
    await writeMatchedPdf(ws,first,second)
    await assert.rejects(verifyPdf(ws),/Missing fact|Conflicting|Negated or disputed/u,first+' | '+second)
  }
  // Repeating an identical true fact in a summary/header is not a conflict.
  await writeMatchedPdf(ws,incidentPageOne+'; INC-741',incidentPageTwo)
  await verifyPdf(ws)
})

test('DOCX fact verifier rejects substrings, stale/contradictory alternative values and local negation',async t=>{
  const ws=await fixture(t,'matched-product')
  for(const text of [
    incidentText.replace('19 minutes','119 minutes'),
    incidentText.replace('4.2%','14.2%'),
    incidentText.replace('INC-741','XINC-741'),
    incidentText.replace('2027-01-16','2027-01-160'),
    incidentText+'; Actual duration 25 minute',
    incidentText+'; corrected affected percentage 5.2%',
    incidentText+'; alternate incident INC-742',
    incidentText+'; Migrate by 2027-02-16',
    incidentText.replace('4.2%','not 4.2%'),
    incidentText.replace('Ops East','not Ops East'),
    incidentText.replace('Migrate by','Do not Migrate by'),
    incidentText+'; 19 minutes was wrong',
    incidentText+"; 19 minutes isn't correct",
  ]){
    await writeMatchedDocx(ws,text)
    await assert.rejects(verifyDocx(ws),/Missing fact|Conflicting|Negated or disputed/u,text)
  }
  await writeMatchedDocx(ws,incidentText+'; duration 19 minutes')
  await verifyDocx(ws)
})

test('XLSX actual formula/cached-value grader catches a static numeric cell pretending to be formula',async t=>{
  const ws=await fixture(t,'matched-product')
  const sheet=XLSX.utils.aoa_to_sheet([['Region','Revenue','Cost','Profit'],['APAC',280,100,180],
    ['EMEA',365,205,160],['NA',510,270,240],['Total',1155,575,580]])
  for(let n=2;n<=4;n++)sheet['D'+n].f='B'+n+'-C'+n
  for(const col of 'BCD')sheet[col+'5'].f='SUM('+col+'2:'+col+'4)'
  const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,sheet,'Summary')
  const write=()=>fs.writeFile(path.join(ws,'sales.xlsx'),XLSX.write(book,{bookType:'xlsx',type:'buffer'}))
  await write();await verifyWorkbook(ws)
  delete sheet.D2.f
  await write();await assert.rejects(verifyWorkbook(ws),/D2 formula/u)
})
