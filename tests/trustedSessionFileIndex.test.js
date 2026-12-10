import assert from 'node:assert/strict'
import test from 'node:test'
import {
  EMPTY_TRUSTED_SESSION_REFERENCES,
  createScopedSessionFileIndexStore,
  createTrustedSessionFileIndex,
  normalizeTrustedSessionScope,
} from '../src/lib/trustedSessionFileIndex.js'

const SCOPE_A = Object.freeze({
  ownerScope: '["backend-1","owner-alice"]',
  sessionId: 'session-1',
})
const SCOPE_B_SESSION = Object.freeze({
  ownerScope: '["backend-1","owner-alice"]',
  sessionId: 'session-2',
})
const SCOPE_B_OWNER = Object.freeze({
  ownerScope: '["backend-1","owner-bob"]',
  sessionId: 'session-1',
})
const SCOPE_B_BACKEND = Object.freeze({
  ownerScope: '["backend-2","owner-alice"]',
  sessionId: 'session-1',
})

function verifiedMessage({ id, turnId, files = [], content = 'Done.', extraMeta = {} }) {
  return {
    id,
    role: 'assistant',
    content,
    meta: {
      serverTurnId: turnId,
      verifiedLocalFiles: files,
      ...extraMeta,
    },
  }
}

test('scope normalization requires backend, owner, and session and fails closed otherwise', () => {
  const valid = normalizeTrustedSessionScope(SCOPE_A)
  assert.deepEqual(valid, {
    backendId: 'backend-1',
    ownerId: 'owner-alice',
    sessionId: 'session-1',
    scopeKey: '["backend-1","owner-alice","session-1"]',
  })
  for (const invalid of [
    {},
    { ownerScope: '["backend-1","owner-alice"]' },
    { sessionId: 'session-1' },
    { ownerScope: '["backend-1",""]', sessionId: 'session-1' },
    { ownerScope: 'not-a-valid-scope', sessionId: 'session-1' },
  ]) {
    assert.equal(normalizeTrustedSessionScope(invalid), null)
    const index = createTrustedSessionFileIndex({
      ...invalid,
      messages: [
        verifiedMessage({
          id: 'm1',
          turnId: 't1',
          files: [{ id: 'r1', path: 'D:\\work\\docs\\guide.html', filename: 'guide.html' }],
        }),
      ],
    })
    assert.equal(index.validScope, false)
    assert.equal(index.liveReferences, EMPTY_TRUSTED_SESSION_REFERENCES)
    assert.equal(index.resolveReference('docs/guide.html', SCOPE_A).reference, null)
  }
})

test('index rebuilds identically across cold reload and never scans prose or streaming drafts', () => {
  const messages = [
    verifiedMessage({
      id: 'm1',
      turnId: 't1',
      content: 'Unverified prose path D:\\secret\\keys.txt and docs/secret.html should never be indexed.',
      files: [{ id: 'r-guide', path: 'D:\\work\\docs\\guide.html', filename: 'guide.html', size: 512 }],
    }),
    {
      id: 'm2-streaming',
      role: 'assistant',
      content: 'Drafting report.html',
      meta: {
        streaming: true,
        serverTurnId: 't2',
        serverDeliveryArtifactIds: ['draft-1'],
        serverArtifacts: [{ id: 'draft-1', filename: 'report.html', url: '/api/artifacts/report.html' }],
      },
    },
    { id: 'm3', role: 'assistant', content: 'See docs/guide.html for details.', meta: { serverTurnId: 't3' } },
  ]
  const persistedJson = JSON.stringify(messages)
  const first = createTrustedSessionFileIndex({ ...SCOPE_A, revision: 3, messages })
  const reloaded = createTrustedSessionFileIndex({
    ...SCOPE_A,
    revision: 3,
    messages: JSON.parse(persistedJson),
  })

  assert.equal(first.validScope, true)
  assert.equal(reloaded.validScope, true)
  assert.equal(first.scopeKey, reloaded.scopeKey)
  assert.equal(first.byIndex[2].length, 1)
  assert.equal(reloaded.byIndex[2].length, 1)
  assert.equal(first.byIndex[2][0].durableReceiptId, reloaded.byIndex[2][0].durableReceiptId)
  assert.equal(reloaded.byIndex[2][0].url, '/api/local-files/verified/r-guide?turnId=t1')
  assert.equal(reloaded.resolveReference('docs/guide.html', { ...SCOPE_A, atIndex: 2 }).reference?.url,
    '/api/local-files/verified/r-guide?turnId=t1')
  assert.equal(reloaded.resolveReference('D:\\secret\\keys.txt', SCOPE_A).reference, null)
  assert.equal(reloaded.resolveReference('report.html', SCOPE_A).reference, null)
})

