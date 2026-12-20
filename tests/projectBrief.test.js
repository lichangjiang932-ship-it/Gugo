import test from 'node:test'
import assert from 'node:assert/strict'
import { projectWorkspaceKey } from '../shared/projectWorkspaceKey.js'
import { projectBrief, recentProjectSessions } from '../src/pages/ChatSplit/chatMessages/projectContinuity.js'
import { translateKey } from '../src/i18n/translations.js'

const t = (key, vars = {}) => translateKey(key, 'en').replace(/\{(\w+)\}/gu, (_, name) => vars[name])
const project = { workspacePath: 'D:/Code/Repo', userId: 'owner', agentId: 'editor', id: 'a', messages: [{ role: 'assistant' }] }

test('workspace comparisons preserve root identity, handle Windows and reject ambiguous paths', () => {
  assert.equal(projectWorkspaceKey('D:\\Code\\Repo\\'), projectWorkspaceKey('d:/code/repo'))
  assert.equal(projectWorkspaceKey('\\\\Share\\Docs\\'), '//share/docs')
  assert.notEqual(projectWorkspaceKey('/Repo'), projectWorkspaceKey('/repo'))
  assert.notEqual(projectWorkspaceKey('/'), projectWorkspaceKey(''))
  assert.notEqual(projectWorkspaceKey('C:/'), projectWorkspaceKey('C:'))
  assert.equal(projectWorkspaceKey('project'), null)
  assert.equal(projectWorkspaceKey('/a/../b'), null)
})

test('only the eight most recent sessions from the current owner, agent and root are eligible', () => {
  const sessions = Array.from({ length: 10 }, (_, index) => ({ ...project, id: String(index), updatedAt: index }))
  const history = { userId: 'owner', ownerScope: 'backend-owner', agentId: 'editor', activeSessionId: '8',
    sessions: [...sessions, ...[{ workspacePath: 'D:/Code' }, { agentId: 'other' }, { userId: 'other' }, { deletedAt: 1 },
      { archived: true }, { messages: [] }].map(change => ({ ...project, updatedAt: 100, ...change }))] }
  assert.deepEqual(recentProjectSessions(history, 'd:/code/repo').map(s => s.id), ['9', '7', '6', '5', '4', '3', '2', '1'])
  assert.deepEqual(recentProjectSessions(history, ''), [])
  assert.deepEqual(recentProjectSessions({ ...history, ownerScope: null }, project.workspacePath), [])
})

test('brief carries bounded recorded work and no assistant prose, secrets, failed or nonexecuted changes', () => {
  const file = (path, extra) => ({ name: 'edit_file', status: 'success', result: { ok: true, path, ...extra } })
  const messages = [{ role: 'assistant', content: 'PRIVATE_REPLY', meta: {
    failed: true, toolCalls: [file('src/cart.js'), file('outside.js', { executed: false }), file('C:/Other/other.js'),
      file('dry.js', { dryRun: true }), file('uncertain.js', { requiresUserVerification: true })],
    serverFailure: { incompleteReason: 'task_verification_repair_pending',
      taskVerification: { checks: [{ status: 'failed', diagnostic: 'PRIVATE_LOG' }, { status: 'passed' }] } },
  } }]
  const todos = [...Array.from({ length: 7 }, (_, index) => ({ content: 'Task ' + index, status: 'pending' })),
    { content: 'Check price', status: 'in_progress' }]
  const brief = projectBrief({ ...project, title: 'token=HIDDEN', messages, todos }, t, 'en')
  assert.equal(brief.canDraft, true)
  assert.match(brief.text, /src\/cart.js/)
  assert.doesNotMatch(brief.text, /PRIVATE_|HIDDEN|other.js|outside.js|dry.js|uncertain.js|Task 6/)
  assert.match(brief.text, /fresh run: 1/u)
  const tasks = brief.text.split('\n').filter(line => /^• (?:Check price|Task )/u.test(line))
  assert.deepEqual(tasks, ['• Check price', '• Task 0', '• Task 1', '• Task 2', '• Task 3'])
  assert.equal(brief.text, projectBrief({ ...project, title: 'token=HIDDEN', messages, todos }, t, 'en').text)
})

test('unresolved, streaming, cancelled or interrupted turns only allow visiting the original session', () => {
  for (const meta of [{ cancelled: true }, { interrupted: true }, { streaming: true }, { paused: true },
    { serverFailure: { code: 'SIDE_EFFECT_OUTCOME_UNKNOWN' } }, { serverRecoveryBlocked: true }]) {
    assert.equal(projectBrief({ ...project, messages: [{ role: 'assistant', meta }] }, t, 'en').canDraft, false)
  }
})
