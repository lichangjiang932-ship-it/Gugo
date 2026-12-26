import assert from 'node:assert/strict'
import test from 'node:test'
import { compactToolResultContent } from '../server/services/contextCompactionMetrics.js'

import {
  applyRollingToolResultBudget,
  collapseSupersededToolResults,
  compactForModel,
} from '../server/services/contextCompactionRuntime.js'
import {
  buildCompaction,
  extractCompactionState,
  toolPairingBalanced,
} from '../server/services/compactionService.js'

function callPair(id, name, args, result) {
  return [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    },
    {
      role: 'tool',
      tool_call_id: id,
      name,
      content: JSON.stringify(result),
    },
  ]
}

test('collapseSupersededToolResults collapses stale reads after mutation/re-read and repeated shell runs while preserving non-overlapping slices', () => {
  const bigBody = 'export const value = 1\n'.repeat(400)
  const messages = [
    { role: 'user', content: 'Fix src/app.js and inspect src/slices.js.' },
    // Superseded by edit_file on src/app.js
    ...callPair('r1', 'read_file', { path: 'src/app.js' }, { ok: true, path: 'src/app.js', totalLines: 400, content: bigBody }),
    // Non-overlapping slice 1 of src/slices.js (must NOT be superseded by slice 2)
    ...callPair('s1', 'read_file', { path: 'src/slices.js', offset: 1, limit: 50 }, { ok: true, path: 'src/slices.js', offset: 1, returnedLines: 50, totalLines: 200, content: 'slice1\n'.repeat(200) }),
    // Non-overlapping slice 2 of src/slices.js
    ...callPair('s2', 'read_file', { path: 'src/slices.js', offset: 51, limit: 50 }, { ok: true, path: 'src/slices.js', offset: 51, returnedLines: 50, totalLines: 200, content: 'slice2\n'.repeat(200) }),
    // Failed test run #1 (superseded by later npm test run #2)
    ...callPair('t1', 'bash_exec', { command: 'npm test', cwd: '.' }, {
      ok: false,
      command: 'npm test',
      cwd: '.',
      exitCode: 1,
      stdout: `${'noise '.repeat(300)}\nFAIL test/app.test.js expected 2 got 1`,
      stderr: 'AssertionError in app.test.js:18',
      fullOutputPath: '/tmp/tool-logs/run-1.log',
    }),
    // Mutation to src/app.js -> supersedes r1
    ...callPair('e1', 'edit_file', { path: 'src/app.js' }, { ok: true, path: 'src/app.js', replacedCount: 1 }),
    // Fresh test run #2 (latest batch -> protected & verbatim)
    ...callPair('t2', 'bash_exec', { command: 'npm test', cwd: '.' }, {
      ok: true,
      command: 'npm test',
      cwd: '.',
      exitCode: 0,
      stdout: 'all tests passed',
      stderr: '',
    }),
  ]

  const collapsed = collapseSupersededToolResults(messages)
  assert.equal(collapsed.compactedCount, 2)
  assert.equal(toolPairingBalanced(collapsed.messages).ok, true)

  const r1 = JSON.parse(collapsed.messages.find((m) => m.tool_call_id === 'r1').content)
  assert.equal(r1.contextCompacted, true)
  assert.equal(r1.supersededBy, 'later_file_mutation')
  assert.equal(r1.path, 'src/app.js')

  const s1 = JSON.parse(collapsed.messages.find((m) => m.tool_call_id === 's1').content)
  const s2 = JSON.parse(collapsed.messages.find((m) => m.tool_call_id === 's2').content)
  assert.equal(s1.contextCompacted, undefined, 'non-overlapping slice 1 must stay verbatim')
  assert.equal(s2.contextCompacted, undefined, 'non-overlapping slice 2 must stay verbatim')

  const t1 = JSON.parse(collapsed.messages.find((m) => m.tool_call_id === 't1').content)
  assert.equal(t1.contextCompacted, true)
  assert.equal(t1.supersededBy, 'later_command_run')
  assert.equal(t1.exitCode, 1)
  assert.equal(t1.fullOutputPath, '/tmp/tool-logs/run-1.log')
  assert.match(t1.stderrTail, /app\.test\.js:18/)
  assert.match(t1.stdoutTail, /expected 2 got 1/)

  const t2 = JSON.parse(collapsed.messages.find((m) => m.tool_call_id === 't2').content)
  assert.equal(t2.contextCompacted, undefined)
  assert.equal(t2.stdout, 'all tests passed')
})

