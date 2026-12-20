import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchServerSessionSnapshot, fetchServerSessionWindow } from '../src/lib/turnClient/sessionSnapshot.js'
import { DEFAULT_MESSAGE_WINDOW_SIZE } from '../src/lib/messageWindow.js'
import { createSessionMutationDispatcher } from '../src/store/sessionServerSync.js'
import { reduceServerSessionState } from '../src/store/reducers/serverSessionReducer.js'
import { reduceSessionLifecycleState } from '../src/store/reducers/sessionLifecycleReducer.js'
import { findConversationMessages } from '../src/pages/ChatSplit/chatMessages/findConversationMessages.js'
import { releaseLocalSessionSearchIndex, searchLocalSessionsAsync } from '../src/lib/localSessionSearchIndex.js'

function fixture(total) {
  const calls = []
  const writes = []
  const server = { revision: 3, turnEventRevision: 7 }
  const fetchImpl = async url => {
    const query = new URL(url, 'http://localhost').searchParams
    const limit = Number(query.get('limit'))
    const offset = query.has('tail') ? Math.max(0, total - limit) : Number(query.get('offset'))
    calls.push({ offset, limit })
    const count = Math.min(limit, total - offset)
    const messages = Array.from({ length: count }, (_, n) => ({
      role: 'user', id: 'm' + (offset + n), createdAt: offset + n, content: offset + n ? 'recent' : 'needle',
    }))
    const complete = offset + count === total
    return Response.json({ snapshot: {
      ...server, session: { id: 's' }, totalMessages: total, messages, complete,
      nextOffset: complete ? null : offset + count,
    } })
  }
  let state = { activeSessionId: 's', sessions: [{ id: 's', messages: [], serverRevision: 3 }] }
  const reduceState = (input, action) => reduceServerSessionState(input, action) || reduceSessionLifecycleState(input, action)
  const apply = action => { state = reduceState(state, action) }
  const dispatch = createSessionMutationDispatcher({
    getState: () => state, reduceState, applyServerAction: apply, dispatchImmediate: apply,
    fetchSessionWindow: options => fetchServerSessionWindow({ ...options, fetchImpl }),
    fetchSessionSnapshot: options => fetchServerSessionSnapshot({ ...options, fetchImpl }),
    replaceMessages: async plan => { writes.push(plan); return { revision: 4 } },
  })
  return {
    calls, writes, server, dispatch, session: () => state.sessions[0],
    open: () => dispatch({ type: 'HYDRATE_SERVER_SESSION', payload: { sessionId: 's' } }),
    older: (full = false) => dispatch({ type: 'LOAD_SESSION_HISTORY', payload: { sessionId: 's', full } }),
  }
}

const size = DEFAULT_MESSAGE_WINDOW_SIZE

test('opening one million rows requests only the tail and deduplicates concurrent earlier reads', async () => {
  const total = 1_000_000
  const f = fixture(total)
  assert.equal(await f.open(), true)
  assert.deepEqual(f.calls, [{ offset: total - size, limit: size }])
  assert.equal(f.session().messages.length, size)
  assert.deepEqual(await Promise.all([f.older(), f.older()]), [true, true])
  assert.equal(f.calls.length, 2)
  assert.equal(f.session().messages.length, size * 2)
  assert.equal(f.session().messages[0].id, 'm' + (total - 2 * size))
  assert.equal(f.session().messages.at(-1).id, 'm999999')
})

test('partial final page and explicit full search resolve the oldest message', async () => {
  for (const full of [false, true]) {
    const f = fixture(size + 3)
    await f.open()
    assert.equal(await f.older(full), true)
    assert.equal(f.session().messages.length, size + 3)
    assert.equal(findConversationMessages(f.session().messages, 'needle')[0].index, 0)
    assert.equal(f.older(), false)
  }
})

test('a split assistant and tool result recover together without a historical streaming stub', async () => {
  const rows = [
    { id: 't:user', role: 'user', content: 'question', modelContext: { turnId: 't' } },
    { id: 't:assistant', role: 'assistant', content: 'answer', modelContext: {
      turnId: 't', toolCalls: [{ id: 'call', function: { name: 'lookup', arguments: '{}' } }],
    } },
    { id: 'result', role: 'tool', tool_call_id: 'call', content: '{"ok":true}' },
  ]
  const request = {
    sessionId: 's', pageSize: 1,
    fetchImpl: async url => {
      const query = new URL(url, 'http://localhost').searchParams
      const index = query.has('tail') ? 2 : Number(query.get('offset'))
      return Response.json({ snapshot: {
        revision: 1, totalMessages: 3, messages: [rows[index]], complete: index === 2,
        nextOffset: index === 2 ? null : index + 1,
      } })
    },
  }
  const tail = await fetchServerSessionWindow(request)
  const assistant = await fetchServerSessionWindow({ ...request, before: tail.historyCursor })
  const user = await fetchServerSessionWindow({ ...request, before: assistant.historyCursor })
  const full = await fetchServerSessionSnapshot(request)
  assert.equal(user.messages.length, 1)
  assert.equal(assistant.messages[0].meta.toolTrace[1].content, rows[2].content)
  assert.deepEqual([...user.messages, ...assistant.messages], full.messages)
})

test('revision change refreshes the tail and deletion drops a pending page', async () => {
  const f = fixture(size + 5)
  await f.open()
  f.server.turnEventRevision++
  await f.older()
  assert.equal(f.session().serverTurnEventRevision, 8)
  assert.equal(f.session().messages.length, size)
  const pending = f.older()
  f.dispatch({ type: 'APPLY_SERVER_SESSION_DELETE', payload: { sessionId: 's' } })
  assert.equal(await pending, false)
  assert.equal(f.session(), undefined)
})

test('a discarded full-history search stops before fetching another page', async () => {
  const f = fixture(5000)
  await f.open()
  const loading = f.older(true)
  f.dispatch({ type: 'APPLY_SERVER_SESSION_DELETE', payload: { sessionId: 's' } })
  assert.equal(await loading, false)
  assert.equal(f.calls.length, 2, 'only the initial tail and the already issued request can run')
  assert.equal(f.session(), undefined)
})

test('window-relative truncation preserves the hidden prefix and rejects stale replacement', async () => {
  for (const stale of [false, true]) {
    const f = fixture(size + 3)
    await f.open()
    if (stale) f.server.revision++
    assert.equal(await f.dispatch({ type: 'TRUNCATE_MESSAGES', payload: 2 }), !stale)
    if (stale) assert.equal(f.writes.length, 0)
    else assert.deepEqual(f.writes[0].messages.map(row => row.id), ['m0', 'm1', 'm2', 'm3', 'm4'])
  }
})

test('index release cancels an in-flight scan before the next chunk can repopulate the cache', async () => {
  const sessions = [{ id: 's', messages: [{ id: 'a', content: 'old' }, { id: 'b', content: 'other' }] }, {}]
  const result = await searchLocalSessionsAsync(sessions, 'old', { chunkSize: 1, yieldChunk: releaseLocalSessionSearchIndex })
  assert.equal(result.stats.cancelled, true)
  sessions[0].messages[0].content = 'new'
  assert.equal((await searchLocalSessionsAsync(sessions, 'new')).results[0].messageId, 'a')
})