test('messages without receipt changes reuse the same immutable prior references', () => {
  const path = 'D:\\work\\docs\\guide.html'
  const file = verifiedMessage({ id: 'm1', turnId: 't1', files: [{ id: 'guide', path, filename: 'guide.html' }] })
  const user = { id: 'm2', role: 'user', content: 'Please check the guide' }
  const draft = { id: 'm3', role: 'assistant', content: 'Checking…', meta: { streaming: true } }
  const revokes = verifiedMessage({ id: 'm4', turnId: 't4', extraMeta: { revokedTurnIds: ['t1'] } })
  const { byIndex, liveReferences } = createTrustedSessionFileIndex({ ...SCOPE_A, messages: [file, user, draft, revokes, user, draft] })
  assert.ok(Object.isFrozen(byIndex[1]))
  assert.equal(byIndex[1][0].url, '/api/local-files/verified/guide?turnId=t1')
  assert.equal(byIndex[1], byIndex[2])
  assert.equal(byIndex[2], byIndex[3])
  assert.notEqual(byIndex[3], byIndex[4])
  assert.equal(byIndex[4].length, 0)
  assert.equal(byIndex[4], byIndex[5])
  assert.equal(byIndex[5], liveReferences)
})

test('file replacement supersedes prior receipt identity and superseded managed snapshots', () => {
  const path = 'D:\\work\\docs\\guide.html'
  const messages = [
    {
      id: 'm1',
      role: 'assistant',
      content: 'Initial hosted snapshot',
      meta: {
        serverTurnId: 't1',
        serverDeliveryArtifactIds: ['art-v1'],
        serverArtifacts: [{ id: 'art-v1', filename: 'guide.html', url: '/api/artifacts/guide-v1.html' }],
      },
    },
    verifiedMessage({
      id: 'm2',
      turnId: 't2',
      files: [{ id: 'r-v2', path, filename: 'guide.html', relatedArtifactIds: ['art-v1'] }],
    }),
    verifiedMessage({
      id: 'm3',
      turnId: 't3',
      files: [{ id: 'r-v3', path, filename: 'guide.html' }],
    }),
    { id: 'm4', role: 'assistant', content: 'Updated guide.html', meta: { serverTurnId: 't4' } },
  ]
  const index = createTrustedSessionFileIndex({ ...SCOPE_A, revision: 4, messages })
  assert.equal(index.byIndex[1].length, 1)
  assert.equal(index.byIndex[1][0].url, '/api/artifacts/guide-v1.html')
  assert.equal(index.byIndex[2].length, 1)
  assert.equal(index.byIndex[2][0].url, '/api/local-files/verified/r-v2?turnId=t2')
  assert.equal(index.byIndex[3].length, 1)
  assert.equal(index.byIndex[3][0].url, '/api/local-files/verified/r-v3?turnId=t3')
  assert.notEqual(index.byIndex[2][0].durableReceiptId, index.byIndex[3][0].durableReceiptId)
})

