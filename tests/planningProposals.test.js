import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { callStreamingModelWithTools } from '../server/adapters/modelProxy.js'
import { createJobBudget } from '../server/utils/jobBudget.js'
import { parseModelProviderResponse } from '../server/adapters/modelProviderResponse.js'
import { buildOpenAICompatibleRequest } from '../server/adapters/modelRequestBuilder.js'
import { buildIncompleteTaskPresentation, incompleteCardExplainsStop } from '../src/pages/ChatSplit/chatMessages/messageRow/incompleteTaskPresentation.js'
import { getVisibleModelErrorMessage } from '../src/lib/chatFlowGuards.js'
import { translateKey } from '../src/i18n/translations.js'

const prompt = '先检查目录和两份采购数据，然后整理有效条目，核对金额并生成 PDF 汇总报告。'
const tools = SERVER_TOOL_SPECS.filter(t=>['list_directory','manage_todos','write_file','read_file'].includes(t.function.name))
const todos = ['核对输入','读取数据','检查版本','汇总结果','对照源文件'].map((content,index)=>({
  content,activeForm:content,status:index===0?'in_progress':'pending',
}))
const proposal = (id,update,patch={}) => ({id,type:'function',function:{name:'manage_todos',
  arguments:JSON.stringify({todos,update,next_tool:'list_directory',...patch})}})
const plans = () => [proposal('p1','先查看输入目录，再核对具体来源。'),proposal('p2','我先查看目录。')]
const env = {MODEL_BASE_URL:'https://model.invalid/v1', MODEL_NAME:'planning-test', MODEL_EXECUTION_REASONING_MAX_CHARS:'96000'}
const entropy = Array.from({length:250},(_,i)=>createHash('sha256').update('fixture'+i).digest('hex')).join('')

async function simulate(batch,{ stopFirst = false, providerReplay, finishReason='tool_calls', checkpoint, replies = [], runtimeBudget } = {}) {
  const calls=[],requests=[],saved=[]
  const result=await runToolsLoop({
    job:{id:'duplicate-plan',userId:'fixture',sessionId:'planning',origin:'chat',prompt,userPrompt:prompt},
    messages:[{role:'user',content:prompt}],step:{id:'step',kind:'chat'},intentMode:'execute',
    toolSpecs:tools,enableToolHooks:false,maxIters:5,runtimeBudget,
    ...(checkpoint && { loadCheckpoint: async () => structuredClone(checkpoint) }),
    saveCheckpoint:async state=>{saved.push(structuredClone(state));return true},
    requestToolApproval:async ({args})=>({proceed:true,args,approvalId:'fixture'}),
    runModel:async request=>{
      requests.push({names:request.tools.map(t=>t.function.name),history:structuredClone(request.messages),single:request.singlePhysicalAttempt,
        id:request.modelRequestId,choice:request.toolChoice})
      if (requests.length <= replies.length) {
        const reply = replies[requests.length - 1]
        if (reply instanceof Error) throw reply
        return reply
      }
      const n = replies.length ? requests.length - replies.length + 1
        : requests.length - (stopFirst ? 1 : 0) + (checkpoint ? 1 : 0)
      if (n===0) return callStreamingModelWithTools({...request,env,fetchImpl:async()=>new Response(new ReadableStream({
        start(controller) {
          const delta={reasoning_content:entropy}
          controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({choices:[{delta,finish_reason:null}]})+'\n\n'))
        },
      }),{headers:{'content-type':'text/event-stream'}})})
      if(n===1)return {toolCalls:batch,content:'',finishReason,...(providerReplay?{providerReplay}:{})}
      if(n===2)return {content:'',toolCalls:[{id:'list',function:{name:'list_directory',arguments:'{"path":"."}'}}]}
      return {content:'Inputs unavailable.',toolCalls:[]}
    },
    executeTool:async ({name,args,toolCallId})=>{calls.push({name,args,toolCallId});return {ok:true,...args}},
  })
  return {calls,requests,saved,result}
}

