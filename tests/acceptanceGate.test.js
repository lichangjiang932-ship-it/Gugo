import test from 'node:test'
import assert from 'node:assert/strict'
import { createAcceptanceGate } from '../server/services/loop/acceptanceGate.js'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { missingRequestedCheck } from '../server/services/loop/requestedProjectCheck.js'
import { runToolsLoop, SERVER_TOOL_SPECS } from '../server/services/jobTools.js'

function task(text, guards) {
  const s = {
    job: { origin: 'chat' }, executionIntentText: text, executionScope: { projectDirectory: '/app' },
    mutationExecutionRequested: true, mutationExecutionObserved: true,
    activeToolSpecs: [{ function: { name: 'manage_todos' } }],
    restoredState: guards && { completionGuards: guards },
    pendingMutationTargets: new Set(), pendingDeletionTargets: new Set(),
    requestedMutationContract: { snapshot: () => ({ required: ['app.js'], observed: ['app.js'] }) },
  }
  const acceptance = createAcceptanceGate(s)
  s.taskWork = createTaskWork({ guards, workspaceRoot: '/app', acceptance })
  return { s, gate: acceptance, save: () => ({ ...s.taskWork.snapshot(), acceptance: acceptance.snapshot() }) }
}

async function reviewTurn(withReview) {
  const prompt = '修改 app.js。验收标准：命名清晰。'
  const respond = (id, name, args) => ({ toolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
  const tools = SERVER_TOOL_SPECS.filter(t => ['manage_todos', 'write_file', 'read_file'].includes(t.function.name))
  const todo = { content: '修改文件', activeForm: '修改文件', status: 'in_progress' }
  let round = 0
  const sent = []
  const result = await runToolsLoop({
    job: { id: 'subjective', origin: 'chat', userId: 'fixture', sessionId: 'ac', prompt, userPrompt: prompt },
    step: { id: 'ac-step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    toolSpecs: tools, intentMode: 'execute', maxIters: 15, enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'test' }),
    runModel: async ({ messages }) => {
      sent.push(messages.filter(m => m.content?.startsWith?.('[HOST ACCEPTANCE]')).length)
      round++
      if (round === 1) return respond('plan', 'manage_todos', { todos: [todo], update: '修改后读回检查', next_tool: 'auto' })
      if (round === 2) return respond('write', 'write_file', { path: 'app.js', content: 'const total = 0' })
      if (round === 3) return respond('read', 'read_file', { path: 'app.js' })
      if (round === 4) {
        const host = messages.find(m => m.content?.startsWith?.('[HOST ACCEPTANCE]'))
        const { items, receipts } = JSON.parse(host.content.split('\n').at(-1))
        const ac = items.find(row => row.check_type === 'llm_judge')
        assert.equal(receipts.length, 1)
        return respond('mark', 'manage_todos', {
          todos: [{ ...todo, status: 'completed' }],
          ...(withReview ? { reviews: [{ ac_id: ac.id, evidence_id: receipts[0][0], reason: 'app.js 第 1 行 total 体现总额含义', verdict: 'passed' }] } : {}),
        })
      }
      return { content: '已全部完成。', toolCalls: [] }
    },
    executeTool: async ({ args }) => ({ ok: true, ...args, content: 'const total = 0' }),
  })
  assert.ok(sent.length >= 5 && sent.every(count => count === 1))
  return result
}

test('subjective review can cite a real readback and complete through normal dispatch', async () => {
  const result = await reviewTurn(true)
  assert.ok(!result.incomplete, result.reason)
  assert.ok(result.acceptanceReport.some(row => row.check_type === 'llm_judge' && row.status === 'passed'))
})

test('a completed checklist and final answer cannot bypass subjective review in the chat loop', async () => {
  const result = await reviewTurn(false)
  assert.equal(result.incomplete, true)
  assert.deepEqual(result.missingRequirements, ['acceptance_review'])
  assert.ok(result.acceptanceReport.some(row => row.check_type === 'llm_judge' && row.status === 'pending'))
})

test('host criteria survive compaction and only fresh checks after the latest write can pass', () => {
  const { s, gate, save } = task('修改 app.js。验收标准：npm test 全部通过。')
  s.taskWork.mutation(['app.js'])
  s.pendingMutationTargets.add('app.js')
  assert.equal(missingRequestedCheck(s), 'test')
  const check = { name: 'bash_exec', args: { command: 'npm test' } }
  s.taskWork.verify(check, { cwd: '/app', exitCode: 1, ok: false, stderr: 'AssertionError: expected 42' })
  const command = gate.snapshot().criteria.find(row => row.check_type === 'command')
  assert.equal(command.status, 'failed')
  assert.match(gate.prompt(), /expected 42/)
  assert.doesNotMatch(JSON.stringify(gate.report()), /expected 42/)
  assert.equal(gate.report()[0].status, 'pending')
  const restored = task('继续', save())
  assert.equal(missingRequestedCheck(restored.s), 'test')
  assert.match(restored.gate.prompt(), /expected 42/)
  restored.s.taskWork.verify(check, { cwd: '/app', exitCode: 0, ok: true })
  assert.equal(missingRequestedCheck(restored.s), null)
  assert.equal(restored.gate.report().find(row => row.id === command.id).status, 'passed')
  restored.s.taskWork.mutation(['app.js'])
  assert.equal(missingRequestedCheck(restored.s), 'test')
  restored.gate.steer('不再运行 npm test。')
  assert.equal(missingRequestedCheck(restored.s), null)
})

test('only a fresh, matching read can support a subjective verdict and it cannot satisfy an independent command', () => {
  const { s, gate, save } = task('修改 app.js。运行 npm test。验收标准：命名清晰。')
  const ac_id = gate.report().find(row => row.check_type === 'llm_judge').id
  const read = (id, path) => gate.observe({ name: 'read_file', id },
    { toolExecutionAttempted: true, result: { ok: true, path, content: 'const total = 0' } })
  const review = evidence_id => gate.observe({ name: 'manage_todos', id: 'review', args: {
    reviews: [{ ac_id, evidence_id, reason: 'total 表示累计金额', verdict: 'passed' }],
  } }, { toolExecutionAttempted: true, result: { ok: true } })
  read('unrelated', 'other.js')
  review('unrelated')
  assert.ok(gate.reviewPending())
  read('actual', 'app.js')
  review('actual')
  assert.equal(gate.reviewPending(), false)
  assert.equal(missingRequestedCheck(s), 'test')
  assert.equal(task('继续', save()).gate.reviewPending(), false)
  s.taskWork.mutation(['app.js'])
  review('actual')
  assert.ok(gate.reviewPending())
  assert.deepEqual([1,2,3,4].map(() => gate.requestReview()), [true,true,true,false])
})

function judge(gate, evidence_id, verdict = 'passed') {
  const ac_id = gate.report().find(row => row.check_type === 'llm_judge').id
  const reviews = [{ ac_id, evidence_id, verdict, reason: '检查输出中的布局和命名' }]
  gate.observe({ name: 'manage_todos', id: 'judge', args: { reviews } },
    { toolExecutionAttempted: true, result: { ok: true } })
}

for (const [name, output, missing, visible] of [
  ['inspect_visual_artifact', { path: 'page.html', renderer: 'browser', bytes: 100 },
    { imageOmittedReason: 'exceeds_vision_max_bytes' }, { image: { data: 'iVBORw==' } }],
  ['read_artifact_source', { artifactId: 'a', filename: 'page.html' },
    { content: '', returnedChars: 0 }, { content: '<main>Title</main>' }],
  ['read_file', { path: 'page.html' },
    { content: 'partial', interrupted: true }, { content: '<main>Title</main>' }],
]) {
  test(name + ' requires a usable readback for subjective review', () => {
    // This isolates the original generic readback path; typed visual criteria
    // have stricter capture requirements in acceptanceOutcomeEvidence.test.js.
    const { s, gate } = task('修改页面。验收标准：命名清晰。')
    s.requestedMutationContract = null
    const read = (id, payload) => gate.observe({ name, id }, {
      toolExecutionAttempted: true, result: { ok: true, ...output, ...payload },
    })
    read('missing', missing)
    judge(gate, 'missing')
    assert.ok(gate.reviewPending())
    read('visible', visible)
    judge(gate, 'visible')
    assert.equal(gate.reviewPending(), false)
  })
}

test('after a failed review an older receipt cannot reverse the verdict across restore', () => {
  const { gate, save } = task('修改 app.js。验收标准：命名清晰。')
  const read = (target, id) => target.observe({ name: 'read_file', id }, {
    toolExecutionAttempted: true, result: { ok: true, path: 'app.js', content: 'const total = 0' },
  })
  read(gate, 'old')
  read(gate, 'latest')
  judge(gate, 'latest', 'failed')
  const restored = task('继续', save()).gate
  judge(restored, 'old')
  assert.equal(restored.report().find(row => row.check_type === 'llm_judge').status, 'failed')
  read(restored, 'fresh')
  judge(restored, 'fresh')
  assert.equal(restored.reviewPending(), false)
})
