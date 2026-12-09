import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionMutationDispatcher } from '../src/store/sessionServerSync.js'

function setup({ write, read } = {}) {
  let state = { user: { id: 'owner-1' }, sessionCatalogSource: { backendInstanceId: 'server-1' },
    sessions: [{ id: 's', serverRevision: 3, messages: [] }] }
  const requests = [], feedback = [], actions = [], confirmed = []
  const dispatch = createSessionMutationDispatcher({
    getState: () => state, reduceState: input => input,
    dispatchImmediate: action => actions.push(action),
    applyServerAction(action) {
      actions.push(action)
      if (action.type === 'APPLY_SERVER_SESSION_DELETE') state = { ...state, sessions: [] }
      if (action.type === 'APPLY_SERVER_SESSION_METADATA') state.sessions[0].serverRevision = action.payload.session.revision
    },
    deleteSession: async args => { requests.push(['delete', args]); return write?.(args) },
    resolveSessionMetadata: async args => { requests.push(['read', args]); return read?.(args) },
  })
  return { actions, feedback, requests, confirmed, switchOwner: () => { state.user = { id: 'owner-2' } },
    changeRevision: revision => { state.sessions[0].serverRevision = revision },
    run: options => dispatch({ type: 'DELETE_SESSION', payload: 's' }, {
      onFailure: detail => feedback.push(detail), onDeleteConfirmed: detail => confirmed.push(detail), ...options,
    }),
  }
}

test('a lost response reconciles an authoritative absence without sending a second mutation', async () => {
  const fixture = setup({ write: () => { throw Error('connection reset') }, read: () => null })
  assert.equal(await fixture.run(), true)
  assert.deepEqual(fixture.requests.map(([kind]) => kind), ['delete', 'read'])
  assert.equal(fixture.requests[1][1].confirmDeletion, true)
  assert.deepEqual(fixture.confirmed, ['absent'])
  assert.deepEqual(fixture.actions.map(action => action.type), ['APPLY_SERVER_SESSION_DELETE'])
})

test('conflict plus current readback keeps the session and retry uses the current revision', async () => {
  const fixture = setup({
    write: ({ expectedRevision }) => {
      if (expectedRevision === 3) throw Object.assign(Error('changed'), { code: 'SESSION_REVISION_CONFLICT', status: 409 })
      return { ok: true, deleted: true, previousRevision: expectedRevision }
    },
    read: () => ({ id: 's', revision: 4 }),
  })
  assert.equal(await fixture.run(), false)
  assert.deepEqual(fixture.requests.map(([kind]) => kind), ['delete', 'read'])
  assert.deepEqual(fixture.actions.map(a => a.type), ['APPLY_SERVER_SESSION_METADATA'])
  assert.equal(fixture.feedback[0].outcome, 'present')
  assert.equal(await fixture.run(), true)
  assert.equal(fixture.requests[2][1].expectedRevision, 4)
})

test('a check-only operation cannot dispatch DELETE even if the session still exists', async () => {
  const fixture = setup({ read: () => ({ id: 's', revision: 3 }) })
  assert.equal(await fixture.run({ verifyDeleteOnly: true }), false)
  assert.deepEqual(fixture.requests.map(([kind]) => kind), ['read'])
  assert.equal(fixture.feedback[0].outcome, 'present')
})

test('a late ack or absent readback cannot mutate a changed owner scope', async () => {
  for (const phase of ['delete', 'read']) {
    let release, arrived
    const atBoundary = new Promise(resolve => { arrived = resolve })
    const pending = () => { arrived(); return new Promise(resolve => { release = resolve }) }
    const fixture = setup({
      write: phase === 'delete' ? pending : () => { throw Error('connection reset') },
      read: pending,
    })
    const operation = fixture.run()
    await atBoundary
    fixture.switchOwner()
    release(phase === 'delete' ? { ok: true, deleted: true, previousRevision: 3 } : null)
    assert.equal(await operation, false)
    assert.deepEqual(fixture.actions, [])
    assert.deepEqual(fixture.confirmed, [])
  }
})

test('a late acknowledgement does not remove a newer local revision of the same ID', async () => {
  let release, arrived
  const atBoundary = new Promise(resolve => { arrived = resolve })
  const fixture = setup({ write: () => { arrived(); return new Promise(resolve => { release = resolve }) },
    read: () => ({ id: 's', revision: 8 }) })
  const operation = fixture.run()
  await atBoundary
  fixture.changeRevision(8)
  release({ ok: true, deleted: true, previousRevision: 3 })
  assert.equal(await operation, false)
  assert.deepEqual(fixture.actions.map(a => a.type), ['APPLY_SERVER_SESSION_METADATA'])
  assert.deepEqual(fixture.confirmed, [])
})