test('pre-action stop then duplicate plans with different public updates reaches the chosen tool once',async t=>{
  // The simulated open stream needs an explicit short-step limit to stop before dispatch.
  const key = 'MODEL_EXECUTION_SHORT_STEP_REASONING_CHARS'
  const previous = process.env[key]
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  process.env[key] = '8000'
  const batch=plans()
  const {calls,requests,saved,result}=await simulate(batch,{stopFirst:true})
  assert.equal(result.workCyclePlanning, 'succeeded')
  assert.equal(requests[1].single,true)
  assert.deepEqual(calls.map(c=>c.name),['manage_todos','list_directory'])
  assert.equal(calls[0].args.update,'我先查看目录。')
  assert.deepEqual(requests[2].names,['list_directory'])
  const hist=requests[2].history
  assert.deepEqual(hist.flatMap(m=>m.tool_calls||[]).map(c=>c.id),['p2'])
  assert.deepEqual(hist.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['p2'])
  assert.ok(saved.some(s=>s.modelInvocation?.response?.toolCalls?.length===2),'raw completed response remains recoverable')
  assert.equal(batch.length,2)
})

test('restoring the model plan reuses its constrained response and counts one executed checklist', async () => {
  const batch = plans()
  const { requests, saved } = await simulate(batch)
  assert.deepEqual(requests[0].names, ['manage_todos'])
  const checkpoint = saved.find(state => state.modelInvocation?.response?.toolCalls?.length === 2)
  assert.equal(checkpoint.completionGuards.workCyclePlanning, 'triggered')
  const resumed = await simulate(batch, { checkpoint })
  assert.deepEqual(resumed.requests[0].names, ['list_directory'])
  assert.deepEqual(resumed.calls.map(call => call.name), ['manage_todos', 'list_directory'])
  assert.equal(resumed.result.workCyclePlanning, 'succeeded')
})

test('conflicting, mixed or incomplete proposals never dispatch a subset or a hidden write',async()=>{
  const [one,two]=plans()
  const write={id:'w',function:{name:'write_file',arguments:'{"path":"private","content":"x"}'}}
  for(const batch of [[one,write],[one,proposal('p3','changed',{next_tool:'read_file'})],
    [one,proposal('p3','changed',{todos:todos.slice(1)})],[one,{...two,function:{name:'manage_todos',arguments:two.function.arguments.slice(0,-1)}}]]) {
    const {calls,result}=await simulate(batch)
    assert.equal(calls.length,0)
    assert.equal(result.code,'PLAN_RESPONSE_INVALID')
    assert.equal(result.reason,'plan_response_invalid')
  }
})

const noPlan = { content: 'I will prepare a checklist.', toolCalls: [], finishReason: 'stop' }
const validPlan = { content: '', toolCalls: [plans()[0]], finishReason: 'tool_calls' }

