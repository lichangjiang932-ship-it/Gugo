import test from 'node:test'
import assert from 'node:assert/strict'
import { createTaskWork } from '../server/services/loop/taskWork.js'
import { callModelWithContextRecovery } from '../server/services/contextCompactionRuntime.js'

test('changed sources surface bounded test candidates without claiming verification or replaying tools', async () => {
  const workspaceRoot = '/repo'
  const work = createTaskWork({ workspaceRoot })
  work.observe({ name: 'find_symbol', args: { name: 'sum', include_references: true } }, {
    ok: true, searched_path: '.', symbols: [{ file: 'src/sum.js' }],
    impact: { tests: ['test/sum.test.js'], dependentTests: [{ file: 'test/checkout.test.js', via: 'src/cart.js' }] },
  })
  work.mutation(['src/sum.js'])
  const resumed = createTaskWork({ guards: work.snapshot(), workspaceRoot })
  const modelWork = resumed.project({ unverified: ['/repo/src/sum.js'], count: 2 })
  assert.deepEqual(modelWork.next.suggestedTests, ['test/sum.test.js', 'test/checkout.test.js'])
  assert.deepEqual(modelWork.checksPassed, [])
  assert.equal(modelWork.next.action, 'verify_change')
  assert.equal(resumed.project({ unverified: ['src/cart.js'] }).next.suggestedTests.length, 1)
  assert.equal(resumed.project({ unverified: ['other/sum.js'] }).next.suggestedTests, undefined)
  assert.equal(resumed.project().next, null)
  const output = await callModelWithContextRecovery({
    messages: [{ role: 'user', content: 'Update sum.' }], contextWindow: 8192,
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    activeState: { work: modelWork }, callModel: async request => {
      assert.match(request.messages.find(msg => msg.role === 'system')?.content, /suggestedTests.*checkout\.test\.js/u)
      return { content: 'done', toolCalls: [] }
    },
  })
  assert.ok(!JSON.stringify(output.messages).includes('suggestedTests'))
  resumed.steer()
  assert.equal(resumed.project({ unverified: ['src/sum.js'] }).next.suggestedTests, undefined)
})

const grep = { name: 'grep_code', args: { pattern: 'parse' } }
const found = (line) => ({ ok: true, total: 1, matches: [{ file: 'src/a.js', line, text: 'do not copy raw lines' }] })

test('new scope, search mode and same-sized results at new locations are not a search loop', () => {
  const work = createTaskWork()
  for (const options of [{}, { word: true }, { case_sensitive: true }, { max_results: 80 }]) {
    work.observe({ ...grep, args: { ...grep.args, ...options } }, found(1))
    assert.equal(work.project().next, null)
  }
  for (const line of [3, 9, 17]) work.observe(grep, found(line))
  for (const kind of ['all', 'const', 'class']) {
    work.observe({ name: 'find_symbol', args: { name: 'Entry', kind } }, { ok: true, total: 0 })
  }
  const prefix = 'repeat/'.repeat(30)
  for (const path of ['aa', 'bb', 'cc']) {
    work.observe({ ...grep, args: { pattern: 'parse', path: prefix + path } }, found(3))
  }
  assert.equal(work.project().next, null)
  assert.ok(!JSON.stringify(work.snapshot()).includes('do not copy raw lines'))
})

test('resumed, alternating searches yield actionable advice without replaying reads or retaining raw output', () => {
  let work = createTaskWork()
  for (const line of [1, 2, 1]) work.observe(grep, found(line))
  work = createTaskWork({ guards: JSON.parse(JSON.stringify(work.snapshot())) })
  work.observe(grep, found(2))
  assert.equal(work.progressFields().nextAction, 'change_search_strategy')
  assert.equal(work.project().next.strategy, 'inspect_matching_lines')
  assert.equal(work.inspection(), null)
  work.observe({ name: 'read_file', args: { path: 'src/a.js' } }, { ok: true, content: 'read it' })
  assert.equal(work.project().next, null)
  work.mutation(['src/a.js'])
  work.observe(grep, found(2))
  assert.equal(work.project().next, null)
})

test('zero-hit and clipped search loops give different advice only in prepared model context', async () => {
  for (const [result, strategy] of [
    [{ ok: true, total: 0 }, 'relax_filters_or_try_related_terms'],
    [{ ...found(3), truncated: true }, 'narrow_scope_or_use_specific_symbol'],
  ]) {
    const work = createTaskWork()
    for (let i = 0; i < 3; i++) work.observe(grep, result)
    const messages = [{ role: 'user', content: 'Explain how the parser works.' }]
    const tools = [{ type: 'function', function: { name: 'grep_code', parameters: { type: 'object' } } }]
    const response = await callModelWithContextRecovery({
      messages, tools, contextWindow: 8192, activeState: { work: work.project({ count: 3 }) },
      callModel: async request => {
        assert.ok(request.messages.some(message => message.role === 'system' && message.content.includes(strategy)))
        return { content: 'done', toolCalls: [] }
      },
    })
    assert.ok(!JSON.stringify(response.messages).includes(strategy))
    work.steer()
    assert.equal(work.project().next, null)
  }
})