test('compactForModel avoids destructive full compaction when collapsing superseded outputs drops tokens below threshold', async () => {
  const staleRead = 'const x = 1\n'.repeat(2500)
  const messages = [
    { role: 'user', content: 'Update src/core.js until tests pass.' },
    ...callPair('r-old', 'read_file', { path: 'src/core.js' }, { ok: true, path: 'src/core.js', totalLines: 2500, content: staleRead }),
    ...callPair('e-1', 'edit_file', { path: 'src/core.js' }, { ok: true, path: 'src/core.js', replacedCount: 1 }),
    ...callPair('r-new', 'read_file', { path: 'src/core.js' }, { ok: true, path: 'src/core.js', totalLines: 10, content: 'export const x = 2\n' }),
  ]

  // Threshold for contextWindow=8192 is 6553; raw messages exceed it due to r-old,
  // but collapsing superseded r-old drops tokens far below threshold.
  const prepared = await compactForModel({
    messages,
    tools: [],
    contextWindow: 8192,
    semanticSummary: 'off',
  })

  assert.equal(prepared.compacted, false, 'should avoid destructive full compaction when only superseded reads overflowed')
  assert.ok(prepared.supersededToolResultsCollapsed >= 1)
  assert.equal(toolPairingBalanced(prepared.messages).ok, true)
  const rOld = JSON.parse(prepared.messages.find((m) => m.tool_call_id === 'r-old').content)
  assert.equal(rOld.supersededBy, 'later_file_mutation')
  const rNew = JSON.parse(prepared.messages.find((m) => m.tool_call_id === 'r-new').content)
  assert.equal(rNew.content, 'export const x = 2\n')
})

test('clearing the active checklist prevents an older tool result from restoring it during compaction', () => {
  const todos = [{ content: 'Obsolete work', status: 'pending' }]
  const messages = callPair('old', 'manage_todos', { todos }, { ok: true, todos })
  assert.deepEqual(extractCompactionState(messages).todos, todos)
  assert.deepEqual(extractCompactionState(messages, { pendingMutations: ['new.js'] }).todos, todos)
  assert.deepEqual(extractCompactionState(messages, { todos: [] }).todos, [])
  const work = { toolResults: 5, impact: { tests: ['direct.test.js'], dependentTests: ['indirect.test.js'], partial: true } }
  const result = extractCompactionState(messages, { todos: [], work })
  assert.deepEqual(result.todos, [])
  assert.deepEqual(result.progress.tests, ['direct.test.js'])
  assert.deepEqual(result.progress.dependentTests, ['indirect.test.js'])
  assert.equal(result.progress.impactPartial, true)
})

test('compaction separates proposals, dry runs, rejected edits, and failed reads from observed work', () => {
  const state = extractCompactionState([
    ...callPair('denied', 'edit_file', { path: 'a.js' }, { ok: false, path: 'a.js', code: 'approval_denied' }),
    ...callPair('dry', 'apply_patch', { patch: '*** Update File: dry.js' }, { ok: true, dry_run: true, changedPaths: ['dry.js'] }),
    ...callPair('read', 'read_file', { path: 'absent.js' }, { ok: false, path: 'absent.js' }),
    ...callPair('todo', 'manage_todos', { todos: [{ content: 'pretend', status: 'completed' }] }, { ok: false }),
    ...callPair('actual', 'edit_file', { path: 'proposed.js' }, { ok: true, path: 'changed.js', changed: true }),
    ...callPair('noop', 'write_file', { path: 'noop.js' }, { ok: true, path: 'noop.js', changed: false }),
    callPair('pending', 'write_file', { path: 'future.js' }, { ok: true })[0],
  ])
  assert.deepEqual(state.modifiedFiles, ['changed.js'])
  assert.deepEqual(state.readFiles, [])
  assert.deepEqual(state.todos, [])
  assert.equal(state.pendingToolCalls[0].id, 'pending')
  assert.ok(state.files.includes('future.js'))
})

test('repeated compaction cannot turn a proposal or an unknown result into a confirmed edit', () => {
  for (const flags of [
    { dry_run: true }, { dryRun: true }, { executed: false }, { deniedByUser: true },
    { cancelled: true }, { interrupted: true }, { aborted: true }, { timedOut: true },
    { requiresUserVerification: true }, { changed: false }, { changedAbsolutePaths: [] },
    { timed_out: true }, { timeout: true }, { policyDenied: true }, { expired: true },
    { paused: true }, { incomplete: true }, { status: 'failed' }, { status: 'cancelled' },
    { isError: true }, { error: 'interrupted' },
  ]) {
    const receipt = { ok: true, path: 'file.js', ...flags }
    const compact = JSON.parse(compactToolResultContent(compactToolResultContent(receipt)))
    for (const result of [receipt, compact]) {
      const state = extractCompactionState(callPair('edit', 'write_file', { path: 'file.js' }, result))
      assert.deepEqual(state.modifiedFiles, [], JSON.stringify(flags))
    }
    if (flags.requiresUserVerification) assert.equal(compact.requiresUserVerification, true)
  }
  const partial = JSON.parse(compactToolResultContent({ path: 'proposal.js' }))
  assert.notEqual(partial.ok, true)
})