test('settled conflicting checklist proposals correct once, including an unoffered advisory hint', async () => {
  const batch = [
    proposal('first', 'First approach', { next_tool: 'search_tools', todos: todos.slice(0, 3) }),
    proposal('second', 'Another approach', { next_tool: 'search_tools', todos: todos.slice(0, 1) }),
  ]
  const reply = { content: '', toolCalls: batch, finishReason: 'tool_calls' }
  const { requests, calls, saved, result } = await simulate([], { replies: [reply, validPlan] })
  assert.deepEqual(requests.slice(0, 3).map(r => r.names), [['manage_todos'], ['manage_todos'], ['list_directory']])
  assert.notEqual(requests[0].id, requests[1].id)
  assert.equal(requests[1].single, true)
  assert.equal(requests[1].choice, undefined)
  assert.match(requests[1].history.at(-1).content, /conflicting checklists/)
  assert.equal(result.workCyclePlanning, 'succeeded')
  assert.deepEqual(calls.map(c => c.toolCallId), ['p1', 'list'])
  const original = saved.find(s => s.modelInvocation?.id === requests[0].id && s.modelInvocation.status === 'completed')
  assert.deepEqual(original.modelInvocation.response.toolCalls, batch)
  assert.equal(original.toolCalls.length, 0)
  const corrected = saved.find(s => s.modelInvocation?.id === requests[1].id && s.modelInvocation.status === 'completed')
  assert.ok(corrected)
  const resumed = await simulate([], { checkpoint: corrected })
  assert.deepEqual(resumed.requests[0].names, ['list_directory'])
  assert.deepEqual(resumed.calls.map(c => c.toolCallId), ['p1', 'list'])
  const pending = saved.find(s => s.modelInvocation?.id === requests[1].id && s.modelInvocation.status === 'in_flight')
  assert.ok(pending)
  await assert.rejects(simulate([], { checkpoint: pending }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' })
})

test('conflicting repeated, malformed, mixed and underbudget planning responses remain bounded', async () => {
  const batch = [proposal('first', 'First', { todos: todos.slice(0, 3) }), proposal('second', 'Second', { todos: todos.slice(0, 1) })]
  const reply = { content: '', toolCalls: batch, finishReason: 'tool_calls' }
  const repeated = await simulate([], { replies: [reply, reply] })
  assert.equal(repeated.requests.length, 2)
  assert.equal(repeated.calls.length, 0)
  assert.equal(repeated.result.code, 'PLAN_RESPONSE_INVALID')
  for (const options of [
    { replies: [{ ...reply, finishReason: 'length' }] },
    { replies: [{ ...reply, truncated: true }] },
    { replies: [{ ...reply, status: 'incomplete' }] },
    { replies: [{ ...reply, finishReason: undefined, stop_reason: 'content_filter' }] },
    { replies: [reply], runtimeBudget: createJobBudget({ maxModelCalls: 4 }) },
    { replies: [{ ...reply, toolCalls: [batch[0], proposal('invalid', 'Invalid', { todos: 'content' })] }] },
    { replies: [{ ...reply, toolCalls: [batch[0], { id: 'mixed', function: { name: 'write_file', arguments: '{"path":"x","content":"x"}' } }] }] },
  ]) {
    const { requests, calls, result } = await simulate([], options)
    assert.equal(requests.length, 1)
    assert.equal(calls.length, 0)
    assert.equal(result.code, 'PLAN_RESPONSE_INVALID')
  }
})

test('valid single or equivalent plans project only an unsupported advisory hint to auto', async () => {
  for (const batch of [
    [proposal('one', 'Proceed', { next_tool: 'search_tools' })],
    [proposal('one', 'Proceed', { next_tool: 'search_tools' }), proposal('two', 'Proceed again', { next_tool: 'search_tools' })],
  ]) {
    const { calls, requests, saved } = await simulate(batch)
    assert.equal(calls[0].name, 'manage_todos')
    assert.equal(calls[0].args.next_tool, 'auto')
    assert.deepEqual(calls[0].args.todos, todos)
    assert.equal(calls[0].toolCallId, batch.at(-1).id)
    assert.notDeepEqual(requests[1].names, ['manage_todos'])
    const checkpoint = saved.find(s => s.modelInvocation?.response?.toolCalls?.[0]?.id === 'one' && s.modelInvocation.status === 'completed')
    assert.equal(JSON.parse(checkpoint.modelInvocation.response.toolCalls[0].function.arguments).next_tool, 'search_tools')
    const resumed = await simulate(batch, { checkpoint })
    assert.equal(resumed.calls[0].args.next_tool, 'auto')
  }
})

test('compatibility text-tool normalization is followed by planning projection', async () => {
  const batch = plans()
  const content = batch.map(call => '<tool_call>' + JSON.stringify(call.function) + '</tool_call>').join('')
  const reply = { content, toolCalls: [], finishReason: 'stop' }
  const { requests, calls } = await simulate([], { replies: [reply] })
  assert.deepEqual(calls.map(c => c.name), ['manage_todos', 'list_directory'])
  assert.match(calls[0].toolCallId, /^text-tool-duplicate-plan-i1-c1$/u)
  assert.equal(calls[0].args.update, JSON.parse(batch[1].function.arguments).update)
  assert.deepEqual(requests[1].names, ['list_directory'])
})

test('incomplete compatibility batches never execute their parseable subset', async () => {
  const complete = '<tool_call>' + JSON.stringify(plans()[0].function) + '</tool_call>'
  for (const content of [
    complete + '<tool_call>{"name":"write_file","arguments":}</tool_call>',
    complete + '<tool_call>' + JSON.stringify(plans()[1].function),
  ]) {
    const { calls, requests, result } = await simulate([], { replies: [{ content, toolCalls: [], finishReason: 'stop' }] })
    assert.equal(calls.length, 0)
    assert.equal(requests.length, 1)
    assert.equal(result.code, 'PLAN_RESPONSE_INVALID')
  }
})

const input = JSON.parse(validPlan.toolCalls[0].function.arguments)
for (const [kind, data, corrected] of [
  ['openai', { choices: [{ finish_reason: 'stop', message: { content: noPlan.content } }] },
    { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: validPlan.toolCalls } }] }],
  ['anthropic', { stop_reason: 'end_turn', content: [{ type: 'text', text: noPlan.content }] },
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'p1', name: 'manage_todos', input }] }],
  ['gemini', { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: noPlan.content }] } }] },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'manage_todos', args: input } }] } }] }],
]) {
  test(kind + ' text-only plan gets one scoped correction before the selected read', async () => {
    const first = parseModelProviderResponse(data, { kind })
    const second = parseModelProviderResponse(corrected, { kind })
    const { requests, calls, result } = await simulate([], { replies: [first, second] })
    assert.equal(result.workCyclePlanning, 'succeeded')
    assert.deepEqual(requests.slice(0, 3).map(r => r.names), [['manage_todos'], ['manage_todos'], ['list_directory']])
    assert.equal(requests[1].single, true)
    assert.equal(requests[1].choice, undefined)
    assert.notEqual(requests[0].id, requests[1].id)
    const correction = JSON.stringify(requests[1].history)
    assert.ok(!correction.includes(noPlan.content))
    assert.ok(correction.length < JSON.stringify(requests[0].history).length)
    assert.deepEqual(calls.map(c => c.name), ['manage_todos', 'list_directory'])
  })
}

