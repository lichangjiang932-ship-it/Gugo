import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { createUser } from '../server/db.js'
import { SERVER_TOOL_SPECS } from '../server/services/toolLoopRuntime.js'
import { runToolLoop } from '../server/services/toolLoopRuntime.js'
import { setApprovalMode } from '../server/services/approvalSettingsStore.js'
import { listTurnArtifacts } from '../server/services/turnArtifactStore.js'
import { upsertMessage, upsertSession } from '../server/services/sessionStore.js'
import { TurnEngine } from '../server/services/TurnEngine.js'
import { createTestTurnEnginePersistence } from './helpers/turnEnginePersistence.js'

const userId = 'startup-test'
createUser({ id: userId, email: 'startup@example.invalid' })

for (const [stage, code] of [['environment', 'TURN_ENVIRONMENT_SETUP_FAILED'], ['loop', 'TURN_LOOP_START_FAILED']]) {
  test('a generic ' + stage + ' exception is traceable without exposing the raw exception', async t => {
    const scope = { userId, sessionId: stage, turnId: 'startup-' + stage }
    upsertSession({ userId, id: stage, title: 'Startup' })
    const warnings = []
    t.mock.method(console, 'warn', message => warnings.push(message))
    const fail = () => { throw new TypeError('private-input-not-for-logs') }
    const engine = new TurnEngine({
      persistence: createTestTurnEnginePersistence(),
      ...(stage === 'environment' ? { readRuntimePlugins: fail } : {}),
      runLoop: fail,
    })
    await engine.startTurn({ ...scope, content: '做一个pdf版的' })
    await engine.waitForTurn(scope)
    const events = await engine.listEvents({ ...scope, after: -1 })
    assert.deepEqual(events.map(event => event.type), ['turn.started', 'turn.failed'])
    const failure = events[1].payload
    assert.equal(failure.iterations, 0)
    assert.equal(failure.code, code)
    assert.equal(failure.error.code, code)
    assert.equal(failure.incompleteReason, code.toLowerCase())
    assert.ok(warnings.some(line => line.includes(scope.turnId) && line.includes('TypeError') && line.includes(code)))
    assert.doesNotMatch(JSON.stringify([warnings, failure]), /private-input-not-for-logs/)
  })
}

test('a short PDF follow-up to a webpage reaches planning and delivers a readable PDF', async () => {
  const scope = { userId, sessionId: 'follow-up', turnId: 'pdf-follow-up' }
  upsertSession({ id: scope.sessionId, userId, title: 'Follow-up' })
  setApprovalMode({ userId, mode: 'bypass' })
  upsertMessage({ ...scope, id: 'prior:user', role: 'user', content: '帮我做一个简单的圣诞节网站', createdAt: 10 })
  upsertMessage({ ...scope, id: 'prior:assistant', role: 'assistant', content: '圣诞邮局网站已生成。', createdAt: 11 })
  const todos = ['整理内容', '制作 PDF', '验收'].map((content, index) => ({
    content, activeForm: content, status: index ? 'pending' : 'in_progress',
  }))
  const call = (name, args) => ({ content: '', toolCalls: [{ id: name, function: { name, arguments: JSON.stringify(args) } }] })
  const engine = new TurnEngine({
    persistence: createTestTurnEnginePersistence(), toolSpecs: SERVER_TOOL_SPECS,
    runLoop: options => runToolLoop({ ...options, loopPolicyMode: 'light' }),
    getContextWindow: async input => {
      input.onActionProfile({ model: 'group/deepseek', fixedEffort: 'max' })
      return 1_000_000
    },
    runModel: async ({ messages, tools }) => {
      const last = messages.findLast(message => message.role === 'tool')
      if (!last) {
        assert.deepEqual(tools.map(tool => tool.function.name), ['manage_todos'])
        return call('manage_todos', { todos, update: '先整理上一轮的内容。', next_tool: 'auto' })
      }
      const result = JSON.parse(last.content)
      assert.equal(result.ok, true, result.code)
      if (last.name === 'manage_todos' && !result.todos.every(todo => todo.status === 'completed')) {
        assert.ok(messages.some(message => message.content?.includes('圣诞邮局')))
        assert.ok(tools.some(tool => tool.function.name === 'create_pdf'))
        return call('create_pdf', { title: '圣诞邮局', markdown: '# 圣诞邮局\n十二月的小小来信' })
      }
      if (last.name === 'create_pdf') return call('set_deliverables', { artifact_ids: [result.artifactId] })
      if (last.name === 'set_deliverables') return call('manage_todos', { todos: todos.map(todo => ({ ...todo, status: 'completed' })) })
      return { content: 'PDF 已生成。', toolCalls: [] }
    },
  })
  await engine.startTurn({ ...scope, modelName: 'group/deepseek', content: '做一个pdf版的' })
  await engine.waitForTurn(scope)
  const events = await engine.listEvents({ ...scope, after: -1, limit: 200 })
  const artifacts = listTurnArtifacts(scope)
  assert.equal(events.at(-1).type, 'turn.completed', events.at(-1).payload.code)
  assert.equal(artifacts.length, 1)
  assert.deepEqual(events.at(-1).payload.deliveryArtifactIds, [artifacts[0].id])
  const bytes = fs.readFileSync(path.join(process.env.ARTIFACT_DIR, artifacts[0].filename))
  assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1)
})