test('compaction preserves command failures and distinguishes HTTP status from process exit', () => {
  const failed = JSON.parse(compactToolResultContent(compactToolResultContent({
    ok: true, exit_code: 2, stderr: 'command failed',
  })))
  assert.equal(failed.ok, false)
  assert.equal(failed.stderrTail, 'command failed')
  const state = extractCompactionState([
    ...callPair('http', 'web_fetch', {}, { ok: true, statusCode: 200 }),
    ...callPair('shell', 'bash_exec', { command: 'npm test' }, { ok: true, statusCode: 1 }),
  ])
  assert.deepEqual(state.toolResults.map(item => item.ok), [true, false])
  assert.equal(state.commands[0].exitCode, 1)
})

test('extractCompactionState and buildCompaction preserve modified vs inspected files, failed diagnostics, todos, and active verification debt', () => {
  const messages = [
    { role: 'user', content: 'Fix billing calculation and verify tests.' },
    ...callPair('r1', 'read_file', { path: 'src/billing.js', offset: 20, limit: 40 }, { ok: true, path: 'src/billing.js', content: 'code' }),
    ...callPair('e1', 'edit_file', { path: 'src/billing.js' }, { ok: true, path: 'src/billing.js', replacedCount: 1 }),
    ...callPair('todo1', 'manage_todos', {
      todos: [
        { content: 'Fix rounding bug', status: 'completed' },
        { content: 'Re-run full test suite', status: 'in_progress' },
      ],
    }, { ok: true }),
    ...callPair('sh1', 'bash_exec', { command: 'npm test' }, {
      ok: false,
      command: 'npm test',
      exitCode: 1,
      error: 'Test suite failed',
      stderr: 'AssertionError: expected 100 to equal 101 at billing.test.js:55',
      stdout: '1 failing',
      fullOutputPath: '/tmp/tool-logs/npm-test.log',
    }),
    { role: 'assistant', content: 'Investigating remaining failure.' },
    { role: 'user', content: 'Keep going.' },
  ]

  const activeState = {
    pendingMutations: ['src/billing.js'],
    pendingDeletions: ['src/old.js'],
    repairRequired: 'Run npm test and confirm 0 failures.',
    todos: [
      { content: 'Fix rounding bug', status: 'completed' },
      { content: 'Re-run full test suite', status: 'in_progress' },
    ],
  }

  const state = extractCompactionState(messages, activeState)
  assert.deepEqual(state.modifiedFiles, ['src/billing.js'])
  assert.deepEqual(state.readFiles, ['src/billing.js (L20-L59)'])
  assert.equal(state.failedDiagnostics.length, 1)
  assert.match(state.failedDiagnostics[0].stderrTail, /billing\.test\.js:55/)
  assert.equal(state.failedDiagnostics[0].fullOutputPath, '/tmp/tool-logs/npm-test.log')
  assert.equal(state.todos.length, 2)

  const compacted = buildCompaction({ messages, keepMessages: 1, force: true, activeState })
  assert.equal(compacted.ok, true)
  assert.match(compacted.summaryText, /Modified \/ created \/ deleted:\n- src\/billing\.js/)
  assert.match(compacted.summaryText, /Inspected:\n- src\/billing\.js \(L20-L59\)/)
  assert.match(compacted.summaryText, /billing\.test\.js:55/)
  assert.match(compacted.summaryText, /\/tmp\/tool-logs\/npm-test\.log/)
  assert.match(compacted.summaryText, /\[in_progress\] Re-run full test suite/)
  assert.match(compacted.summaryText, /Unverified mutations pending verification: src\/billing\.js/)
  assert.match(compacted.summaryText, /Pending deletions|Unverified deletions pending verification: src\/old\.js/)
  assert.match(compacted.summaryText, /Run npm test and confirm 0 failures\./)
})

test('applyRollingToolResultBudget reports supersededCount separately from budget compaction', () => {
  const body = 'line\n'.repeat(1500)
  const messages = [
    { role: 'user', content: 'Read file twice.' },
    ...callPair('r1', 'read_file', { path: 'a.js' }, { ok: true, path: 'a.js', content: body }),
    ...callPair('r2', 'read_file', { path: 'a.js' }, { ok: true, path: 'a.js', content: 'fresh' }),
  ]
  const rolled = applyRollingToolResultBudget(messages, { maxTokens: 50_000 })
  assert.equal(rolled.supersededCount, 1)
  assert.equal(rolled.compactedCount, 1)
})
