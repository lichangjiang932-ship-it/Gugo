import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildLocalSessionSearchResults,
  searchLocalSessionsAsync,
  searchLocalSessionsWithStats,
} from '../src/lib/localSessionSearchIndex.js'

function makeSession(id, title, messages) {
  return {
    id,
    title,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    messages: messages.map((content, index) => ({
      id: `${id}-m${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content,
      timestamp: 1_700_000_000_000 + index,
    })),
  }
}

test('indexed local search matches English, CJK, 1-char, titles, multi-part arrays, and older tail messages identically', () => {
  const sessions = [
    makeSession('s1', 'Release Checklist', ['Prepare changelog', [{ type: 'text', text: 'Verify SHA-256 digest' }]]),
    makeSession('s2', '中文设计评审', ['讨论缓存命中率与工具校验', '最终归档路径 docs/summary.md']),
    makeSession('s3', 'Older Archive', Array.from({ length: 120 }, (_, i) => (
      i === 119 ? 'Legacy record needle-in-oldest-slot' : `Filler message #${i}`
    ))),
  ]

  // Multi-part content match
  const shaHits = buildLocalSessionSearchResults(sessions, 'sha-256')
  assert.equal(shaHits.length, 1)
  assert.equal(shaHits[0].sessionId, 's1')
  assert.equal(shaHits[0].messageId, 's1-m1')
  assert.match(shaHits[0].snippet, /<mark>SHA-256<\/mark>/)

  // CJK substring match
  const cjkHits = buildLocalSessionSearchResults(sessions, '缓存命中')
  assert.equal(cjkHits.length, 1)
  assert.equal(cjkHits[0].sessionId, 's2')
  assert.match(cjkHits[0].snippet, /<mark>缓存命中<\/mark>/)

  // 1-char query falls back cleanly without bigram false negatives
  const singleChar = buildLocalSessionSearchResults(sessions, '归')
  assert.equal(singleChar.length, 1)
  assert.equal(singleChar[0].sessionId, 's2')

  // Title-only match still surfaces the session's first message
  const titleHits = buildLocalSessionSearchResults(sessions, 'Checklist')
  assert.equal(titleHits.length, 1)
  assert.equal(titleHits[0].sessionId, 's1')

  // Older tail message is never hidden, and non-matching sessions are skipped by index
  const { results: tailHits, stats } = searchLocalSessionsWithStats(sessions, 'needle-in-oldest-slot')
  assert.equal(tailHits.length, 1)
  assert.equal(tailHits[0].sessionId, 's3')
  assert.equal(tailHits[0].messageId, 's3-m119')
  assert.equal(stats.sessionsFilteredByIndex, 2)

  // No-match skips every session without scanning individual messages
  const noMatch = searchLocalSessionsWithStats(sessions, 'completely-absent-xyz987')
  assert.deepEqual(noMatch.results, [])
  assert.equal(noMatch.stats.sessionsFilteredByIndex, 3)
  assert.equal(noMatch.stats.messagesScanned, 0)
})

test('indexed local search refreshes automatically when a session mutates or receives streamed messages', () => {
  const session = makeSession('stream-1', 'Live Stream', ['Initial prompt'])
  const sessions = [session]

  assert.equal(buildLocalSessionSearchResults(sessions, 'fresh-streamed-token').length, 0)

  // Mutate last message content (simulating streamed delta)
  session.messages[0].content = 'Initial prompt with fresh-streamed-token'
  const afterDelta = buildLocalSessionSearchResults(sessions, 'fresh-streamed-token')
  assert.equal(afterDelta.length, 1)
  assert.equal(afterDelta[0].sessionId, 'stream-1')

  // Append a new message to the same messages array
  session.messages.push({ id: 'stream-1-m1', role: 'assistant', content: 'Appended followup phrase', timestamp: 1_700_000_000_999 })
  const afterAppend = buildLocalSessionSearchResults(sessions, 'followup phrase')
  assert.equal(afterAppend.length, 1)
  assert.equal(afterAppend[0].messageId, 'stream-1-m1')
})

test('chunked async search stops promptly on cancellation and isolates caller-owned session lists', async () => {
  const ownerASessions = Array.from({ length: 120 }, (_, i) => makeSession(`a-${i}`, `Owner A ${i}`, [`alpha secret ${i}`]))
  const ownerBSessions = [makeSession('b-0', 'Owner B', ['beta public note'])]

  // Caller B never sees Owner A sessions because index entries never form a global cross-owner list
  const ownerBRes = await searchLocalSessionsAsync(ownerBSessions, 'alpha secret')
  assert.deepEqual(ownerBRes.results, [])

  // Cancellation aborts after first chunk without visiting remaining sessions
  let cancelled = false
  let yields = 0
  const aborted = await searchLocalSessionsAsync(ownerASessions, 'nonexistent-query-token', {
    chunkSize: 10,
    isCancelled: () => cancelled,
    yieldChunk: async () => {
      yields += 1
      cancelled = true
    },
  })
  assert.equal(aborted.stats.cancelled, true)
  assert.deepEqual(aborted.results, [])
  assert.equal(yields, 1)
  assert.equal(aborted.stats.sessionsVisited, 10)
})
