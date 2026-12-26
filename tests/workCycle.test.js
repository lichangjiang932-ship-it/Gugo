import test from 'node:test'
import assert from 'node:assert/strict'
import { runToolLoop } from '../server/services/toolLoopRuntime.js'
import { createJobBudget } from '../server/utils/jobBudget.js'
import { needsPlan, workCycle, cycleTools, matchesCycleScope, planningRates } from '../server/services/loop/workCycle.js'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { storeDraft, expandDraft, projectDrafts } from '../server/services/loop/textDraft.js'
import { selectChatToolSpecs } from '../server/services/chatToolSelection.js'
import { selectJobToolSpecs } from '../server/services/loop/heuristics/toolSelection.js'
import { SERVER_TOOL_SPECS } from '../server/services/toolLoopRuntime.js'
import { assertHtmlRenderConsole } from '../server/services/windowsVisualRenderer.js'

const prompts = [
  '先检查导入器的字段映射，然后修复两个模块里的日期转换，最后运行测试并核对空值。',
  'Audit the current data model, then migrate all affected callers and verify with the full test suite.',
  '生成一个单文件、自包含的 HTML 页面，用原生 JavaScript 实现多种动画联动。' +
    '背景与远景分层，必须检查光照、视差、昼夜循环。'.repeat(20),
  '整理多个部门的采购记录，检查缺失项、汇总每月成本，生成报告并核对总数。',
]
const specs = SERVER_TOOL_SPECS.filter(t=>['manage_todos','read_file','write_file','draft_text'].includes(t.function.name))
const state = () => ({job:{origin:'chat', id:'turn-a'},executionIntentText:prompts[0],directExecutionRequested:true,
  activeToolSpecs:specs,iter:0,maxIters:10,convo:[{role:'user',content:prompts[0]}]})
const todos = ['核对来源','整理目标','验证结果'].map((content,i)=>({content,activeForm:content,status:i?'pending':'in_progress'}))

test('composed artifacts and explicitly dependent execution require planning, subject to scope and budget', () => {
  assert.deepEqual(prompts.map(text => needsPlan(text)), [true, true, true, false])
  for (const prompt of prompts.slice(0, 2)) {
    assert.equal(workCycle({ ...state(), executionIntentText: prompt }, specs)?.mode, 'plan')
    assert.ok(selectChatToolSpecs({ specs: SERVER_TOOL_SPECS, userPrompt: prompt, intentMode: 'execute' }).some(t => t.function.name === 'manage_todos'))
  }
  assert.equal(needsPlan('No plan. Inspect multiple modules, fix them and run tests.'), false)
  for (const prompt of ['生成一个 PDF 报告。', 'Create an Excel workbook.', '制作一份 PPTX 演示文稿。']) {
    assert.equal(needsPlan(prompt), true, prompt)
  }
  for (const prompt of ['读取 notes.txt','Rename x to y','修改模块 user-test.js 并验证。','你好','Run npm test','Fix app.js and run npm test.','只改这一行，不要列计划，先删除再保存']) assert.equal(needsPlan(prompt),false)
  const s = { ...state(), executionIntentText: prompts[2] }
  assert.equal(workCycle(s,specs)?.mode,'plan')
  for (const patch of [{approvalMode:'plan'},{intentMode:'answer'},{explicitReadOnlyConstraint:true},{explicitToolFree:true},
    {goalPlanBinding:{planId:'g'}},{maxIters:2},{iter:1},{job:{origin:'job'}},{budget:{snapshot:()=>({maxModelCalls:5,modelCalls:4})}}]) {
    assert.equal(workCycle({...s,...patch},specs),null)
  }
  assert.equal(workCycle(s,specs.filter(t=>t.function.name!=='manage_todos')),null)
  assert.deepEqual(cycleTools(specs,workCycle(s,specs)).map(t=>t.function.name),['manage_todos'])
  assert.ok(selectChatToolSpecs({specs:SERVER_TOOL_SPECS,userPrompt:prompts[2],intentMode:'execute'}).some(t=>t.function.name==='manage_todos'))
})

test('planning distinguishes explicit opt-outs from words in the requested content', () => {
  assert.equal(needsPlan('Create a PDF report on companies with no plans to expand.'), true)
  assert.equal(needsPlan('Create a PDF with the title "No plan".'), true)
  assert.equal(needsPlan('No plan, create a PDF report.'), false)
  assert.equal(needsPlan('跳过计划，制作一份 PPTX 演示文稿。'), false)
  assert.equal(needsPlan('Generate a marketing image.'), false)
})

