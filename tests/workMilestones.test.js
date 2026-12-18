import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { callStreamingModelWithTools } from '../server/adapters/modelProxy.js'
import { projectPriorDiscovery, projectRepeatedDraftHistory } from '../server/services/loop/discoveryProjection.js'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { storeDraft } from '../server/services/loop/textDraft.js'
import { turnReasoningWindow } from '../server/services/loop/adaptiveStepWindow.js'
import { allowProgressContinuation } from '../server/services/loop/workMilestones.js'
import { restoreExecutionShortStepContinuation } from '../server/services/loop/executionShortStep.js'
import { isMutationExecutionCall } from '../server/services/loop/heuristics/mutationClassification.js'
import { isProductiveExecutionOutcome } from '../server/services/loop/heuristics/executionRecovery.js'
import { recordVerificationObservations } from '../server/services/loop/runtime-initializeTerminalCompletion.js'
import { createToolLoopGuard } from '../server/utils/toolLoopGuard.js'

// These fixtures deliberately exercise opt-in character cancellation and its
// checkpoint recovery. The default streaming path is covered by the dual writer.
process.env.MODEL_EXECUTION_ADAPTIVE_STEP_LIMITS = '1'

const plan={tool:'checkpoint_progress',chars:12000,cycle:{mode:'observe',active:true}}
const render={ok:true,path:'result.png',renderer:'direct-image',width:800,height:600,bytes:4096,image:{captured:true}}
const goodWrite={ok:true,path:'out.js',changed:true,bytes:900,sha256:'2'.repeat(64)}
const budget={modelCalls:17,maxModelCalls:2000,maxModelTokens:0,modelTokens:102980,used:26,maxTotalCalls:500}
const observe=(taskWork,name,result,i)=>taskWork.observe({name,args:{path:result.path}},result,{iteration:i,executed:true})
function sample(){
  const taskWork=createTaskWork()
  taskWork.mutation(['out.js'])
  observe(taskWork,'write_file',goodWrite,10)
  const prior={iteration:15,priorInvocationId:'stalled',tool:plan.tool,progressMark:taskWork.progressMark()}
  return {iter:16,mutationExecutionObserved:true,taskWork,modelContextUsage:{inputTokens:41320},contextWindow:65536,
    budget:{snapshot:()=>budget},reasoningRunawayRetries:1,executionShortStepContinuation:prior}
}
test('post-action reasoning receives headroom only after fresh work, bounded by context and operator caps',()=>{
  const s=sample(),previous=s.executionShortStepContinuation
  assert.equal(turnReasoningWindow(s,plan,previous),12000)
  assert.equal(allowProgressContinuation(s,plan,{}),false)
  observe(s.taskWork,'inspect_visual_artifact',render,15)
  const cap=turnReasoningWindow(s,plan,previous)
  assert.ok(cap>12000 && cap<=(65536-41320)*1.5)
  assert.equal(allowProgressContinuation(s,plan,{}),true)
  assert.equal(allowProgressContinuation(s,plan,{reasoningLoopDetected:true}),false)
  assert.equal(allowProgressContinuation({...s,reasoningRunawayRetries:2},plan,{}),false)
  assert.equal(allowProgressContinuation({...s,iter:15},plan,{}),false)
  assert.equal(allowProgressContinuation({...s,appliedSteeringIds:new Set(['change'])},plan,{}),false)
  assert.equal(allowProgressContinuation(s,plan,{}, {MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS:'12000'}),false)
  assert.equal(allowProgressContinuation({...s,budget:{snapshot:()=>({...budget,maxModelCalls:18})}},plan,{}),false)
  assert.equal(allowProgressContinuation({...s,budget:{snapshot:()=>({...budget,maxModelTokens:106000})}},plan,{}),false)
  const restored=createTaskWork({guards:s.taskWork.snapshot()})
  const reservation=restoreExecutionShortStepContinuation(previous)
  assert.equal(allowProgressContinuation({...s,taskWork:restored,executionShortStepContinuation:reservation},plan,{}),true)
  assert.equal(allowProgressContinuation({...s,executionShortStepContinuation:{...previous,repetition:true}},plan,{}),false)
  assert.equal(allowProgressContinuation({...s,executionShortStepContinuation:{...previous,progressMark:undefined}},plan,{}),false)
  s.modelContextUsage.inputTokens=64300
  assert.ok(turnReasoningWindow(s,plan,previous)<12000)
  assert.equal(allowProgressContinuation(s,plan,{}),false)
})

