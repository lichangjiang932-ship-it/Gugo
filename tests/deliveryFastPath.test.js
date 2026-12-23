import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { expandDraft, projectDrafts, storeDraft } from '../server/services/loop/textDraft.js'
import { compactForModel } from '../server/services/contextCompactionExecution.js'
import { canonicalContextMessages } from '../server/services/contextCompactionState.js'
import { deliverySource, deliveryCue, readDeliverySource, publicationHandoff, publicationTools } from '../server/services/loop/deliverySource.js'
import { createMutationContentBinding } from '../server/services/loop/runtime-recordMutationEvidence.js'
import { SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { runToolLoop } from '../server/services/toolLoopRuntime.js'
import { createUser } from '../server/db.js'
import { upsertSession } from '../server/services/sessionStore.js'
import path from 'node:path'

const job={origin:'chat',id:'a',userId:'u',sessionId:'s'}
const work=(guards,owner=job)=>createTaskWork({job:owner,userId:owner.userId,guards})
function state(){
  return {job,convo:[],taskWork:work(),activeToolSpecs:SERVER_TOOL_SPECS,requiresPersistedArtifact:true,
    expectedArtifactTools:new Set(['create_html_app']),stepArtifactTools:new Set(['create_html_app']),
    localArtifactPublicationAllowed:true,hasRequiredArtifacts:()=>false,mutationContentBinding:createMutationContentBinding(),
    verificationProjectDirectory:path.resolve('project'),mutationExecutionObserved:true}
}
function part(s,key,text){
  const args={key,text},receipt=storeDraft(args,s.job.id)
  const call={id:'c'+s.convo.length,name:'draft_text',args}
  s.taskWork.observe(call,receipt,{iteration:s.convo.length,executed:true})
  s.convo.push({role:'assistant',tool_calls:[{id:call.id,function:{name:call.name,arguments:JSON.stringify(args)}}]},
    {role:'tool',tool_call_id:call.id,name:call.name,content:JSON.stringify(receipt)})
}
const writer={name:'write_file',args:{path:'report.txt',content:'@draft(first,last)'}}

async function draftBatchFixture(scenario, restored = null) {
  const prompt = 'Write the updated note to result.txt.'
  const userId = 'draft-user-' + scenario
  const sessionId = 'draft-session-' + scenario
  if (!restored) {
    createUser({ id: userId, email: userId + '@example.test' })
    upsertSession({ id: sessionId, userId, title: 'Draft batch' })
  }
  const job = { id: 'draft-batch-' + scenario, sessionId, userId, origin: 'chat', prompt, userPrompt: prompt }
  const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  const batches = [
    [call('original', 'draft_text', { key: 'body', text: 'old' })],
    [
      call('update', 'draft_text', { key: 'body', replace: 'old', text: 'new' }),
      call('save', 'write_file', { path: 'result.txt', content: '@draft(body)' }),
    ],
  ]
  if (scenario === 'resume') {
    batches[1].splice(1, 0, call('revise', 'draft_text', { key: 'body', replace: 'new', text: 'final' }))
  }
  const approved = []
  const writes = []
  const results = new Map()
  let pending
  const execution = runToolLoop({
    job, step: { id: 'draft-step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    toolSpecs: SERVER_TOOL_SPECS.filter(spec => ['draft_text', 'write_file'].includes(spec.function.name)),
    maxIters: 3, intentMode: 'execute', enableToolHooks: false,
    loadCheckpoint: async () => restored,
    saveCheckpoint: async checkpoint => {
      const state = checkpoint.state || checkpoint
      if (state.toolCalls?.[0]?.id === 'update' && state.toolCalls[0].checkpointStatus === 'completed'
        && state.toolCalls[1]?.checkpointStatus === 'pending' && !pending) {
        pending = structuredClone(state)
        if (scenario === 'resume' && !restored) throw new Error('Pause after saved update')
      }
    },
    runModel: async () => ({ content: '', toolCalls: restored ? [] : batches.shift() || [] }),
    requestToolApproval: async ({ toolName, args }) => {
      if (toolName === 'write_file') approved.push(args.content)
      return { proceed: true, args, approvalId: 'draft-approval' }
    },
    executeTool: async ({ name, args }) => {
      if (name === 'draft_text') {
        if (scenario === 'failed' && args.text === 'new') return { ok: false, code: 'draft_rejected', retryable: false }
        return storeDraft(args, job.id)
      }
      writes.push(args.content)
      return { ok: true, path: args.path, bytes: args.content.length }
    },
    onToolCompleted: outcome => results.set(outcome.call.id, outcome.result),
  })
  if (scenario === 'resume' && !restored) {
    await assert.rejects(execution, error =>
      error.code === 'CHECKPOINT_FLUSH_FAILED' && error.cause?.message === 'Pause after saved update')
  } else {
    await execution
  }
  return { approved, writes, results, pending }
}

test('a same-batch draft update is confirmed before writer approval and execution', async () => {
  const run = await draftBatchFixture('success')
  assert.equal(run.results.get('update')?.ok, true)
  assert.deepEqual(run.approved, ['new'])
  assert.deepEqual(run.writes, ['new'])
})

test('resuming a same-batch draft revision uses the preceding receipt and approves only the final content', async () => {
  const interrupted = await draftBatchFixture('resume')
  assert.ok(interrupted.pending)
  assert.deepEqual(interrupted.approved, [])
  const resumed = await draftBatchFixture('resume', interrupted.pending)
  assert.equal(resumed.results.has('update'), false)
  assert.equal(resumed.results.get('revise')?.ok, true)
  assert.deepEqual(resumed.approved, ['final'])
  assert.deepEqual(resumed.writes, ['final'])
})

test('a failed same-batch draft update cannot publish an older part, including after resume', async () => {
  const run = await draftBatchFixture('failed')
  assert.equal(run.results.get('update')?.ok, false)
  assert.ok(run.pending)
  const resumed = await draftBatchFixture('failed', run.pending)
  for (const attempt of [run, resumed]) {
    assert.deepEqual(attempt.approved, [])
    assert.deepEqual(attempt.writes, [])
    assert.equal(attempt.results.get('save')?.code, 'DRAFT_UNAVAILABLE')
  }
})

test('successful parts survive loss of all user/tool messages and a checkpoint restart; isolation and invalidation are mandatory',()=>{
  const s=state()
  part(s,'first','one')
  part(s,'last','two')
  s.convo=[{role:'system',content:'compacted'}]
  const guards=s.taskWork.snapshot()
  assert.equal(expandDraft(s,writer).args.content,'onetwo')
  s.taskWork=work(guards)
  assert.equal(expandDraft(s,writer).args.content,'onetwo')
  for(const other of [{id:'b'},{sessionId:'other'},{userId:'other'}]){
    assert.equal(expandDraft({...s,taskWork:work(guards,{...job,...other})},writer).parseError.code,'DRAFT_UNAVAILABLE')
  }
  part(s,'last','corrected')
  assert.equal(expandDraft(s,writer).args.content,'onecorrected')
  s.taskWork.steer()
  s.convo=[]
  assert.equal(expandDraft(s,writer).parseError.code,'DRAFT_UNAVAILABLE')
})

test('provider projection is prefix-stable after appends, including after compaction without a user message',()=>{
  const s=state()
  part(s,'first','a'.repeat(11000))
  const first=projectDrafts(s.convo,job.id)
  assert.ok(first[0].tool_calls[0].function.arguments.length<3000)
  part(s,'last','b'.repeat(12000))
  assert.deepEqual(projectDrafts(s.convo,job.id).slice(0,2),first)
  assert.equal(expandDraft(s,writer).args.content.length,23000)
  assert.equal(JSON.parse(s.convo[0].tool_calls[0].function.arguments).text.length,11000)
})

test('wire size excludes retained source without shortening the checkpoint or invalidating its prefix',async()=>{
  const s=state()
  s.convo.push({role:'user',content:'Compile the report'})
  for(let i=0;i<5;i++) part(s,'part'+i,'a'.repeat(16000))
  const prepared=await compactForModel({messages:s.convo,draftTurn:job.id,contextWindow:32768,semanticSummary:'off'})
  assert.equal(prepared.compacted,false)
  assert.ok(JSON.stringify(prepared.messages).length<20000)
  assert.ok(JSON.stringify(canonicalContextMessages(prepared)).length>80000)
  const saved=s.taskWork.snapshot()
  saved.draftLedger.parts[0].text='switched'
  assert.equal(work(saved).draftParts(job).size,0)
  const forged={name:'draft_text',args:{key:'tmp',text:'wrong'}}
  const result=storeDraft(forged.args,job.id)
  s.taskWork.observe(forged,result,{executed:false})
  assert.equal(s.taskWork.draftParts(job).has('tmp'),false)
})

test('an invalid intermediate choice can only redirect to a unique eligible source, never authorize unrelated actions',()=>{
  const {s}=edited()
  s.convo.push({role:'tool',name:'set_deliverables',content:JSON.stringify({ok:false,code:'deliverable_artifact_scope_mismatch'})})
  const ref=publicationHandoff(s)
  const narrowed=publicationTools(s.activeToolSpecs,ref)
  assert.equal(narrowed.length,1)
  assert.equal(narrowed[0].function.name,'create_html_app')
  assert.deepEqual(narrowed[0].function.parameters.properties.html.enum,[ref.token])
  assert.equal(s.activeToolSpecs.find(t=>t.function.name==='create_html_app').function.parameters.properties.html.enum,undefined)
  assert.equal(publicationHandoff({...s,explicitToolFree:true}),null)
  assert.equal(publicationHandoff({...s,disabledToolValidationError:n=>n==='read_file'?{code:'disabled'}:null}),null)
  s.convo.push({role:'user',content:'different request'})
  assert.equal(publicationHandoff(s),null)
})

const html='<!doctype html><html><body><main>A complete deliverable</main></body></html>'
const hash=createHash('sha256').update(html).digest('hex')
function edited(){
  const s=state()
  const target=path.resolve(s.verificationProjectDirectory,'overview.html')
  s.mutationContentBinding.observe([target],{sha256:hash})
  return {s,target}
}

test('only the authorized, single version-bound local output can be offered to the normal publisher',async()=>{
  const {s,target}=edited()
  const ref=deliverySource(s)
  assert.ok(ref?.token)
  assert.match(deliveryCue(s),/@source\(/)
  const args={html:ref.token,title:'Report'}
  const read=async()=>({ok:true,absolutePath:target,sha256:hash,scope:'workspace',content:html})
  assert.equal((await readDeliverySource(args,ref,job,read)).html,html)
  assert.equal(args.html,ref.token)
  for(const patch of [{sha256:'0'.repeat(64)},{content:'stale'},{absolutePath:path.resolve('other')},{truncated:true},{executed:false}]){
    await assert.rejects(readDeliverySource(args,ref,job,async()=>({...await read(),...patch})),{code:'DELIVERY_SOURCE_INVALID'})
  }
  for(const patch of [{appliedSteeringIds:new Set(['x'])},{explicitReadOnlyConstraint:true},{approvalMode:'plan'},
    {activeToolSpecs:[]},{stepArtifactTools:new Set()},{localArtifactPublicationAllowed:false},{requiresPersistedArtifact:false}]){
    assert.equal(deliverySource({...s,...patch}),null)
  }
  s.mutationContentBinding.observe([path.resolve('project/second.html')],{sha256:hash})
  assert.equal(deliverySource(s),null)
  await assert.rejects(readDeliverySource(args,null,job,read),{code:'DELIVERY_SOURCE_INVALID'})
})
