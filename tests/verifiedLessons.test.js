import '../scripts/testEnvironment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { storeVerifiedRepairLesson } from '../server/services/autoMemoryService.js'
import { createUser, closeDb } from '../server/db.js'
import { withTurnProjectDirectory } from '../server/services/localFileAccessService.js'
import { listMemories } from '../server/services/memoryStore.js'

const userId = 'verified-lesson-user'
const root = path.resolve(process.env.APP_DATA_DIR)
const call = { name:'run_project_check', args:{check:'test',cwd:root} }
const change = work => work.mutation([path.join(root,'index.js')])
const red = work => work.verify(call,{ ok:false, exitCode:1, stdout:'AssertionError: expected 4, got 6 SECRET_PAYLOAD' },{ mutationObserved:true, batchId:'bad' })
const green = work => work.verify(call,{ok:true,exitCode:0},{mutationObserved:true,batchId:'good'})
const create = guards => createTaskWork({workspaceRoot:root,userId,guards})
test.after(()=>closeDb())

test('first failed check asks for a minimal falsifying example without copying untrusted tool data',()=>{
  const work = create()
  change(work); red(work)
  assert.match(work.repairPrompt(),/smallest counterexample/iu)
  assert.doesNotMatch(work.repairPrompt(),/SECRET_PAYLOAD/)
  assert.equal(work.verifiedRepair(), null)
  green(work)
  assert.equal(work.verifiedRepair(), null)
})

test('repair learning is bound to the current user, project, mutation and fresh same-scope pass across recovery',()=>{
  createUser({id:userId,email:'verified-lessons@example.invalid'})
  let work = create()
  change(work); red(work)
  work = create(work.snapshot())
  change(work); green(work)
  const receipt = work.verifiedRepair()
  assert.equal(receipt.kind,'test')
  assert.equal(receipt.strategy,'trace_assertion_inputs')
  assert.doesNotMatch(JSON.stringify(receipt),/SECRET_PAYLOAD|index.js/)
  const save = (projectDirectory,proof,owner=userId) => withTurnProjectDirectory({userId:owner,projectDirectory},()=>{
    return storeVerifiedRepairLesson({userId:owner,verifiedRepair:proof,locale:'en'})
  })
  assert.equal(save(root,{...receipt}),false)
  assert.equal(save(path.join(root,'nested'),receipt),false)
  assert.equal(save(root,receipt,'somebody-else'),false)
  assert.equal(save(root,receipt),true)
  const entries = listMemories({userId,type:'project'})
  assert.equal(entries.length,1)
  assert.equal(entries[0].frontmatter.workspace,root)
  assert.doesNotMatch(entries[0].body,/SECRET_PAYLOAD|index.js/)
  change(work)
  assert.equal(work.verifiedRepair(),null)
  assert.equal(save(root,receipt),false)
})