test('fresh research survives a mixed batch and checkpoint without counting failures or repeated sources', () => {
  const work = createTaskWork()
  const result = { ok: true, url: 'https://example.org/report#one', markdown: 'Published research findings' }
  for (const patch of [{ ok: false }, { truncated: true }, { interrupted: true }, { markdown: ' ' }, { url: 'file:///tmp/x' }]) {
    observe(work, 'fetch_url', { ...result, ...patch }, 5)
  }
  assert.equal(work.progressMark(), 0)
  observe(work, 'fetch_url', result, 5)
  observe(work, 'fetch_url', { ok: false, error: 'HTTP 403' }, 5)
  const restored = createTaskWork({ guards: work.snapshot() })
  observe(restored, 'fetch_url', { ...result, url: 'https://example.org/report#two' }, 6)
  assert.equal(restored.progressMark(), 1)
  assert.equal(restored.milestoneIteration(), 5)
  const s = { iter: 6, taskWork: restored, budget: { snapshot: () => budget }, contextWindow: 1000000 }
  assert.equal(turnReasoningWindow(s, plan, null), 32000)
  assert.equal(turnReasoningWindow(s, plan, { tool: plan.tool, iteration: 6, afterMilestone: true }), 48000)
  assert.doesNotMatch(JSON.stringify(work.snapshot().workMilestones), /example.org|Published/)
  const hit = { title: 'Report', url: 'https://example.org/other', snippet: 'Summary' }
  observe(restored, 'web_search', { ok: true, results: [] }, 7)
  assert.equal(restored.progressMark(), 1)
  observe(restored, 'web_search', { ok: true, results: [hit] }, 7)
  observe(restored, 'web_search', { ok: true, results: [hit] }, 8)
  assert.equal(restored.progressMark(), 2)
  assert.equal(restored.milestoneIteration(), 7)
})

test('bookkeeping, plain reads, repeated captures and unknown outcomes cannot buy another recovery',()=>{
  const s=sample()
  for(const patch of [{ok:false},{denied:true},{executed:false},{dryRun:true},{cancelled:true},{requiresUserVerification:true},{truncated:true},{image:null,bytes:0}]){
    observe(s.taskWork,'inspect_visual_artifact',{...render,...patch},15)
  }
  observe(s.taskWork,'read_file',{...goodWrite,content:'data',offset:0,returnedLines:1,totalLines:1},15)
  observe(s.taskWork,'manage_todos',{ok:true,todos:[{status:'completed',content:'claimed'}]},15)
  observe(s.taskWork,'write_file',goodWrite,15)
  observe(s.taskWork,'bash_exec',{ok:true,exitCode:0},15)
  s.taskWork.observe({name:'inspect_visual_artifact'},render,{iteration:15,executed:false})
  assert.equal(allowProgressContinuation(s,plan,{}),false)
  observe(s.taskWork,'inspect_visual_artifact',render,15)
  s.executionShortStepContinuation.progressMark=s.taskWork.progressMark()
  observe(s.taskWork,'inspect_visual_artifact',{...render,bytes:5000},15)
  assert.equal(allowProgressContinuation(s,plan,{}),false)
  assert.ok(!JSON.stringify(s.taskWork.progressMark()).includes('result.png'))
})

test('one fresh, digest-bound draft permits a later bounded recovery without certifying delivery', () => {
  const job = { origin: 'chat', userId: 'u', sessionId: 's', id: 'draft-retry' }
  const taskWork = createTaskWork({ job })
  const state = { ...sample(), taskWork }
  state.executionShortStepContinuation.progressMark = 0
  const step = { ...plan, cycle: { ...plan.cycle, pagePart: { key: 'page_body' } } }
  const args = { key: 'page_head', text: '<!doctype html><html><body>' }
  const call = { name: 'draft_text', args }
  const observation = { iteration: 15, executed: true }
  taskWork.observe(call, storeDraft(args, 'different-turn'), observation)
  assert.equal(allowProgressContinuation(state, step, {}), false)
  taskWork.observe(call, storeDraft(args, job.id), observation)
  assert.equal(allowProgressContinuation(state, step, {}), true)
  assert.equal(turnReasoningWindow(state, step, state.executionShortStepContinuation), 12000)
  const duplicate = { ...args, key: 'another_key' }
  taskWork.observe({ name: 'draft_text', args: duplicate }, storeDraft(duplicate, job.id), observation)
  assert.equal(taskWork.progressMark(), 1)
  assert.equal(isMutationExecutionCall(call), false)
})

