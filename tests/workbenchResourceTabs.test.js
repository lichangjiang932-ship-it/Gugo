import assert from 'node:assert/strict'
import test from 'node:test'
import { reducer } from '../src/store/appReducer.js'
import { workspaceScopeKey, readScopedWorkspaceTabs } from '../src/pages/ChatSplit/preview/previewTabs.js'
import { terminalSessionKey } from '../src/lib/desktopTerminalSessions.js'

const scope = (sessionId, ownerScope = 'owner', workspacePath = '/project') => workspaceScopeKey({ ownerScope, sessionId, workspacePath })
const artifact = (path, url = '/fixture') => ({ directFile: { workspaceFile: true, id: 'workspace:' + path, filename: path.split('/').at(-1), path, url, type: 'text' } })
const initial = () => ({ sessions: [], user: { id: 'owner' }, isLoggedIn: true, sessionCatalogSource: { backendInstanceId: 'host' }, previewTabs: [], previewActiveId: '', previewArtifact: null })
const action = (state, type, scopeKey, payload) => reducer(state, { type, scopeKey, payload })

test('all resource types use a single ordered registry; reopening focuses, closing selects a neighbor', () => {
  const key = scope('one')
  let state = action(initial(), 'OPEN_WORKBENCH_TOOL', key, { tool: 'entry' })
  state = action(state, 'OPEN_WORKBENCH_TOOL', key, { tool: 'files' })
  state = action(state, 'OPEN_PREVIEW_ARTIFACT', key, artifact('/project/a/readme.txt'))
  state = action(state, 'OPEN_WORKBENCH_TOOL', key, { tool: 'terminal' })
  state = action(state, 'OPEN_PREVIEW_ARTIFACT', key, artifact('/project/b/readme.txt'))
  state = action(state, 'OPEN_PREVIEW_ARTIFACT', key, artifact('/project/a/readme.txt', '/new-ticket'))
  const visible = readScopedWorkspaceTabs(state, key)
  assert.deepEqual(visible.tabs.map(tab => tab.tool || tab.artifact.directFile.path), ['entry', 'files', '/project/a/readme.txt', 'terminal', '/project/b/readme.txt'])
  assert.equal(visible.activeId, visible.tabs[2].id)
  assert.equal(visible.tabs[2].artifact.directFile.url, '/new-ticket')
  state = action(state, 'CLOSE_PREVIEW_TAB', key, visible.activeId)
  assert.equal(readScopedWorkspaceTabs(state, key).activeId, visible.tabs[3].id)
  assert.equal(state.previewArtifact, null)
})

test('session, owner and workspace boundaries isolate resources; legacy actions do not clear scoped tabs', () => {
  const one = scope('one')
  const two = scope('two')
  const otherOwner = scope('one', 'other')
  const otherRoot = scope('one', 'owner', '/other')
  let state = action(initial(), 'OPEN_PREVIEW_ARTIFACT', one, artifact('/project/one.txt'))
  state = action(state, 'OPEN_WORKBENCH_TOOL', two, { tool: 'browser' })
  state = action(state, 'OPEN_PREVIEW_ARTIFACT', otherRoot, artifact('/other/one.txt'))
  assert.equal(readScopedWorkspaceTabs(state, otherOwner).tabs.length, 0)
  assert.equal(readScopedWorkspaceTabs(state, one).tabs[0].artifact.directFile.path, '/project/one.txt')
  const oneId = readScopedWorkspaceTabs(state, one).activeId
  state = action(state, 'ACTIVATE_PREVIEW_TAB', two, oneId)
  assert.equal(readScopedWorkspaceTabs(state, two).tabs[0].tool, 'browser')
  state = reducer(state, { type: 'OPEN_PREVIEW_ARTIFACT', payload: artifact('/legacy.txt') })
  state = reducer(state, { type: 'CLOSE_PREVIEW_ARTIFACT' })
  assert.equal(readScopedWorkspaceTabs(state, one).tabs.length, 1)
  assert.equal(readScopedWorkspaceTabs(state, two).tabs.length, 1)
  assert.equal(readScopedWorkspaceTabs(state, otherRoot).tabs.length, 1)
  state = reducer(state, { type: 'LOGOUT' })
  assert.equal(state.previewTabs.length, 0)
  assert.deepEqual(state.previewScopeActiveIds, {})
})