test('ordinary tasks leave planning to the model regardless of length, checklist or sequencing', () => {
  assert.equal(needsPlan('修改 app.js。背景说明。' + '这是已有模块的背景。'.repeat(40)), false)
  assert.equal(needsPlan('修改标题，必须简洁，必须准确，必须易懂。'), false)
  assert.equal(needsPlan('先列计划，再改标题。'), false)
  assert.equal(needsPlan('Please make a plan before editing the title.'), false)
  assert.equal(needsPlan('修改 app.js。验收标准：命名清晰。'), false)
  assert.equal(needsPlan('Do not create a plan. Edit the title.'), false)
  assert.equal(needsPlan('不要列计划。先检查，然后修改，最后验证。'), false)
  assert.equal(needsPlan('Deliverables\n- Header\n- Footer\n- Sidebar'), false)
})

test('terminal planning samples distinguish skipped and invalid plans without dispatching tools', async () => {
  async function run(prompt) {
    return runToolLoop({
      job: { id: 'planning-sample', sessionId: 'cycle', userId: 'fixture', origin: 'chat', prompt, userPrompt: prompt },
      step: { id: 'step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }], toolSpecs: specs,
      maxIters: 5, intentMode: 'execute', enableToolHooks: false,
      runModel: async () => ({ content: 'Blocked', toolCalls: [] }),
      executeTool: async () => assert.fail('unexpected dispatch'),
    })
  }
  const skipped = await run('读取 notes.txt')
  const invalid = await run('生成一个 PDF 报告。')
  assert.equal(skipped.workCyclePlanning, 'skipped')
  assert.equal(invalid.reason, 'plan_response_invalid')
  assert.equal(invalid.workCyclePlanning, 'triggered')
  assert.deepEqual(planningRates([{}, skipped, invalid, { workCyclePlanning: 'succeeded' }]), {
    eligible: 3, triggered: 2, succeeded: 1, triggerRate: 2 / 3, successRate: 0.5,
  })
  assert.equal(planningRates([]).triggerRate, null)
  assert.equal(planningRates([skipped]).successRate, null)
})

test('only an executed initial checklist can convert a planning attempt to success', () => {
  const work = createTaskWork()
  work.recordPlanning(true)
  const call = { name: 'manage_todos', args: { todos } }
  for (const result of [{ ok: false }, { ok: true, denied: true }, { ok: true, dryRun: true },
    { ok: true, todos: [] }, { ok: true, truncated: true }]) {
    work.observe(call, result, { iteration: 0, executed: true })
    assert.equal(work.planningStatus(), 'triggered')
  }
  work.observe(call, { ok: true }, { iteration: 0, executed: false })
  work.observe(call, { ok: true }, { iteration: 1, executed: true })
  assert.equal(work.planningStatus(), 'triggered')
  const restored = createTaskWork({ guards: work.snapshot() })
  restored.recordPlanning(false)
  assert.equal(restored.planningStatus(), 'triggered')
})

test('explicit single short-text creation with readback takes the fast path, not a planning-only model request', () => {
  const trivial = [
    'Create retry-output.txt in the current workspace containing exactly CLI_MODEL_RETRY_OUTPUT_VERIFIED_EXACTLY_ONCE. Then reopen it with read_file, verify its text and report CLI_MODEL_RETRY_TASK_COMPLETED.',
    'Please create notes/hello.txt with the exact text "Hello world". Then read it back and verify its content.',
    '请在当前工作区新建 hello.txt，内容为“你好，世界”。然后读回并核对内容。',
    '创建 notes/hello.md，写入 `OK`。然后用 read_file 读回并验证内容。',
  ]
  for (const prompt of trivial) {
    assert.equal(needsPlan(prompt), false, prompt)
    const local = { ...state(), executionIntentText: prompt }
    assert.equal(workCycle(local, specs), null, prompt)
    const selected = selectChatToolSpecs({ specs: SERVER_TOOL_SPECS, userPrompt: prompt })
    assert.ok(selected.some(tool => tool.function.name === 'write_file'), prompt)
    assert.ok(selected.some(tool => tool.function.name === 'read_file'), prompt)
  }

  for (const prompt of [
    'Create one.txt containing exactly ONE. Then verify the output and create two.txt.',
    'Create one.txt containing exactly ONE. Then reread it and verify it, then publish it.',
    'Create one.txt containing exactly ONE. Then run npm test and verify its results.',
    'Create one.txt containing exactly ONE. Then read different.txt and verify its content.',
    'Create ../one.txt containing exactly ONE. Then reopen it, verify its text and publish it.',
    'Create one.txt containing exactly ' + 'x'.repeat(200) + '. Then read it back and verify its content.',
    'The quoted example is "Create one.txt containing exactly ONE. Then reopen it and verify its text." Please compare it with the second workflow and summarize.',
    '创建 a.txt，内容为“甲”。然后读回并核对内容；接着创建 b.txt 并发布。',
  ]) assert.equal(needsPlan(prompt), false, prompt)
})

function pageCycle(prompt, entries, remaining = 12, overrides = {}) {
  const parts = new Map(entries)
  const job = { ...state().job, modelName: 'example', actionProfile: { model: 'example', fixedEffort: 'max' } }
  const [key, text] = entries.at(-1) || []
  const last = { role: 'tool', name: 'draft_text', content: JSON.stringify(storeDraft({ key, text }, job.id)) }
  return workCycle({ ...state(), job, executionIntentText: prompt, iter: entries.length ? entries.length + 1 : 0,
    maxIters: 40, budget: { snapshot: () => ({ maxModelCalls: 20, modelCalls: 20 - remaining }) },
    expectedArtifactTools: new Set(['create_html_app']), requiresPersistedArtifact: true,
    artifactDelivery: { target: 'standalone' }, convo: [last],
    taskWork: { todos: () => entries.length ? todos : [], draftParts: () => parts }, ...overrides,
  }, specs)
}

test('a bound standalone deliverable drives planning and drafting independently of language or medium', () => {
  const head = [['page_head', '<html><body>']]
  const prompt = '生成一个独立 HTML 网站，只用 Canvas，禁止使用 SVG'
  const part = pageCycle(prompt, head).pagePart
  assert.equal(part.key, 'page_body')
  assert.doesNotMatch(part.task, /svg|viewBox/i)
  assert.equal(pageCycle('離線の作品を作ってください', []).mode, 'plan')
  assert.deepEqual(pageCycle('離線の作品を作ってください', head).pagePart, part)
  assert.equal(pageCycle('生成 HTML 页面，不要列计划', []), null)
  const complete = [...head, ['page_body', '<main>Done</main></body></html>']]
  assert.equal(pageCycle(prompt, complete).pagePart, null)
  assert.deepEqual(pageCycle(prompt, complete).pageKeys, ['page_head', 'page_body'])
})

test('draft stages leave publication room and only advance on a matching private receipt', () => {
  const prompt = '生成独立 HTML 页面，用 SVG 绘制示意图'
  const entries = [['page_head', '<html><body>'], ['page_body', '<svg>'], ['page_background', '<rect/>']]
  const next = pageCycle(prompt, entries)
  assert.equal(next.pagePart.key, 'page_section_2')
  assert.equal(matchesCycleScope(next, [{ name: 'draft_text' }, { name: 'draft_text' }]), false)
  assert.equal(pageCycle(prompt, entries, 4).pagePart.key, 'page_end')
  assert.equal(pageCycle(prompt, entries, 3).pagePart, null)
  for (const patch of [{ viewOnly: true }, { executed: false }, { digest: 'changed' }, { denied: true }]) {
    const receipt = { ...storeDraft({ key: 'page_background', text: '<rect/>' }, 'turn-a'), ...patch }
    const convo = [{ role: 'tool', name: 'draft_text', content: JSON.stringify(receipt) }]
    assert.equal(pageCycle(prompt, entries, 10, { convo }).pagePart, null)
  }
})

test('a failed plan or insufficient budget cannot force another private draft call', () => {
  const start = (remaining, result) => pageCycle('生成一个 HTML 网页', [], remaining, {
    iter: 1, taskWork: { todos: () => todos, draftParts: () => new Map() },
    convo: [{ role: 'tool', name: 'manage_todos', content: JSON.stringify(result) }],
  })
  const plan = { ok: true, next_tool: 'draft_text' }
  assert.equal(start(5, plan).pagePart.key, 'page_head')
  for (const cycle of [start(4, plan), start(9, { ...plan, interrupted: true }), start(9, { ok: false })]) {
    assert.equal(cycle.pagePart, null)
    assert.equal(cycle.focus, null)
    assert.ok(cycleTools(specs, cycle).some(spec => spec.function.name === 'write_file'))
  }
})

test('short SVG website order plans first, drafts one part and observes the receipt before publishing', async () => {
  const prompt = '用svg画一个鹈鹕骑自行车的html网站'
  const profile = { model: 'example', baseUrl: 'https://example.invalid', effort: 'none' }
  const tools = selectJobToolSpecs({ origin: 'chat', userPrompt: prompt, loopPolicyMode: 'light' })
  const names = tools.map(t => t.function.name)
  assert.ok(names.includes('manage_todos') && names.includes('draft_text'), names.join(','))
  assert.ok(!names.includes('list_directory'))
  const requests = []
  const calls = []
  const steps = ['设计 SVG 骨架', '实现骑行动画', '检查渲染并交付 HTML']
    .map((content, i) => ({ content, activeForm: content, status: i ? 'pending' : 'in_progress' }))
  const reply = (name, args) => ({ toolCalls: [{ id: 'step-' + requests.length, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] })
  await runToolLoop({
    job: { id: 'short-web', sessionId: 'short-session', userId: 'fixture', origin: 'chat',
      prompt, userPrompt: prompt, actionProfile: profile },
    step: { id: 'step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    toolSpecs: tools, intentMode: 'auto', loopPolicyMode: 'light', maxIters: 8, enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture' }),
    runModel: async req => {
      requests.push({ names: req.tools.map(t => t.function.name), choice: req.toolChoice?.function?.name,
        profile: req.actionProfile, limit: req.reasoningStepMaxChars, prompt: req.messages.at(-1)?.content })
      if (requests.length === 1) return reply('manage_todos', { todos: steps, update: '先拆解骑行动画。', next_tool: 'auto' })
      if (requests.length === 2) return reply('draft_text', { key: 'scene', text: '<svg></svg>' })
      return { content: 'Blocked', toolCalls: [] }
    },
    executeTool: async ({ name, args }) => {
      calls.push(name)
      return name === 'draft_text' ? storeDraft(args, 'short-web') : { ok: true, ...args }
    },
  })
  assert.deepEqual(requests[0].names, ['manage_todos'])
  assert.equal(requests[0].choice, 'manage_todos')
  assert.deepEqual(requests[0].profile, profile)
  assert.equal(requests[0].limit, undefined)
  assert.deepEqual(requests[1].names, ['draft_text'])
  assert.deepEqual(calls.slice(0, 2), ['manage_todos', 'draft_text'])
  assert.ok(requests[2].names.includes('create_html_app'))
  assert.match(requests[2].prompt, /receipts/)
})

test('model supplies the plan, first action and revision; a plan has no file authority', async () => {
  const prompt=prompts[0], calls=[], requests=[]
  const response=(name,args)=>({content:'',toolCalls:[{id:'call'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]})
  const result = await runToolLoop({
    job:{id:'work-cycle',sessionId:'cycle',userId:'fixture',origin:'chat',prompt,userPrompt:prompt},
    step:{id:'step',kind:'chat'},messages:[{role:'user',content:prompt}],toolSpecs:specs,
    maxIters:5,intentMode:'execute',enableToolHooks:false,
    requestToolApproval:async({args})=>({proceed:true,args,approvalId:'fixture'}),
    runModel:async req=>{
      requests.push({names:req.tools.map(t=>t.function.name),last:req.messages.at(-1)?.content})
      if(requests.length===1)return response('manage_todos',{todos,update:'先核对当前映射，再改动数据转换。',next_tool:'read_file'})
      if(requests.length===2)return response('read_file',{path:'mapping.js'})
      if(requests.length===3)return response('manage_todos',{todos:[{...todos[0],status:'completed'},{...todos[1],content:'改用 UTC 并检查空字符串',status:'in_progress'},todos[2]]})
      return {content:'Blocked',toolCalls:[]}
    },
    executeTool:async({name,args})=>{calls.push(name);return {ok:true,...args,content:'sample'}}
  })
  assert.deepEqual(requests[0].names, ['manage_todos'])
  assert.match(requests[0].last, /brief working plan/)
  assert.deepEqual(calls.slice(0,3),['manage_todos','read_file','manage_todos'])
  assert.deepEqual(requests[1].names,['read_file'])
  assert.ok(requests[2].names.includes('manage_todos'))
  assert.match(requests[3].last,/改用 UTC/)
  assert.equal(result.workCyclePlanning, 'succeeded')
})

test('recovery consumes the saved plan and penultimate action with their original tool scopes', async () => {
  const prompt = prompts[1]
  const base = {
    job: { id: 'cycle-budget', sessionId: 'cycle-budget', userId: 'fixture', origin: 'chat', prompt, userPrompt: prompt },
    step: { id: 'step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }], toolSpecs: specs,
    maxIters: 5, intentMode: 'execute', enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture' }),
  }
  const checkpoints = []
  const requests = []
  const reply = (id, name, args) => ({
    content: '', toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  })
  const responses = [
    reply('plan', 'manage_todos', { todos, update: 'Inspect the mapping.', next_tool: 'read_file' }),
    reply('read', 'read_file', { path: 'mapping.js' }),
    reply('other', 'read_file', { path: 'other.js' }),
    { content: 'Blocked', toolCalls: [] },
  ]
  await runToolLoop({
    ...base, runtimeBudget: createJobBudget({ maxModelCalls: 4 }),
    saveCheckpoint: async (checkpoint, meta) => {
      if (meta.boundary === 'model-response') checkpoints.push(structuredClone(checkpoint))
      return true
    },
    runModel: async request => {
      requests.push(request)
      return responses[requests.length - 1]
    },
    executeTool: async ({ args }) => ({ ok: true, ...args, content: 'sample' }),
  })
  assert.deepEqual(requests[0].tools.map(tool => tool.function.name), ['manage_todos'])
  assert.equal(requests[0].toolChoice?.function?.name, 'manage_todos')
  assert.ok(requests[2].tools.length)
  assert.deepEqual(requests[3].tools, [])
  for (const index of [0, 2]) {
    const checkpoint = checkpoints[index]
    const actions = []
    const sent = []
    const resume = {
      ...base,
      loadCheckpoint: async () => structuredClone(checkpoint),
      saveCheckpoint: async () => true,
      executeTool: async ({ name, args }) => {
        actions.push(name)
        return { ok: true, ...args, content: 'sample' }
      },
      runModel: async request => {
        sent.push(request)
        return responses[index + sent.length]
      },
    }
    const resumed = await runToolLoop(resume)
    assert.equal(resumed.workCyclePlanning, 'succeeded')
    assert.equal(actions[0], index === 0 ? 'manage_todos' : 'read_file')
    assert.equal(sent.length, 3 - index)
    assert.ok(sent.every(req => req.modelRequestId !== checkpoint.modelInvocation.id))
    assert.deepEqual(sent.at(-1).tools, [])
    const pending = structuredClone(checkpoint)
    pending.modelInvocation.status = 'in_flight'
    delete pending.modelInvocation.response
    delete pending.modelInvocation.usageApplied
    await assert.rejects(runToolLoop({ ...resume, loadCheckpoint: async () => pending }), {
      code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', modelRequestId: checkpoint.modelInvocation.id,
    })
    const altered = structuredClone(checkpoint)
    altered.messages[0].content += ' different input'
    await assert.rejects(runToolLoop({ ...resume, loadCheckpoint: async () => altered }), {
      code: 'MODEL_REQUEST_CONTEXT_DRIFT',
    })
    const changedTools = specs.map(tool => ({
      ...tool, function: { ...tool.function, description: 'Changed tool contract' },
    }))
    await assert.rejects(runToolLoop({ ...resume, toolSpecs: changedTools }), { code: 'MODEL_REQUEST_CONTEXT_DRIFT' })
    assert.equal(sent.length, 3 - index)
  }
})

test('draft references require paired current-turn receipts and expand before approval, never in commands or paths',()=>{
  const s=state()
  for(const [key,text] of [['intro','hello '],['notes','world']]){
    const args={key,text}
    s.convo.push({role:'assistant',tool_calls:[{id:key,function:{name:'draft_text',arguments:JSON.stringify(args)}}]},
      {role:'tool',name:'draft_text',tool_call_id:key,content:JSON.stringify(storeDraft(args,s.job.id))})
  }
  const call={name:'write_file',args:{path:'@draft(intro)',content:'@draft(intro,notes)'}}
  const out=expandDraft(s,call)
  assert.equal(out.args.content,'hello world')
  assert.equal(out.args.path,call.args.path)
  assert.deepEqual(JSON.parse(out.argumentsText),out.args)
  const cmd={name:'bash_exec',args:{command:'@draft(intro)'}}
  assert.equal(expandDraft(s,cmd),cmd)
  for(const alter of [x=>{x.job.id='other'},x=>x.convo.push({role:'user'}),x=>{x.convo[2].content='{"ok":false}'},
    x=>{x.convo[2].tool_call_id='oops'},x=>{x.convo[1].tool_calls[0].function.arguments='{}'},
    x=>{x.activeToolSpecs=[]},x=>{x.appliedSteeringIds=new Set(['steer'])}]) {
    const changed=structuredClone(s)
    alter(changed)
    assert.equal(expandDraft(changed,call).parseError?.code,'DRAFT_UNAVAILABLE')
  }
})

test('batches independent reads while rejecting mixed actions and repeated plans',()=>{
  const focus={mode:'act',focus:'read_file'}
  assert.equal(matchesCycleScope(focus,[{name:'read_file'},{function:{name:'read_file'}}]),true)
  assert.equal(matchesCycleScope(focus,[{name:'read_file'},{name:'write_file'}]),false)
  assert.equal(matchesCycleScope({mode:'plan'},[{name:'manage_todos'},{name:'manage_todos'}]),false)
  assert.equal(matchesCycleScope({mode:'plan'},[{name:'write_file'}]),false)
})

test('projection saves context but publication still expands the whole draft; provider-bound messages stay intact',()=>{
  const s=state(), args={key:'item',text:'header'+'abc'.repeat(4000)+'tail',handoff:'next'}
  const call={id:'c',function:{name:'draft_text',arguments:JSON.stringify(args)}}
  s.convo.push({role:'assistant',tool_calls:[call]},{role:'tool',name:'draft_text',tool_call_id:'c',content:JSON.stringify(storeDraft(args,s.job.id))})
  const projected=projectDrafts(s.convo,s.job.id)
  assert.ok(projected[1].tool_calls[0].function.arguments.length<3000)
  assert.ok(projected[1].tool_calls[0].function.arguments.includes('tail'))
  assert.equal(expandDraft(s,{name:'write_file',args:{content:'@draft(item)'}}).args.content,args.text)
  assert.equal(projectDrafts(s.convo,'other')[1],s.convo[1])
  s.convo[1].providerReplay={}
  assert.equal(projectDrafts(s.convo,s.job.id)[1],s.convo[1])
})

test('a bad assembled program is rejected before writing and a single replacement repairs it',()=>{
  const s=state()
  function commit(args) {
    const id='p'+s.convo.length
    const call=expandDraft(s,{name:'draft_text',args})
    assert.equal(call.parseError,undefined)
    const result=storeDraft(call.args,s.job.id)
    s.convo.push({role:'assistant',tool_calls:[{id,function:{name:'draft_text',arguments:JSON.stringify(call.args)}}]},
      {role:'tool',name:'draft_text',tool_call_id:id,content:JSON.stringify(result)})
    return result
  }
  commit({key:'a',text:'const total = 4;\n'})
  commit({key:'b',text:'const total = 9;\nconsole.log(total)'})
  const call={name:'write_file',args:{path:'demo.js',content:'@draft(a,b)'}}
  const blocked=expandDraft(s,call)
  assert.equal(blocked.parseError.code,'DRAFT_SYNTAX_ERROR')
  assert.match(blocked.parseError.error,/b:1/)
  assert.match(commit({key:'b',line:1}).excerpt,/total = 9/)
  assert.doesNotThrow(()=>projectDrafts(s.convo,s.job.id))
  assert.equal(expandDraft(s,{name:'draft_text',args:{key:'b',replace:'total',text:'cost'}}).parseError.code,'DRAFT_UNAVAILABLE')
  commit({key:'b',replace:'const total = 9;',text:'const other = 9;'})
  const repaired=expandDraft(s,call)
  assert.match(repaired.args.content,/const other = 9;/)
  assert.equal(repaired.parseError,undefined)
  commit({key:'doc',text:'<!doctype html><html><script>const x=1; const x=2;</script></html>'})
  assert.equal(expandDraft(s,{name:'create_html_app',args:{html:'@draft(doc)'}}).parseError.code,'DRAFT_SYNTAX_ERROR')
  commit({key:'data',text:'{"rows":['})
  assert.equal(expandDraft(s,{name:'write_file',args:{path:'demo.json',content:'@draft(data)'}}).parseError.code,'DRAFT_SYNTAX_ERROR')
})

test('browser checks still reject an uncaught script error without leaking log text',()=>{
  assert.throws(()=>assertHtmlRenderConsole('INFO:CONSOLE:387] "Uncaught TypeError: secret", source: file:///private'),e=>{
    assert.equal(e.code,'HTML_RENDER_SCRIPT_ERROR')
    assert.doesNotMatch(e.message,/private|secret/)
    return true
  })
})
