import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'
import { callStreamingModelWithTools } from '../server/adapters/modelProxy.js'
import { buildOpenAICompatibleRequest } from '../server/adapters/modelRequestBuilder.js'
import { buildIncompleteTaskPresentation, incompleteCardExplainsStop } from '../src/pages/ChatSplit/chatMessages/messageRow/incompleteTaskPresentation.js'
import { getVisibleModelErrorMessage } from '../src/lib/chatFlowGuards.js'
import { translateKey } from '../src/i18n/translations.js'

const prompt = '先检查目录和两份采购数据，然后整理有效条目，核对金额并生成汇总文件。'
const tools = SERVER_TOOL_SPECS.filter(t=>['list_directory','manage_todos','write_file','read_file'].includes(t.function.name))
const todos = ['核对输入','读取数据','检查版本','汇总结果','对照源文件'].map((content,index)=>({
  content,activeForm:content,status:index===0?'in_progress':'pending',
}))
const proposal = (id,update,patch={}) => ({id,type:'function',function:{name:'manage_todos',
  arguments:JSON.stringify({todos,update,next_tool:'list_directory',...patch})}})
const plans = () => [proposal('p1','先查看输入目录，再核对具体来源。'),proposal('p2','我先查看目录。')]
const env = {MODEL_BASE_URL:'https://model.invalid/v1', MODEL_NAME:'planning-test', MODEL_EXECUTION_REASONING_MAX_CHARS:'96000'}
const entropy = Array.from({length:250},(_,i)=>createHash('sha256').update('fixture'+i).digest('hex')).join('')

async function simulate(batch,{ stopFirst = false, providerReplay, finishReason='tool_calls' } = {}) {
  const calls=[],requests=[],saved=[]
  const result=await runToolsLoop({
    job:{id:'duplicate-plan',userId:'fixture',sessionId:'planning',origin:'chat',prompt,userPrompt:prompt},
    messages:[{role:'user',content:prompt}],step:{id:'step',kind:'chat'},intentMode:'execute',
    toolSpecs:tools,enableToolHooks:false,maxIters:5,
    saveCheckpoint:async state=>{saved.push(structuredClone(state));return true},
    requestToolApproval:async ({args})=>({proceed:true,args,approvalId:'fixture'}),
    runModel:async request=>{
      requests.push({names:request.tools.map(t=>t.function.name),history:structuredClone(request.messages),single:request.singlePhysicalAttempt})
      const n=requests.length-(stopFirst?1:0)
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

test('pre-action stop then duplicate plans with different public updates reaches the chosen tool once',async()=>{
  const batch=plans()
  const {calls,requests,saved}=await simulate(batch,{stopFirst:true})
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
