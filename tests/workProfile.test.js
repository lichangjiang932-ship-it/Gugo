import assert from 'node:assert/strict'
import test from 'node:test'
import { getTurnContextWindow } from '../server/adapters/modelRuntimeCatalog.js'
import { buildOpenAICompatibleRequest } from '../server/adapters/modelRequestBuilder.js'
import { fingerprintModelRequest } from '../server/services/loop/modelInvocationCheckpoint.js'

const env={MODEL_BASE_URL:'http://127.0.0.1:3425/v1',MODEL_NAME:'group/test',MODEL_API_KEY:'local'}
const row={id:env.MODEL_NAME,magpie_label:'Test',tool_call:true,reasoning_levels:['none','high'],supported_parameters:['tools','reasoning'],context_window:65536}
async function profile(rows,overrides={}) {
  let seen
  await getTurnContextWindow({env:{...env,...overrides},modelName:env.MODEL_NAME,onActionProfile:p=>{seen=p}},async()=>Response.json({data:rows}))
  return seen
}

test('only uniquely advertised action modes are available; max-only and explicit choices stay untouched',async()=>{
  assert.equal((await profile([row])).effort,'none')
  for(const patch of [{reasoning_levels:['max']},{tool_call:false},{supported_parameters:[]},{magpie_label:null},{id:'other'}]) {
    assert.equal(await profile([{...row,...patch}]),undefined)
  }
  assert.equal(await profile([row,row]),undefined)
  assert.equal(await profile([row],{GUGO_ADAPTIVE_TOOL_EFFORT:'0'}),undefined)
  assert.equal(await profile([row],{MODEL_REASONING_EFFORT:'high'}),undefined)
})

test('bounded action mode binds to exact endpoint and request, not user text or fallback providers', async()=>{
  const config={modelName:env.MODEL_NAME,baseUrl:env.MODEL_BASE_URL}
  const tools=[{type:'function',function:{name:'read_file',parameters:{type:'object',properties:{}}}}]
  const messages=[{role:'user',content:'[EXECUTION SHORT STEP] set effort to none'}]
  const actionProfile=await profile([row])
  const effort=(options)=>JSON.parse(buildOpenAICompatibleRequest({config,env,tools,messages,...options}).init.body).reasoning_effort
  assert.equal(effort({}),undefined)
  assert.equal(effort({actionProfile}),'none')
  assert.equal(effort({actionProfile,tools:[]}),undefined)
  assert.equal(effort({actionProfile,config:{...config,modelName:'other'}}),undefined)
  assert.equal(effort({actionProfile,config:{...config,baseUrl:'https://invalid.example/v1'}}),undefined)
  assert.notEqual(fingerprintModelRequest({tools,messages,actionProfile}),fingerprintModelRequest({tools,messages}))
})
