import '../scripts/testEnvironment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createUser } from '../server/db.js'
import { runToolsLoop } from '../server/services/jobTools.js'
import { grantLocalPath, withTurnProjectDirectory } from '../server/services/localFileAccessService.js'
import { setWorkspaceTrust } from '../server/services/workspaceTrustService.js'

const call = (id, name, args) => ({ content:'', toolCalls:[{ id, function:{name, arguments:JSON.stringify(args)} }] })

function createTestProject(t, userId) {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'acceptance-'))
  const prior = { ...process.env }
  const vars = { WORKSPACE_ROOT:root, WORKSPACE_FS_ENABLED:'1', WORKSPACE_SHELL_ENABLED:'1', WORKSPACE_SHARED_TRUSTED:'1' }
  Object.assign(process.env, vars)
  t.after(() => { for (const k of Object.keys(vars)) { if (prior[k] === undefined) delete process.env[k]; else process.env[k] = prior[k] } })
  createUser({ id: userId, email: userId + '@example.invalid' })
  grantLocalPath({ userId, rootPath:root, accessMode:'read_write' })
  setWorkspaceTrust({ userId, rootPath:root, trusted:true, confirmation:'TRUST_WORKSPACE_CONFIG' })
  return root
}

test('a file readback cannot replace a requested npm test: gate prompts, original check fails, repair reruns it', {timeout:60000}, async t => {
  const userId = 'project-acceptance-user'
  const root = createTestProject(t, userId)
  const source = n => 'export const value = ' + n + '\n'
  const write = (name, data) => fs.writeFileSync(path.join(root, name), data)
  write('index.js', source(0))
  write('package.json', JSON.stringify({ type:'module',scripts:{test:'node --test check.js'} }))
  write('check.js', "import assert from 'node:assert/strict'; import { value } from './index.js'; assert.equal(value, 2)")
  const prompt = 'Fix index.js and run npm test.'
  const edit = n => call('e'+n,'edit_file',{path:'index.js',old_string:'value = '+(n-1),new_string:'value = '+n,
    expected_sha256:createHash('sha256').update(source(n-1)).digest('hex')})
  const read = id => call(id,'read_file',{path:'index.js'})
  const check = id => call(id,'bash_exec',{command:'npm test',cwd:root})
  const steps = [read('original'),edit(1),read('check-bytes'),{content:'Changed the source.',toolCalls:[]},
    check('red'),read('diagnose'),edit(2),check('green')]
  const exits = [], log = []
  let requested = false
  const result = await withTurnProjectDirectory({ userId, projectDirectory:root }, () => runToolsLoop({
    job:{ id:'acceptance-gate',userId,origin:'chat',prompt,userPrompt:prompt,projectDirectory:root },
    step:{id:'change',kind:'chat'}, messages:[{role:'user',content:prompt}], maxIters:15,loopPolicyMode:'light',
    enableToolHooks:false, intentMode:'execute', requestToolApproval:async({args})=>({proceed:true,args,approvalId:'fixture'}),
    onToolCompleted: ({call: tool,result})=>{
      log.push([tool.name, result.ok, result.code, result.error?.slice(0,100)])
      if(tool.name==='bash_exec') exits.push(result.exitCode)
    },
    runModel:async ({messages,tools})=>{
      if (steps[0]?.function?.name === 'bash_exec') assert.ok(tools.some(t=>t.function.name==='bash_exec'),tools.map(t=>t.function.name).join(','))
      if (steps.length === 4) requested = messages.some(m=>m.role==='system' && m.content.includes('Readback is not a passing check'))
      return steps.shift() || {content:'Fixed and tested.',toolCalls:[]}
    },
  }))
  assert.equal(requested,true,JSON.stringify({remaining:steps.length,exits,reason:result.reason}))
  assert.deepEqual(exits,[1,0],JSON.stringify(log))
  assert.equal(result.verifiedRepair?.kind,'test')
  assert.equal(result.verifiedRepair?.strategy,'trace_assertion_inputs')
  assert.equal(result.incomplete,undefined,result.reason)
  assert.equal(fs.readFileSync(path.join(root,'index.js'),'utf8'),source(2))
})

test('passing root npm test leaves a failed independent package blocking completion', { timeout: 60000 }, async t => {
  const userId = 'nested-package-user'
  const root = createTestProject(t, userId)
  const api = path.join(root, 'api')
  fs.mkdirSync(api)
  for (const directory of [root, api]) {
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
      type: 'module', scripts: { test: 'node --test check.js' },
    }))
  }
  fs.writeFileSync(path.join(root, 'check.js'), "import assert from 'node:assert/strict'; assert.equal(2 + 2, 4)")
  fs.writeFileSync(path.join(api, 'check.js'), "import assert from 'node:assert/strict'; import { value } from './index.js'; assert.equal(value, 2)")
  const original = 'export const value = 0\n'
  fs.writeFileSync(path.join(api, 'index.js'), original)
  const prompt = 'Fix api/index.js and run npm test.'
  const steps = [
    call('before', 'read_file', { path: 'api/index.js' }),
    call('change', 'edit_file', {
      path: 'api/index.js', old_string: 'value = 0', new_string: 'value = 1',
      expected_sha256: createHash('sha256').update(original).digest('hex'),
    }),
    call('after', 'read_file', { path: 'api/index.js' }),
    call('api-test', 'bash_exec', { command: 'npm test', cwd: api }),
    call('root-test', 'bash_exec', { command: 'npm test', cwd: root }),
  ]
  const exits = []
  const result = await withTurnProjectDirectory({ userId, projectDirectory: root }, () => runToolsLoop({
    job: { id: 'independent-package', userId, origin: 'chat', prompt, userPrompt: prompt, projectDirectory: root },
    step: { id: 'change', kind: 'chat' },
    messages: [{ role: 'user', content: prompt }],
    maxIters: 10, loopPolicyMode: 'light', enableToolHooks: false, intentMode: 'execute',
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture' }),
    onToolCompleted: ({ call: tool, result }) => {
      if (tool.name === 'bash_exec') exits.push(result.exitCode)
    },
    runModel: async () => steps.shift() || { content: 'Done.', toolCalls: [] },
  }))

  assert.deepEqual(exits, [1, 0])
  assert.equal(fs.readFileSync(path.join(api, 'index.js'), 'utf8'), 'export const value = 1\n')
  assert.equal(result.incomplete, true)
  assert.equal(result.reason, 'task_verification_repair_pending')
  assert.deepEqual(result.taskVerification.checks.map(({ status, cwd }) => [status, cwd]), [['failed', 'api']])
  assert.equal(result.verifiedRepair, undefined)
})