test('a second empty plan stops, including after restoring the corrected response', async () => {
  const { requests, calls, saved, result } = await simulate([], { replies: [noPlan, noPlan] })
  assert.equal(requests.length, 2)
  assert.equal(calls.length, 0)
  assert.equal(result.code, 'PLAN_RESPONSE_INVALID')
  const checkpoint = saved.find(s => s.modelInvocation?.id === requests[1].id && s.modelInvocation.status === 'completed')
  assert.ok(checkpoint)
  const resumed = await simulate([], { checkpoint })
  assert.equal(resumed.requests.length, 0)
  assert.equal(resumed.result.code, 'PLAN_RESPONSE_INVALID')
})

test('restoring a settled correction consumes the saved call once and never resends the plan', async () => {
  const { requests, saved } = await simulate([], { replies: [noPlan, validPlan] })
  const correction = saved.filter(s => s.modelInvocation?.id === requests[1].id)
  const checkpoint = correction.find(s => s.modelInvocation.status === 'completed')
  assert.ok(checkpoint)
  const resumed = await simulate([], { checkpoint })
  assert.deepEqual(resumed.requests[0].names, ['list_directory'])
  assert.deepEqual(resumed.calls.map(c => c.name), ['manage_todos', 'list_directory'])
  const pending = correction.find(s => s.modelInvocation.status === 'in_flight')
  assert.ok(pending)
  await assert.rejects(simulate([], { checkpoint: pending }), { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' })
})

test('truncation, filtered output and insufficient remaining budget never trigger a correction', async () => {
  for (const options of [
    { replies: [{ ...noPlan, finishReason: 'length' }] },
    { replies: [{ ...noPlan, finishReason: 'content_filter' }] },
    { replies: [noPlan], runtimeBudget: createJobBudget({ maxModelCalls: 4 }) },
  ]) {
    const { requests, calls, result } = await simulate([], options)
    assert.equal(requests.length, 1)
    assert.equal(calls.length, 0)
    assert.equal(result.code, 'PLAN_RESPONSE_INVALID')
  }
})

test('a mixed correction is rejected as a whole without another request', async () => {
  const mixed = { ...validPlan, toolCalls: [...validPlan.toolCalls, { id: 'w', function: { name: 'write_file', arguments: '{}' } }] }
  const { calls, requests, result } = await simulate([], { replies: [noPlan, mixed] })
  assert.equal(requests.length, 2)
  assert.equal(calls.length, 0)
  assert.equal(result.code, 'PLAN_RESPONSE_INVALID')
})

test('a forced choice rejection permits only the same catalog without forced selection', async () => {
  for (const message of ['tool_choice is unsupported', 'tool_choice cannot be used with extended thinking']) {
    const rejection = Object.assign(new Error(message), { status: 400, modelRequestOutcome: 'failed' })
    const { requests, calls } = await simulate([], { replies: [rejection, validPlan] })
    assert.deepEqual(requests.slice(0, 2).map(r => r.names), [['manage_todos'], ['manage_todos']])
    assert.equal(requests[0].choice.function.name, 'manage_todos')
    assert.equal(requests[1].choice, undefined)
    assert.deepEqual(calls.map(c => c.name), ['manage_todos', 'list_directory'])
  }
})

test('an uncertain request cannot trigger tool choice fallback', async () => {
  const error = Object.assign(new Error('unsupported tool_choice'), {
    status: 400, code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', unsafeToReplay: true,
  })
  await assert.rejects(simulate([], { replies: [error, validPlan] }), { code: error.code })
})

test('ambiguous, aborted and partial responses never qualify as forced choice rejections', async () => {
  for (const detail of [
    { code: 'ECONNRESET' },
    { code: 'CANCELLED', name: 'AbortError', status: 400 },
    { code: 'PARTIAL', partialModelResult: validPlan, status: 422 },
    { code: 'UNKNOWN', modelRequestOutcome: 'unknown', status: 400 },
  ]) {
    const error = Object.assign(new Error('unsupported tool_choice'), detail)
    await assert.rejects(simulate([], { replies: [error, validPlan] }), { code: error.code })
  }
})

test('a budget exception cannot dispatch a partial mixed planning batch', async () => {
  const write = { id: 'bad', function: { name: 'write_file', arguments: '{"path":"private","content":"x"}' } }
  const error = Object.assign(new Error('budget exceeded'), {
    code: 'MODEL_BUDGET_EXCEEDED', partialModelResult: { content: '', toolCalls: [plans()[0], write] },
  })
  const { calls, result } = await simulate([], { replies: [error] })
  assert.equal(calls.length, 0)
  assert.equal(result.code, 'PLAN_RESPONSE_INVALID')
})

test('planning-only requests opt out of parallel proposals without disabling parallel reads',()=>{
  const wire=(name,parallel=true)=>JSON.parse(buildOpenAICompatibleRequest({messages:[{role:'user',content:prompt}],
    tools:tools.filter(t=>t.function.name===name),profile:{supportsTools:true,supportsParallelTools:parallel},
    config:{baseUrl:env.MODEL_BASE_URL,modelName:env.MODEL_NAME},env}).init.body)
  assert.equal(wire('manage_todos').parallel_tool_calls,false)
  assert.equal(wire('list_directory').parallel_tool_calls,true)
  assert.equal(Object.hasOwn(wire('manage_todos',false),'parallel_tool_calls'),false)
})

test('old and new scope rejection records explain the rejected batch, not missing write evidence',()=>{
  for(const incompleteReason of ['execution_evidence_missing','plan_response_invalid']){
    const failure={code:'PLAN_RESPONSE_INVALID',incompleteReason,missingRequirements:['execution_evidence'],retryable:true}
    const msg={role:'assistant',content:'',meta:{failed:true,serverFailure:failure}}
    assert.equal(incompleteCardExplainsStop(failure),true)
    for(const lang of ['zh','en']){
      const t=key=>translateKey(key,lang)
      const presentation=buildIncompleteTaskPresentation(msg,t)
      assert.match(presentation.reason,/未执行本批|batch was not executed/i)
      assert.doesNotMatch(presentation.missing.join(' '),/修改目标|requested change/)
      assert.notEqual(getVisibleModelErrorMessage(msg,t),t('errors.chatFailure'))
    }
  }
})
