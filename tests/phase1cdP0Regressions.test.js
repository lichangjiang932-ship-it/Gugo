import assert from 'node:assert/strict'
import test from 'node:test'

import { createToolLoopGuard } from '../server/utils/toolLoopGuard.js'
import { createSlashCommandRegistry } from '../src/lib/slashCommandRegistry.js'
import { registerCoreSlashCommands } from '../src/lib/slashCoreCommands.js'
import {
  buildDesktopPetMenuTemplate,
  closePetWindowWithMain,
  ensureMainWindowVisible,
  normalizePetStatusPayload,
} from '../desktop/petWindowLifecycle.js'

test('toolLoopGuard allows normal distinct grep_code/find_files searches and truncated read_file pagination', () => {
  const guard = createToolLoopGuard({
    maxRepeatedCalls: 4,
    maxRepeatedObservations: 4,
    maxSameTargetObservations: 6,
    observationWindowSize: 20,
  })
  // 10 distinct zero-match grep_code patterns with no path must NOT trip observation or target thrash
  for (let i = 0; i < 10; i += 1) {
    const call = { name: 'grep_code', args: { pattern: `symbol_${i}` } }
    assert.equal(guard.before(call).ok, true)
    const out = guard.afterCall(call, { ok: true, matches: [], count: 0 })
    assert.equal(out.ok, true, `distinct search ${i} must not thrash`)
  }
  // 10 sequential paginated chunks of a genuinely truncated large file must NOT trip target thrash
  for (let page = 1; page <= 10; page += 1) {
    const call = { name: 'read_file', args: { path: 'src/big.js', offset: page * 200, limit: 200 } }
    assert.equal(guard.before(call).ok, true)
    const out = guard.afterCall(call, {
      ok: true,
      path: 'src/big.js',
      content: `page-${page}`,
      truncated: true,
    })
    assert.equal(out.ok, true, `truncated pagination page ${page} must not thrash`)
  }
  // Truly repeated identical zero-match search still trips repeated_tool_observation
  const dupGuard = createToolLoopGuard({
    maxRepeatedCalls: 20,
    maxWindowRepeatedCalls: 20,
    maxRepeatedObservations: 2,
    observationWindowSize: 10,
  })
  for (let i = 0; i < 3; i += 1) {
    const call = { name: 'grep_code', args: { pattern: 'same_missing_symbol' } }
    const out = dupGuard.afterCall(call, { ok: true, matches: [], count: 0 })
    if (i < 2) assert.equal(out.ok, true)
    else assert.equal(out.result.code, 'repeated_tool_observation')
  }
})

test('slashCommandRegistry ranks exact command names first instead of executing /init on /new', () => {
  const registry = createSlashCommandRegistry({ storage: null })
  registerCoreSlashCommands(registry, { lang: 'en' })
  for (const name of ['new', 'plan', 'pet', 'status', 'compact', 'continue', 'goals', 'init', 'mcp', 'feedback']) {
    const results = registry.listCommands({ query: name })
    assert.equal(results[0]?.name, name, `query "/${name}" must rank /${name} first, got /${results[0]?.name}`)
  }
})

test('/new and /continue preserve workspacePath when active session belongs to a project', async () => {
  const registry = createSlashCommandRegistry({ storage: null })
  registerCoreSlashCommands(registry, { lang: 'zh-CN' })
  const state = {
    activeSessionId: 's1',
    sessions: [{
      id: 's1',
      title: '星盘项目',
      workspacePath: 'D:\\destok\\teaching\\星盘',
      messages: [{ role: 'user', content: '补充星盘计算' }],
    }],
  }
  const newActions = []
  await registry.getCommand('new').handler('', {
    getState: () => state,
    dispatch: (a) => newActions.push(a),
  })
  assert.deepEqual(newActions, [{
    type: 'START_NEW_DRAFT',
    payload: { workspacePath: 'D:\\destok\\teaching\\星盘' },
  }])

  const contActions = []
  await registry.getCommand('continue').handler('', {
    getState: () => state,
    createId: () => 's2',
    dispatch: (a) => contActions.push(a),
  })
  assert.equal(contActions[0].type, 'NEW_SESSION')
  assert.equal(contActions[0].payload.workspacePath, 'D:\\destok\\teaching\\星盘')
  assert.equal(contActions[1].type, 'SET_SESSION_DRAFT')
  assert.match(contActions[1].payload.text, /补充星盘计算/)
})

test('desktop petWindowLifecycle closes pet with main window, recreates main on second-instance, and supports approval/paused', () => {
  let closed = false
  const fakePet = { isDestroyed: () => false, close: () => { closed = true } }
  assert.equal(closePetWindowWithMain(fakePet), true)
  assert.equal(closed, true)

  let loadedUrl = ''
  let focused = false
  let mainRef = null
  const created = ensureMainWindowVisible({
    getMainWindow: () => mainRef,
    setMainWindow: (next) => { mainRef = next },
    createMainWindow: () => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      loadURL: (u) => { loadedUrl = u },
      show: () => {},
      focus: () => { focused = true },
    }),
    applicationOrigin: 'http://127.0.0.1:5175',
  })
  assert.ok(created)
  assert.equal(loadedUrl, 'http://127.0.0.1:5175')
  assert.equal(focused, true)

  const menu = buildDesktopPetMenuTemplate({ locale: 'zh-CN', onShowMainWindow: () => {}, onHidePet: () => {} })
  assert.equal(menu[0].label, '打开 Gugo 主窗口')
  assert.deepEqual(normalizePetStatusPayload({ kind: 'approval', tool: 'bash_exec' }), { kind: 'approval', tool: 'bash_exec' })
  assert.deepEqual(normalizePetStatusPayload({ kind: 'paused' }), { kind: 'paused', tool: '' })
})