test('authoritative deletion evicts prior links until a later turn recreates and verifies the file', () => {
  const path = 'D:\\work\\docs\\guide.html'
  const messages = [
    verifiedMessage({
      id: 'm1',
      turnId: 't1',
      files: [{ id: 'r-1', path, filename: 'guide.html' }],
    }),
    {
      id: 'm2',
      role: 'assistant',
      content: 'Deleted old guide.',
      meta: {
        serverTurnId: 't2',
        toolCalls: [{
          id: 'call-del-1',
          name: 'delete_file',
          status: 'done',
          args: { path },
          result: { ok: true, path },
        }],
      },
    },
    { id: 'm3', role: 'assistant', content: 'No longer exists: docs/guide.html', meta: { serverTurnId: 't3' } },
    verifiedMessage({
      id: 'm4',
      turnId: 't4',
      files: [{ id: 'r-recreated', path, filename: 'guide.html' }],
    }),
    { id: 'm5', role: 'assistant', content: 'Recreated docs/guide.html', meta: { serverTurnId: 't5' } },
  ]
  const index = createTrustedSessionFileIndex({ ...SCOPE_A, revision: 5, messages })
  assert.equal(index.byIndex[1].length, 1)
  assert.equal(index.byIndex[2].length, 0)
  assert.equal(index.resolveReference('docs/guide.html', { ...SCOPE_A, atIndex: 2 }).reference, null)
  assert.equal(index.byIndex[4].length, 1)
  assert.equal(index.byIndex[4][0].url, '/api/local-files/verified/r-recreated?turnId=t4')
})

test('revocation by receipt id, turn id, path, and directory root fails closed without harming siblings', () => {
  const messages = [
    verifiedMessage({
      id: 'm1',
      turnId: 't1',
      files: [
        { id: 'r-secret', path: 'D:\\vault\\private\\plan.md', filename: 'plan.md' },
        { id: 'r-public', path: 'D:\\public\\docs\\readme.md', filename: 'readme.md' },
      ],
    }),
    verifiedMessage({
      id: 'm2',
      turnId: 't2',
      files: [{ id: 'r-extra', path: 'D:\\public\\docs\\notes.md', filename: 'notes.md' }],
    }),
  ]
  const byRoot = createTrustedSessionFileIndex({
    ...SCOPE_A,
    revision: 2,
    messages,
    revocations: { revokedRoots: ['D:\\vault'] },
  })
  assert.equal(byRoot.resolveReference('private/plan.md', SCOPE_A).reference, null)
  assert.equal(byRoot.resolveReference('docs/readme.md', SCOPE_A).reference?.url,
    '/api/local-files/verified/r-public?turnId=t1')

  const byReceipt = createTrustedSessionFileIndex({
    ...SCOPE_A,
    revision: 2,
    messages,
    revocations: { revokedReceiptIds: ['r-public'], revokedTurnIds: ['t2'] },
  })
  assert.equal(byReceipt.resolveReference('docs/readme.md', SCOPE_A).reference, null)
  assert.equal(byReceipt.resolveReference('docs/notes.md', SCOPE_A).reference, null)
  assert.equal(byReceipt.resolveReference('private/plan.md', SCOPE_A).reference?.url,
    '/api/local-files/verified/r-secret?turnId=t1')
})

test('ambiguous bare filenames fail closed while disambiguated relative paths resolve cleanly', () => {
  const messages = [
    verifiedMessage({
      id: 'm1',
      turnId: 't1',
      files: [{ id: 'r-a', path: 'D:\\work\\docs\\guide.html', filename: 'guide.html' }],
    }),
    verifiedMessage({
      id: 'm2',
      turnId: 't2',
      files: [{ id: 'r-b', path: 'D:\\work\\archive\\guide.html', filename: 'guide.html' }],
    }),
    { id: 'm3', role: 'assistant', content: 'Compare guide.html versions.', meta: { serverTurnId: 't3' } },
  ]
  const index = createTrustedSessionFileIndex({ ...SCOPE_A, revision: 3, messages })
  const bare = index.resolveReference('guide.html', { ...SCOPE_A, atIndex: 2 })
  assert.equal(bare.reference, null)
  assert.equal(bare.reason, 'ambiguous')
  assert.equal(bare.candidates.length, 2)

  assert.equal(index.resolveReference('docs/guide.html', { ...SCOPE_A, atIndex: 2 }).reference?.url,
    '/api/local-files/verified/r-a?turnId=t1')
  assert.equal(index.resolveReference('archive/guide.html', { ...SCOPE_A, atIndex: 2 }).reference?.url,
    '/api/local-files/verified/r-b?turnId=t2')
})

