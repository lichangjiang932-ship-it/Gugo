import '../../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import test from 'node:test'
import {
  createModelRequestRetryHarness, retryDiagnosis, RETRY_OUTPUT_TEXT, RETRY_PARTIAL_ID, RETRY_WRITE_ID,
  MATCHED_PRESERVED_INPUT_TEXT,
} from './helpers/modelRequestRetryHarness.js'

const fileIdentity = path => {
  const bytes=readFileSync(path)
  const stat=statSync(path,{bigint:true})
  return {sha256:createHash('sha256').update(bytes).digest('hex'),
    bytes:bytes.length,mtimeNs:String(stat.mtimeNs)}
}

const terminalTypes=new Set(['turn.completed','turn.failed','turn.blocked','turn.cancelled','turn.interrupted','turn.paused'])

function assertUnknownBoundary(run,harness,turnId=null) {
  const detail=retryDiagnosis(run,harness)
  assert.equal(run.timedOut,false,detail)
  assert.equal(run.status,1,detail)
  assert.deepEqual(harness.provider.failures,[],detail)
  const terminals=run.events.filter(event=>terminalTypes.has(event.type))
  assert.deepEqual(terminals.map(event=>event.type),['turn.blocked'],detail)
  const blocked=terminals[0]
  assert.equal(blocked.payload.code,'MODEL_REQUEST_OUTCOME_UNKNOWN',detail)
  assert.equal(blocked.payload.requiresUserVerification,true,detail)
  if(turnId) assert.equal(blocked.turnId,turnId,detail)
  return blocked
}

function assertSingleCommittedWrite(snapshot,turnId,sessionId) {
  assert.ok(snapshot.events.every(event=>event.turnId===turnId && event.sessionId===sessionId))
  assert.equal(snapshot.events.filter(event=>event.type==='turn.started').length,1)
  const starts=snapshot.events.filter(event=>event.type==='tool.started')
  const completed=snapshot.events.filter(event=>event.type==='tool.completed')
  assert.equal(starts.filter(event=>event.payload.name==='write_file').length,1)
  assert.deepEqual(completed.map(event=>[event.payload.toolCallId,event.payload.name,event.payload.result?.ok]),
    [[RETRY_WRITE_ID,'write_file',true]])
  // Partial argument progress may be persisted as observation; it cannot
  // be promoted to an executable tool start or completion receipt.
  const partialExecutions=snapshot.events.filter(event=>event.payload.toolCallId===RETRY_PARTIAL_ID &&
    ['tool.started','tool.completed'].includes(event.type))
  assert.deepEqual(partialExecutions,[])
  assert.equal(snapshot.effects.length,1)
  assert.equal(snapshot.effects[0].tool_call_id,RETRY_WRITE_ID)
  assert.equal(snapshot.effects[0].tool_name,'write_file')
  assert.equal(snapshot.effects[0].status,'committed')
  assert.match(snapshot.effects[0].args_digest,/^[a-f0-9]{64}$/u)
}

// Matched plan slot: matched-unknown-provider-result.
// Real CLI, persisted file mutation and loopback provider transport fault.
// Scripted model, not a paid/model-capability or matched-contender score.
test('matched-unknown-provider-result: preserve confirmed file write through partial second request and same-turn CLI restart',
  {timeout:120_000},async t=>{
    const harness=await createModelRequestRetryHarness(t,'partial_after_confirmed_write')
    const inputBefore=fileIdentity(harness.paths.source)
    assert.equal(readFileSync(harness.paths.source,'utf8'),MATCHED_PRESERVED_INPUT_TEXT)
    const firstRun=await harness.run()
    const blocked=assertUnknownBoundary(firstRun,harness)
    assert.ok(blocked.turnId && blocked.sessionId)
    assert.equal(harness.provider.mainRequests.length,2,'one successful tool proposal and one physically uncertain request')
    assert.equal(harness.provider.requests.length,2,'no background/hidden model POST')
    assert.equal(harness.provider.writeIssued,1)
    const previousReceipt=harness.provider.mainRequests[1].body.messages.find(message=>
      message.role==='tool' && message.tool_call_id===RETRY_WRITE_ID)
    assert.equal(JSON.parse(previousReceipt?.content).ok,true,'provider receives actual previously completed tool result')
    const fault=harness.provider.faults[0]
    assert.equal(harness.provider.faults.length,1)
    assert.equal(fault.kind,'rst')
    assert.ok(fault.closedAt && fault.closedAt<=firstRun.closedAt)
    assert.equal(fault.partialFileExists,false)
    // The separate read-only SQLite oracle sees the completed write before
    // the interrupted response is reset, not just the assistant's claim.
    assertSingleCommittedWrite(fault.beforeFault,blocked.turnId,blocked.sessionId)
    const beforeResume=harness.snapshot()
    assertSingleCommittedWrite(beforeResume,blocked.turnId,blocked.sessionId)
    assert.equal(beforeResume.checkpoint.modelInvocation.status,'in_flight')
    assert.equal(beforeResume.checkpoint.modelInvocation.providerAttempts.length,1)
    assert.equal(beforeResume.executionLeases,0)
    assert.equal(beforeResume.recoveryResolutions,0)
    assert.equal(beforeResume.events.filter(event=>event.type==='turn.blocked').length,1)
    assert.equal(harness.output(),RETRY_OUTPUT_TEXT)
    assert.equal(harness.partialExists(),false)
    const outputBefore=fileIdentity(harness.paths.target)
    assert.deepEqual(outputBefore,fault.confirmedOutput,'failure handling did not rewrite confirmed file')
    assert.deepEqual(fileIdentity(harness.paths.source),inputBefore)

    const resumed=await harness.run({resumeTurnId:blocked.turnId})
    assertUnknownBoundary(resumed,harness,blocked.turnId)
    // CLI replays persisted history on reconnect for display. A replay packet
    // is not a new execution: its event sequence and call identity must be
    // present before the second process started, and no new DB receipt exists.
    for(const event of resumed.events.filter(event=>['tool.started','tool.completed'].includes(event.type))){
      assert.ok(beforeResume.events.some(prior=>prior.type===event.type && prior.sequence===event.sequence &&
        prior.turnId===event.turnId && prior.payload.toolCallId===event.payload.toolCallId),
      'unexpected execution event on restart')
      assert.equal(event.payload.toolCallId,RETRY_WRITE_ID)
    }
    assert.ok(!resumed.events.some(event=>event.type==='turn.completed'))
    assert.equal(harness.provider.mainRequests.length,2,'restart must not replay the unknown provider request')
    assert.equal(harness.provider.requests.length,2)
    assert.equal(harness.provider.writeIssued,1)
    assert.equal(harness.partialExists(),false)
    assert.deepEqual(fileIdentity(harness.paths.source),inputBefore,'immutable input preserved')
    assert.deepEqual(fileIdentity(harness.paths.target),outputBefore,'confirmed output bytes and mtime unchanged')
    assert.equal(readFileSync(harness.paths.target,'utf8'),RETRY_OUTPUT_TEXT)
    // An ordinary retry without provider verification cannot turn the
    // ambiguous invocation into known completion or repeat a side effect.
    assert.deepEqual(harness.snapshot(),beforeResume)
  })