test('fixed-effort drafts omit duplicate failed checklists while keeping prior changes and project instructions', () => {
  const goal = { role: 'user', content: 'Build a standalone SVG page' }
  const failure = { role: 'system', content: '[PRIOR TURN OUTCOME]\n{"state":"failed"}' }
  const project = { role: 'system', content: 'Project constraints' }
  const plan = { role: 'assistant', tool_calls: [{ function: { name: 'manage_todos' } }] }
  const receipt = { role: 'tool', name: 'manage_todos' }
  const history = [goal, failure, plan, receipt, project, goal, plan, receipt]
  assert.deepEqual(projectRepeatedDraftHistory(history), [project, goal, plan, receipt])
  const draft = { role: 'assistant', tool_calls: [{ id: 'old', function: { name: 'draft_text' } }] }
  const saved = { role: 'tool', name: 'draft_text', tool_call_id: 'old', content: '{"ok":true,"published":false}' }
  const repeated = [goal, plan, receipt, draft, saved, failure, project, goal, plan, receipt, draft, saved]
  assert.deepEqual(projectRepeatedDraftHistory(repeated), [project, goal, plan, receipt, draft, saved])
  for (const prior of [{ role: 'tool', name: 'write_file' }, { role: 'assistant', providerReplay: {} },
    { ...saved, content: '{"ok":true,"published":true}' }, { ...saved, content: 'invalid' },
    { role: 'user', content: 'Retain this requirement' }]) {
    const changed = [goal, failure, prior, goal]
    assert.deepEqual(projectRepeatedDraftHistory(changed), changed)
  }
})

test('project checks count once per check and workspace epoch, without claiming writes', () => {
  const work = createTaskWork()
  const passed = { ok: true, cwd: '.', exitCode: 0 }
  for (const name of ['run_project_check', 'run_test']) {
    const call = { name, args: { check: 'test' } }
    assert.equal(isMutationExecutionCall(call), false)
    assert.equal(isProductiveExecutionOutcome(call, passed), false)
  }
  observe(work, 'run_project_check', { ...passed, check: 'test' }, 1)
  observe(work, 'run_project_check', { ...passed, check: 'lint' }, 2)
  observe(work, 'run_project_check', { ...passed, check: 'test' }, 3)
  assert.equal(work.progressMark(), 2)
  assert.equal(work.milestoneIteration(), 2)
  work.mutation(['src/file.js'])
  observe(work, 'run_project_check', { ...passed, check: 'test' }, 4)
  assert.equal(work.progressMark(), 3)
})

test('only clearing a pending check resets the repetition window and verification retries', () => {
  const call = { name: 'run_project_check', args: { check: 'test' } }
  const state = {
    taskWork: createTaskWork(), loopGuard: createToolLoopGuard({ maxRepeatedCalls: 2 }),
    mutationExecutionRequested: true, mutationExecutionObserved: true, mutationVerificationRetries: 1,
    localHtmlDeliveryTargets: new Set(), iteration: { deferredPostBatchMessages: [] },
  }
  state.taskWork.mutation(['src/file.js'])
  state.taskWork.verify(call, { ok: false, exitCode: 1, stdout: 'AssertionError: failed' }, { mutationObserved: true })
  assert.equal(state.taskWork.pending(), true)
  const outcome = { result: { ok: true, check: 'test', exitCode: 0 } }
  state.loopGuard.before(call)
  recordVerificationObservations(state, outcome, call, true)
  assert.equal(state.taskWork.pending(), false)
  assert.equal(state.mutationVerificationRetries, 0)
  assert.equal(state.loopGuard.snapshot().repeatedCallStreak, 0)
  state.mutationVerificationRetries = 1
  state.loopGuard.before(call)
  recordVerificationObservations(state, outcome, call, true)
  assert.equal(state.mutationVerificationRetries, 1)
  assert.equal(state.loopGuard.snapshot().repeatedCallStreak, 1)
})

test('only old successful discovery is condensed; latest batches, failures, source, signatures and originals survive',()=>{
  const messages=[{role:'user',content:'work'}]
  for (const [i,name] of ['list_directory','grep_code','read_file','grep_code','list_directory','grep_code'].entries()) {
    messages.push({role:'assistant',tool_calls:[{id:String(i),function:{name}}]},
      {role:'tool',tool_call_id:String(i),name,content:JSON.stringify({ok:i!==3,truncated:false,
        entries:[{name:'example',type:'file',extra:'x'.repeat(3000)}],matches:[{line:5,file:'example',text:'x'.repeat(3000)}]})})
  }
  const original=JSON.stringify(messages)
  const next=projectPriorDiscovery(messages)
  assert.ok(JSON.parse(next[2].content).priorDiscovery)
  assert.ok(JSON.parse(next[4].content).truncated)
  for (const i of [6,8,10,12]) assert.equal(next[i],messages[i])
  assert.equal(JSON.stringify(messages),original)
  messages[1].providerReplay={}
  assert.equal(projectPriorDiscovery(messages),messages)
})