test('cross-owner, cross-backend, cross-session, poisoned messages, and stale revisions are rejected', () => {
  const store = createScopedSessionFileIndexStore()
  const v2 = store.commit({
    ...SCOPE_A,
    revision: 2,
    messages: [
      verifiedMessage({
        id: 'm-ok',
        turnId: 't1',
        files: [{ id: 'r-ok', path: 'D:\\work\\docs\\guide.html', filename: 'guide.html' }],
      }),
      verifiedMessage({
        id: 'm-poison-session',
        turnId: 't-foreign-session',
        files: [{ id: 'r-foreign-s', path: 'D:\\work\\docs\\foreign-s.html', filename: 'foreign-s.html' }],
        extraMeta: { sessionId: 'session-2' },
      }),
      verifiedMessage({
        id: 'm-poison-owner',
        turnId: 't-foreign-owner',
        files: [{ id: 'r-foreign-o', path: 'D:\\work\\docs\\foreign-o.html', filename: 'foreign-o.html' }],
        extraMeta: { ownerScope: '["backend-1","owner-bob"]' },
      }),
    ],
  })
  assert.equal(v2.applied, true)

  // Stale response with older revision must NOT overwrite revision 2.
  const staleCommit = store.commit({
    ...SCOPE_A,
    revision: 1,
    messages: [],
  })
  assert.equal(staleCommit.applied, false)
  assert.equal(staleCommit.stale, true)
  assert.equal(staleCommit.index.revision, 2)

  const live = store.read(SCOPE_A)
  assert.equal(live.resolveReference('docs/guide.html', SCOPE_A).reference?.url,
    '/api/local-files/verified/r-ok?turnId=t1')
  assert.equal(live.resolveReference('docs/foreign-s.html', SCOPE_A).reference, null)
  assert.equal(live.resolveReference('docs/foreign-o.html', SCOPE_A).reference, null)

  // Negative cross-session, cross-owner, cross-backend, and stale-revision reads.
  for (const wrongScope of [SCOPE_B_SESSION, SCOPE_B_OWNER, SCOPE_B_BACKEND]) {
    assert.equal(live.snapshotForScope(wrongScope), EMPTY_TRUSTED_SESSION_REFERENCES)
    assert.equal(live.resolveReference('docs/guide.html', wrongScope).reason, 'scope_mismatch')
    assert.equal(store.read(wrongScope).validScope, false)
  }
  assert.equal(live.resolveReference('docs/guide.html', { ...SCOPE_A, minRevision: 3 }).reason, 'stale_revision')
  assert.equal(store.read({ ...SCOPE_A, minRevision: 3 }).validScope, false)

  // Scoped revocation affects only SCOPE_A.
  store.commit({
    ...SCOPE_B_OWNER,
    revision: 1,
    messages: [
      verifiedMessage({
        id: 'bob-m1',
        turnId: 'bob-t1',
        files: [{ id: 'r-bob', path: 'D:\\work\\docs\\guide.html', filename: 'guide.html' }],
      }),
    ],
  })
  const rev = store.revoke({ ...SCOPE_A, revocations: { revokedReceiptIds: ['r-ok'] } })
  assert.equal(rev.applied, true)
  assert.equal(store.read(SCOPE_A).resolveReference('docs/guide.html', SCOPE_A).reference, null)
  assert.equal(store.read(SCOPE_B_OWNER).resolveReference('docs/guide.html', SCOPE_B_OWNER).reference?.url,
    '/api/local-files/verified/r-bob?turnId=bob-t1')

  assert.equal(store.clearOwner({ ownerScope: SCOPE_A.ownerScope }), 1)
  assert.equal(store.size(), 1)
})
