import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionOutcomes, outcomeManifest } from '../src/pages/ChatSplit/outcomes/sessionOutcomes.js'
import { translateKey } from '../src/i18n/translations.js'
import { collectArtifacts } from '../src/pages/ChatSplit/rightWorkbench/rightWorkbenchArtifacts.js'

const scope = { ownerScope: '["host","owner"]', sessionId: 'session' }
const local = (turn, path = '/repo/out.txt', retained = false) => ({
  role: 'assistant', id: turn, meta: {
    serverTurnId: turn,
    [retained ? 'retainedLocalFiles' : 'verifiedLocalFiles']: [{ id: 'file-' + turn, path, filename: path.split('/').at(-1) }],
  },
})
const managed = (id, extra = {}) => ({ id, role: 'assistant', meta: {
  serverTurnId: 't-' + id, serverArtifacts: [{ id, filename: id + '.txt', url: '/api/artifacts/' + id + '/download' }],
  serverDeliveryArtifactIds: [id], ...extra,
} })

test('file list evicts revoked and deleted receipts but accepts a later recreation', () => {
  const messages = [local('old'), local('more', '/repo/more.txt'), managed('doc'), { role: 'assistant', meta: {
    deletedLocalFiles: ['/repo/out.txt'], revokedReceiptIds: ['file-more'], revokedArtifactIds: ['doc'],
  } }]
  assert.deepEqual(collectArtifacts(messages, [], scope), [])
  const current = collectArtifacts([...messages, local('new')], [], scope)
  assert.equal(current.length, 1)
  assert.equal(current[0].messageId, 'new')
})

test('a session review ignores cancelled managed files, drafts and foreign records', () => {
  const messages = [
    managed('cancelled', { cancelled: true }), managed('blocked', { serverConnectionState: 'blocked' }),
    managed('draft', { streaming: true }), managed('foreign', { ownerScope: '["host","other"]' }),
    managed('inconsistent', { backendId: 'host', userId: 'owner', ownerScope: '["host","other"]' }),
    managed('invalid-scope', { ownerScope: 'malformed' }),
    managed('foreign-session', { serverSessionId: 'another' }), managed('ready'), managed('ready'),
  ]
  assert.deepEqual(collectArtifacts(messages, [], scope).map(file => file.id), ['ready'])
})

test('outcomes use real verdicts and retain original message coordinates, not uploads, prose, or other sessions', () => {
  const check = (id, extra = {}) => ({ id, name: 'run_project_check', status: 'success',
    result: { check: 'test', ok: true, passed: true, verificationVerdict: 'passed', ...extra } })
  const edit = { name: 'edit_file', status: 'success', result: { ok: true, path: '/repo/src/total.js' } }
  const messages = [
    { role: 'user', content: 'Build a report', attachments: [{ id: 'upload', url: '/api/upload' }] },
    managed('first', { toolCalls: [check('call')] }),
    { role: 'user', content: 'Check again' },
    managed('foreign', { ownerScope: '["host","bob"]', toolCalls: [check('foreign')] }),
    { ...local('turn2'), content: 'ALL TESTS PASS', meta: {
      ...local('turn2').meta,
      toolCalls: [check('call'), edit, check('timed', { timedOut: true }), check('skipped', { executed: false }),
        check('last', { stdout: 'PRIVATE_LOG' }), check('last'), check('bare', { verificationVerdict: undefined })],
    } },
  ]
  const result = sessionOutcomes({ ...scope, workspacePath: '/repo', messages })
  assert.deepEqual(result.outputs.map(row => row.index), [4, 1])
  assert.deepEqual(result.changes.map(row => row.name), ['src/total.js'])
  assert.deepEqual(result.checks.map(row => row.status), ['inconclusive', 'passed', 'notRun', 'inconclusive', 'changedAfter', 'changedAfter'])
  assert.equal(result.changes[0].index, 4)
  const latest = sessionOutcomes({ ...scope, messages, latest: true })
  assert.deepEqual(latest.outputs.map(row => row.index), [4])
  assert.equal(latest.checks.length, 5)
  assert.equal(latest.changes[0].name, 'total.js')
  assert.deepEqual(sessionOutcomes({ messages }).checks, [])
  const manifest = outcomeManifest(result, key => translateKey(key, 'zh'))
  assert.match(manifest, /src\/total.js/u)
  assert.doesNotMatch(manifest, /\/repo|\/api|PRIVATE_LOG|ALL TESTS|upload|foreign/u)
})

test('a newer retained local file supersedes the managed delivery it replaced even across turns', () => {
  const latest = local('latest', '/repo/new.txt', true)
  latest.meta.retainedLocalFiles[0].relatedArtifactIds = ['old']
  const files = collectArtifacts([managed('old'), latest], [], scope)
  assert.equal(files.length, 1)
  assert.ok(files[0].verificationPending)
})