test('explicit browser requests are consumed once without closing other resources or switching active tab', () => {
  const key = scope('one')
  let state = action(initial(), 'OPEN_WORKBENCH_TOOL', key, { tool: 'browser', url: 'http://localhost:5175', request: 'first' })
  const browser = readScopedWorkspaceTabs(state, key).tabs[0]
  state = action(state, 'OPEN_PREVIEW_ARTIFACT', key, artifact('/project/report.txt'))
  const active = readScopedWorkspaceTabs(state, key).activeId
  state = action(state, 'CONSUME_WORKBENCH_NAVIGATION', key, { tabId: browser.id, request: 'first' })
  assert.equal(readScopedWorkspaceTabs(state, key).activeId, active)
  assert.equal(readScopedWorkspaceTabs(state, key).tabs[0].navigation, undefined)
  state = action(state, 'OPEN_WORKBENCH_TOOL', key, { tool: 'browser', url: 'https://example.org', request: 'second' })
  assert.equal(readScopedWorkspaceTabs(state, key).tabs.length, 2)
  state = action(state, 'CONSUME_WORKBENCH_NAVIGATION', key, { tabId: browser.id, request: 'first' })
  assert.equal(readScopedWorkspaceTabs(state, key).tabs[0].navigation.url, 'https://example.org')
})

test('terminal lookup keys separate session/owner scopes without changing shell working-directory argument', () => {
  assert.notEqual(terminalSessionKey('/project', scope('one')), terminalSessionKey('/project', scope('two')))
  assert.notEqual(terminalSessionKey('/project', scope('one')), terminalSessionKey('/project', scope('one', 'other')))
  assert.equal(terminalSessionKey('/project'), '/project')
})

test('diff target commands are one-shot, and an outdated or rejected command cannot replace the accepted mode', () => {
  const key = scope('one')
  let state = action(initial(), 'OPEN_WORKBENCH_TOOL', key, { tool: 'diff', mode: 'session', request: 'first' })
  const diff = readScopedWorkspaceTabs(state, key).tabs[0]
  assert.deepEqual(diff.navigation, { mode: 'session', request: 'first' })
  state = action(state, 'CONSUME_WORKBENCH_NAVIGATION', key, { tabId: diff.id, request: 'first', accepted: true })
  assert.equal(readScopedWorkspaceTabs(state, key).tabs[0].navigation, undefined)
  state = action(state, 'OPEN_WORKBENCH_TOOL', key, { tool: 'diff', mode: 'all', request: 'second' })
  const beforeStale = state
  state = action(state, 'CONSUME_WORKBENCH_NAVIGATION', key, { tabId: diff.id, request: 'first' })
  assert.equal(state, beforeStale)
  state = action(state, 'CONSUME_WORKBENCH_NAVIGATION', key, { tabId: diff.id, request: 'second', accepted: false })
  assert.equal(readScopedWorkspaceTabs(state, key).tabs[0].mode, 'session')
  assert.equal(readScopedWorkspaceTabs(state, key).tabs[0].navigation, undefined)
  state = action(state, 'OPEN_WORKBENCH_TOOL', key, { tool: 'diff', mode: 'all', request: 'third' })
  state = action(state, 'CONSUME_WORKBENCH_NAVIGATION', key, { tabId: diff.id, request: 'third', accepted: true })
  assert.equal(readScopedWorkspaceTabs(state, key).tabs[0].mode, 'all')
})
