import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { closeDb, createUser } from '../server/db.js'
import { runToolsLoop } from '../server/services/jobTools.js'
import { grantLocalPath, withTurnProjectDirectory } from '../server/services/localFileAccessService.js'
import { setWorkspaceTrust } from '../server/services/workspaceTrustService.js'
import { clearTodos } from '../server/services/todoTracker.js'
import { validateToolCallChain } from '../server/services/compactionService.js'

const digest = text => createHash('sha256').update(text).digest('hex')
const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })

const stress = process.env.GUGO_LONG_RUN_STRESS === '1'
test('a multi-file repair survives compaction and restart, then runs the original project check on the repaired bytes', { timeout: stress ? 240000 : 90000 }, async t => {
  const root = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'long-task-'))
  const userId = 'long-transaction-test'
  const sessionId = 'long-transaction-session'
  const env = { WORKSPACE_ROOT: root, WORKSPACE_FS_ENABLED: '1', WORKSPACE_SHELL_ENABLED: '1', WORKSPACE_SHARED_TRUSTED: '1' }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  t.after(() => {
    clearTodos(sessionId)
    closeDb()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  createUser({ id: userId, email: 'longtask@example.invalid' })
  grantLocalPath({ userId, rootPath: root, accessMode: 'read_write' })
  setWorkspaceTrust({ userId, rootPath: root, trusted: true, confirmation: 'TRUST_WORKSPACE_CONFIG' })
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text)
  const read = file => fs.readFileSync(path.join(root, file), 'utf8')
  const original = 'export function cents(n) { return n }\n'
  const caller = "import { cents as convert } from './amount.js'\nexport const price = n => convert(n) + 1\n"
  write('amount.js', original)
  write('price.js', caller)
  write('price.test.js', "import assert from 'node:assert/strict'\nimport { price } from './price.js'\nassert.equal(price(3), 300)\n")
  write('package.json', JSON.stringify({ type: 'module', scripts: { test: 'node --test price.test.js' } }))
  const notes = Array.from({ length: stress ? 96 : 16 }, (_, index) => `case-${index}.txt`)
  for (const [index, name] of notes.entries()) write(name, `Case ${index}: expected ${index * 100}\n` + `record ${index} `.repeat(680))

  const prompt = 'Fix amount.js and price.js. Review the supplied cases, preserve the tests and run npm test.'
  const checklist = [
    { content: 'Fix the conversion', activeForm: 'Fixing conversion', status: 'in_progress' },
    { content: 'Verify all prices', activeForm: 'Verifying prices', status: 'pending' },
  ]
  const actions = [
    toolCall('plan', 'manage_todos', { todos: checklist }),
    toolCall('impact', 'find_symbol', { name: 'cents', include_references: true }),
    toolCall('read-conversion', 'read_file', { path: 'amount.js' }),
    toolCall('conversion', 'edit_file', { path: 'amount.js', old_string: 'return n', new_string: 'return n * 100', expected_sha256: digest(original) }),
    ...notes.map((name, index) => toolCall(`case-${index}`, 'read_file', { path: name })),
    toolCall('red', 'run_project_check', { check: 'test', cwd: root }),
    toolCall('read-caller', 'read_file', { path: 'price.js' }),
    toolCall('correct-caller', 'edit_file', { path: 'price.js', old_string: 'convert(n) + 1', new_string: 'convert(n)', expected_sha256: digest(caller) }),
    toolCall('green', 'run_project_check', { check: 'test', cwd: root }),
    toolCall('complete', 'manage_todos', { todos: checklist.map(item => ({ ...item, status: 'completed' })) }),
  ]
  const results = [], outbound = [], progress = []
  let saved, compacted = false, resumed = false, final
  const stops = stress ? [30, 70] : []
  const scheduled = actions.length
  let premature = false
  let restarts = 0
  let controller = new AbortController()
  const execute = () => withTurnProjectDirectory({ userId, projectDirectory: root, defaultOutputDirectory: root }, () => runToolsLoop({
    job: { id: 'long-task', origin: 'chat', prompt, userPrompt: prompt, projectDirectory: root, userId, sessionId },
    step: { id: 'long-task-step', kind: 'chat' }, messages: [{ role: 'user', content: prompt }],
    contextWindow: 12288, maxIters: stress ? 130 : 46, semanticSummary: false, intentMode: 'execute', enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args, approvalId: 'fixture-approved' }),
    signal: resumed ? undefined : controller.signal,
    onProgress: value => progress.push(value),
    loadCheckpoint: async () => saved && { state: structuredClone(saved) },
    saveCheckpoint: async state => {
      const checks = state.completionGuards.taskVerificationRepair
      const stopAfterRead = results.length === stops[0] && state.messages.at(-1)?.role === 'tool'
      if (!resumed && !controller.signal.aborted && !state.toolCalls.length && (stopAfterRead || checks.pending.some(item => item.failures > 0))) {
        if (stopAfterRead) stops.shift()
        restarts++
        saved = structuredClone(state)
        controller.abort(Object.assign(new Error('simulated restart'), { name: 'AbortError' }))
      }
      if (state.final) final = structuredClone(state)
      return true
    },
    onToolCompleted: ({ call, result }) => {
      results.push({ id: call.id, name: call.name, result })
      if (call.name === 'run_project_check') t.diagnostic(`Project check exit ${result.exitCode}, ${result.verificationVerdict}`)
    },
    runModel: async ({ messages, tools }) => {
      assert.equal(validateToolCallChain(messages).ok, true)
      compacted ||= messages.some(message => message.meta?.compaction)
      const briefs = messages.filter(message => message.role === 'system' && message.content.startsWith('Current turn progress.'))
      assert.ok(briefs.length <= 1)
      const repairs = messages.filter(message => message.role === 'system' && message.content.startsWith('[TASK VERIFICATION REPAIR REQUIRED]'))
      assert.ok(repairs.length <= 1, 'old repair prompts must not accumulate across edits')
      outbound.push({ resumed, brief: briefs[0]?.content || '', repairs: repairs.length })
      if (stress && !premature && actions[0]?.id === 'red') {
        premature = true
        return { content: 'I have finished editing the files.', toolCalls: [] }
      }
      const next = actions.shift()
      if (next) {
        const exposed = tools.find(spec => spec.function?.name === next.function.name)
        assert.ok(exposed, `Chat must expose ${next.function.name} before requesting it`)
        if (next.id === 'impact') assert.equal(exposed.function.parameters.properties.include_references.type, 'boolean')
      }
      if (next?.id === 'read-caller') {
        const focus = briefs[0]?.content || ''
        assert.match(focus, /diagnose_failure/u)
        assert.match(focus, /Verify all prices/u)
      }
      return next ? { content: '', toolCalls: [next] } : { content: 'Fixed both files. All tests passed.', toolCalls: [] }
    },
  }))
  let first
  do {
    controller = new AbortController()
    first = await execute().catch(error => {
      if (error.name !== 'AbortError') throw error
      return { interrupted: true }
    })
    if (!controller.signal.aborted || !saved) break
    if (restarts > 3) assert.fail('restored checkpoint made no progress')
  } while (restarts < (stress ? 3 : 1))
  assert.ok(controller.signal.aborted && saved, JSON.stringify({ reason: first?.reason, code: first?.code,
    results: results.map(({ name, result }) => [name, result.ok, result.code, result.error?.slice(0, 120)]) }))
  assert.ok(compacted)
  assert.equal(saved.completionGuards.taskProgress.todos[1].content, 'Verify all prices')
  assert.ok(results.find(entry => entry.name === 'find_symbol')?.result.impact?.callers.some(site => site.file === 'price.js'))
  assert.deepEqual(results.find(entry => entry.name === 'find_symbol').result.impact.dependentTests,
    [{ file: 'price.test.js', via: 'price.js', depth: 1 }])
  clearTodos(sessionId)
  resumed = true
  const answer = await execute()
  assert.equal(answer.incomplete, undefined, answer.reason)
  assert.equal(actions.length, 0)
  assert.equal(premature, stress)
  assert.equal(restarts, stress ? 3 : 1)
  const hostReads = results.filter(item => item.id.startsWith('host_verify_'))
  assert.equal(hostReads.length, stress ? 1 : 0, JSON.stringify(hostReads.map(r => [r.name, r.id])))
  assert.ok(hostReads.every(item => item.name === 'read_file' && item.result.ok === true))
  assert.equal(results.length, scheduled + hostReads.length)
  assert.equal(new Set(results.map(item => item.id)).size, results.length)
  t.diagnostic(JSON.stringify({ scripted: true, restarts, tools: results.length, modelRounds: outbound.length, compacted }))
  assert.match(outbound.find(item => item.resumed).brief, /diagnose_failure/u)
  assert.match(outbound.find(item => item.resumed).brief, /Verify all prices/u)
  assert.ok(outbound.some(item => item.resumed && item.brief.includes('rerun_check')))
  assert.equal(outbound.at(-1).repairs, 0, 'the current evidence supersedes the earlier failure')
  assert.equal(results.filter(item => item.name === 'edit_file').length, 2)
  assert.deepEqual(results.filter(item => item.name === 'run_project_check').map(item => item.result.exitCode), [1, 0])
  assert.match(results.findLast(item => item.name === 'run_project_check').result.stdout, /(?:pass|passed)\s+1|1\s+pass/iu)
  assert.equal(read('amount.js'), original.replace('return n', 'return n * 100'))
  assert.equal(read('price.js'), caller.replace(' + 1', ''))
  assert.equal(final.completionGuards.taskVerificationRepair.pending.length, 0)
  assert.ok(progress.some(item => item.nextAction === 'diagnose_failure' && item.pendingChecks === 1))
  assert.ok(progress.some(item => item.nextAction === 'rerun_check' && item.openSteps === 2))
  assert.equal(progress.at(-1).pendingChecks, undefined)
  assert.equal(progress.at(-1).openSteps, undefined)
  assert.equal(final.messages.some(message => message.content?.startsWith?.('Current turn progress.')), false)
})
