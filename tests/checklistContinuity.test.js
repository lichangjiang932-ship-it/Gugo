import '../scripts/testEnvironment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { executeServerTool } from '../server/services/loop/heuristics/toolExecutor.js'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { getTodoStatuses, clearTodos } from '../server/services/todoTracker.js'
import { BUILTIN_TOOL_SCHEMA_CATALOG } from '../server/utils/toolSchemaCatalog.js'
import { validateToolCall } from '../server/utils/toolCallArguments.js'
import { extractCompactionState } from '../server/services/compactionStateSummary.js'
import { callModelWithContextRecovery } from '../server/services/contextCompactionRuntime.js'
import { normalizeSessionTodos, deriveSessionTodos, manageTodosFromToolResult } from '../src/lib/sessionTodos.js'
import { textTokens } from '../shared/textTokenEstimate.js'

const name = 'manage_todos'
const tool = BUILTIN_TOOL_SCHEMA_CATALOG[name]
const user = { role: 'user', content: 'Finish the checklist.' }
const items = Array.from({ length: 50 }, (_, i) => ({
  content: 'Task ' + (i + 1), activeForm: 'Working on ' + (i + 1),
  status: i === 49 ? 'in_progress' : 'completed',
}))

test('the 50th item survives dispatch, checkpoint, compaction, and the client projection', async t => {
  const sessionId = 'continuity-fifty'
  t.after(() => clearTodos(sessionId))
  const context = { name, job: { sessionId, userId: 'test' }, args: { todos: items } }
  assert.equal(validateToolCall(context, [tool]), null)
  const result = await executeServerTool(context)
  assert.equal(result.ok, true)
  assert.equal(normalizeSessionTodos(result.todos).length, 50)
  const work = createTaskWork()
  work.observe(context, result)
  const resumed = createTaskWork({ guards: JSON.parse(JSON.stringify(work.snapshot())) })
  assert.equal(resumed.todos().length, 50)
  assert.equal(resumed.project().next.item, 'Task 50')
  assert.equal(resumed.progressFields().openSteps, 1)
  assert.equal(extractCompactionState([], { todos: resumed.todos() }).todos[49].status, 'in_progress')
  const tooMany = { ...context, args: { todos: [...items, items[0]] } }
  assert.ok(validateToolCall(tooMany, [tool]))
  const invalid = await executeServerTool(tooMany)
  assert.equal(invalid.ok, false)
  assert.equal(getTodoStatuses(sessionId).size, 50)
  resumed.observe(tooMany, invalid)
  assert.equal(resumed.project().next.item, 'Task 50')
  resumed.observe(context, { ok: true, todos: [] })
  assert.deepEqual(resumed.progressFields(), {})
})

async function projectedBrief(work, contextWindow) {
  let modelMessages
  const response = await callModelWithContextRecovery({
    messages: [user], tools: [tool], activeState: { work }, contextWindow,
    callModel: async request => {
      modelMessages = request.messages
      return { content: 'ok', toolCalls: [] }
    },
  })
  assert.deepEqual(response.messages, [user])
  return modelMessages.find(item => item.role === 'system' && item.content.startsWith('Current turn progress.'))?.content
}

test('tight context preserves the next action, verification debt and current item before older detail', async () => {
  const work = createTaskWork()
  const active = { content: '核对最后的验收项' + '文'.repeat(210), status: 'in_progress' }
  work.observe({ name }, { ok: true, todos: [...items.slice(0, 6).map(i => ({ ...i, status: 'pending' })), active] })
  const projection = work.project({ count: 20 })
  const small = await projectedBrief(projection, 2048)
  assert.match(small, /continue_checklist.*核对最后的验收项/u)
  assert.match(small, /"openItems":7/u)
  assert.ok(textTokens(small) + 6 <= Math.floor(2048 * 0.06))
  assert.equal(await projectedBrief(projection, 512), undefined)
  const repair = { ...projection, pendingChecks: 3, next: {
    action: 'change_hypothesis', kind: 'test', command: 'c'.repeat(220), locations: [{ path: 'p'.repeat(180), line: 45 }],
  } }
  const focus = await projectedBrief(repair, 2048)
  assert.match(focus, /change_hypothesis/u)
  assert.match(focus, /"pendingChecks":3/u)
  assert.doesNotMatch(focus, /"command":/u)
  assert.equal(projection.next.item, active.content)
})

test('pending proposals, rejected receipts and oversized drafts cannot replace the last accepted list on reload', () => {
  const accepted = { name, status: 'success', arguments: JSON.stringify({ todos: [items[0]] }) }
  const empty = { todos: [] }
  for (const call of [
    { name, status: 'running', arguments: JSON.stringify(empty) },
    { name, status: 'success', result: { ok: false, ...empty } },
    { name, status: 'success', result: { ok: true, executed: false, ...empty } },
    { name, status: 'success', result: { ok: true, todos: [...items, items[0]] } },
  ]) {
    const history = [{ meta: { toolCalls: [accepted, call] } }]
    assert.equal(deriveSessionTodos(history)?.[0]?.content, 'Task 1')
  }
  assert.deepEqual(deriveSessionTodos([{ meta: { toolCalls: [accepted, { name, status: 'success', result: empty }] } }]), [])
  assert.equal(manageTodosFromToolResult({ ok: true, dry_run: true, ...empty }), null)
})

test('unexecuted or rejected receipts cannot erase open checklist work', () => {
  const work = createTaskWork()
  work.observe({ name }, { ok: true, todos: [items.at(-1)] })
  for (const marker of ['cancelled', 'interrupted', 'denied', 'requiresUserVerification', 'dryRun', 'dry_run']) {
    work.observe({ name }, { ok: true, todos: [], [marker]: true })
    assert.equal(work.progressFields().openSteps, 1, marker)
  }
})