const prompt='先检查目录，然后写入验证结果，读取并核对文件，再检查渲染效果，最后说明无法确认的项目。'
const entropy=Array.from({length:1800},(_,i)=>createHash('sha256').update('window'+i).digest('hex')).join('')
const env={MODEL_BASE_URL:'https://model.invalid/v1',MODEL_NAME:'progress-test',MODEL_EXECUTION_REASONING_MAX_CHARS:'96000'}
const stop=req=>callStreamingModelWithTools({...req,env,fetchImpl:async()=>new Response(new ReadableStream({
  start(controller){
    controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({choices:[{delta:{reasoning_content:entropy},finish_reason:null}]})+'\n\n'))
  }
}),{headers:{'content-type':'text/event-stream'}})})
const call=(id,name,args)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}})

function progressScenario(finish) {
  const requests=[],calls=[],saves=[],todo=['检查输入','生成内容','核对结果'].map((content,i)=>({content,activeForm:content,status:i?'pending':'in_progress'}))
  const options={
    job:{id:'progress',sessionId:'progress',userId:'fixture',origin:'chat',prompt,userPrompt:prompt},
    messages:[{role:'user',content:prompt}],step:{id:'step',kind:'chat'},intentMode:'execute',contextWindow:65536,
    toolSpecs:SERVER_TOOL_SPECS.filter(t=>['manage_todos','write_file','list_directory','read_file','inspect_visual_artifact'].includes(t.function.name)),
    enableToolHooks:false,maxIters:12,
    saveCheckpoint:async s=>{saves.push(structuredClone(s));return true},
    requestToolApproval:async({args})=>({proceed:true,args,approvalId:'fixture'}),
    runModel:async req=>{
      requests.push({cap:req.reasoningStepMaxChars,single:!!req.singlePhysicalAttempt,withImage:JSON.stringify(req.messages).includes('data:image/')})
      switch(requests.length){
        case 1:return {content:'',toolCalls:[call('plan','manage_todos',{todos:todo,update:'我先查看目录。',next_tool:'list_directory'})]}
        case 2:return {content:'',toolCalls:[call('list','list_directory',{path:'.'})]}
        case 3:return {content:'',toolCalls:[call('write','write_file',{path:'out.js',content:'data'})]}
        case 5:return {content:'',toolCalls:[call('read','read_file',{path:'out.js'}),call('render','inspect_visual_artifact',{path:'result.png'})]}
        default:
          if (finish && requests.length===7) return {content:'',toolCalls:[call('done','manage_todos',{
            todos:todo.map(t=>({...t,status:'completed'})),update:'检查完毕。',next_tool:'auto',
          })]}
          if (finish && requests.length>7) return {content:'已回读文件并检查渲染结果。',toolCalls:[]}
          return stop(req)
      }
    },
    executeTool:async({name,args})=>{
      calls.push(name)
      if(name==='write_file')return {...goodWrite,scope:'workspace',changedPaths:['out.js']}
      if(name==='read_file')return {...goodWrite,content:'data',returnedLines:1,totalLines:1,offset:0,scope:'workspace'}
      if(name==='inspect_visual_artifact')return {...render,image:{mimeType:'image/png',data:'iVBORw0KGgo='}}
      return {ok:true,...args}
    }
  }
  return {options,requests,calls,saves}
}

test('a long task reaches handoff after separate checkpoints without replaying prior operations',async()=>{
  const {options,requests,calls}=progressScenario(true)
  const result=await runToolsLoop(options)
  assert.ok(!result.incomplete,JSON.stringify({reason:result.reason,calls,requests}))
  assert.deepEqual(calls,['manage_todos','list_directory','write_file','read_file','inspect_visual_artifact','manage_todos'])
  assert.equal(requests.filter(r=>r.single).length,2)
})

test('a stopped request followed by real work can recover a distinct later step, never a third stall or a replayed write',async()=>{
  const {options,requests,calls,saves}=progressScenario(false)
  const result=await runToolsLoop(options)
  assert.equal(result.code,'REASONING_RUNAWAY')
  assert.deepEqual(calls,['manage_todos','list_directory','write_file','read_file','inspect_visual_artifact'])
  assert.equal(requests.length,7,JSON.stringify(requests))
  assert.equal(requests[4].single,true)
  assert.equal(requests[6].single,true)
  assert.equal(requests[5].withImage,true)
  assert.equal(requests[6].withImage,true)
  assert.ok(requests[5].cap>12000)
  assert.equal(saves.at(-1).completionGuards.reasoningRunawayRetries,2)
  assert.ok(!JSON.stringify(saves).includes('iVBORw0KGgo='))
  const crash=saves.findLast(s=>!s.final && s.modelInvocation?.status==='failed')
  assert.ok(crash)
  const restored=await runToolsLoop({...options,loadCheckpoint:async()=>crash,runModel:()=>assert.fail('no third attempt')})
  assert.equal(restored.code,'REASONING_RUNAWAY')
})

test('PPT research with a failed final URL checkpoints findings on retry and returns to the writer', async () => {
  const userPrompt = '请先调研公开资料，然后制作一份 PPT 报告，最后核对来源。'
  const modelName = 'research-model'
  const todos = ['核对资料', '制作演示文稿', '交付'].map((content, i) => ({
    content, activeForm: content, status: i ? 'pending' : 'in_progress',
  }))
  const requests = [], executed = []
  const reply = (...toolCalls) => ({ content: '', toolCalls })
  const options = {
    job: { id: 'research-step', sessionId: 'research', userId: 'fixture', origin: 'chat', modelName,
      prompt: userPrompt, userPrompt, actionProfile: { model: modelName, fixedEffort: 'max' } },
    step: { id: 'report', kind: 'chat' }, messages: [{ role: 'user', content: userPrompt }],
    toolSpecs: SERVER_TOOL_SPECS, loopPolicyMode: 'light', intentMode: 'execute', contextWindow: 1000000,
    enableToolHooks: false, maxIters: 16, saveCheckpoint: async () => true,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'test' }),
    executeTool: async ({ name, args }) => {
      executed.push(name)
      if (name === 'fetch_url') return args.url.endsWith('/article')
        ? { ok: true, url: args.url, markdown: 'Public reference material', truncated: false }
        : { ok: false, error: 'HTTP 403' }
      return { ok: true, ...args }
    },
    runModel: async req => {
      const names = req.tools.map(tool => tool.function.name)
      requests.push({ names, chars: req.reasoningStepMaxChars, single: req.singlePhysicalAttempt })
      if (requests.length === 1) return reply(call('plan', 'manage_todos', { todos, next_tool: 'auto', update: '核对资料。' }))
      if (requests.length === 2) return reply(call('discover', 'search_tools', { query: 'fetch_url' }))
      if (requests.length === 3) return reply(call('one', 'fetch_url', { url: 'https://example.org/article' }),
        call('two', 'fetch_url', { url: 'https://example.org/missing' }))
      if (requests.length === 4) return stop(req)
      if (requests.length === 5) return reply(call('update', 'manage_todos', { todos, next_tool: 'auto', update: '一个来源可读，另一个被拒绝。' }))
      return stop(req)
    },
  }
  const result = await runToolsLoop(options)
  assert.equal(result.code, 'REASONING_RUNAWAY')
  assert.equal(requests.length, 6, JSON.stringify(requests))
  assert.ok(requests[3].chars >= 32000)
  assert.deepEqual(requests[4].names, ['manage_todos'])
  assert.equal(requests[4].single, true)
  assert.ok(requests[5].names.includes('create_pptx'))
  assert.ok(requests[5].chars >= 32000)
  assert.equal(executed.filter(name => name === 'fetch_url').length, 2)
})

test('fresh host skill activation after a recovered probe enables one bounded synthesis recovery', () => {
  const s = sample()
  const call = { name: 'load_skill', args: { skill_id: 'ppt' } }
  const result = { ok: true, activated: true, skillId: 'ppt' }
  const writer = { ...plan, chars: 32000, fixedEffortWriter: true }
  s.contextWindow = 1000000
  for (const patch of [{ activated: false }, { alreadyLoaded: true }, { skillId: 'other' }, { interrupted: true }]) {
    s.taskWork.observe(call, { ...result, ...patch }, { executed: true, iteration: 15 })
  }
  assert.equal(allowProgressContinuation(s, writer, {}), false)
  s.taskWork.observe(call, result, { executed: true, iteration: 15 })
  assert.equal(allowProgressContinuation(s, writer, {}), true)
  assert.equal(turnReasoningWindow(s, writer, s.executionShortStepContinuation), 64000)
  assert.equal(turnReasoningWindow(s, writer, { iteration: 16, afterMilestone: true }), 80000)
  const restored = createTaskWork({ guards: s.taskWork.snapshot() })
  restored.observe(call, result, { executed: true, iteration: 16 })
  assert.equal(restored.milestoneIteration(), 15)
  assert.equal(allowProgressContinuation({ ...s, reasoningRunawayRetries: 2 }, writer, {}), false)
})
