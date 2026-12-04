import { performance } from 'node:perf_hooks'
import {
  buildLocalSnippet,
  extractMessageText,
  searchLocalSessionsAsync,
  searchLocalSessionsWithStats,
} from '../src/lib/localSessionSearchIndex.js'

const SESSION_COUNT = 500
const MESSAGES_PER_SESSION = 200
const ROUNDS = 15

function linearBaselineSearch(sessions, query) {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return { results: [], messagesScanned: 0 }
  const results = []
  let messagesScanned = 0
  for (const session of sessions) {
    const titleLower = String(session.title || '').toLowerCase()
    for (const message of session.messages) {
      messagesScanned += 1
      const text = extractMessageText(message.content)
      if (!text.toLowerCase().includes(trimmed) && !titleLower.includes(trimmed)) continue
      results.push({
        messageId: message.id,
        sessionId: session.id,
        sessionTitle: session.title || 'Untitled',
        role: message.role || 'assistant',
        snippet: buildLocalSnippet(text || session.title, query),
        createdAt: message.timestamp || session.updatedAt || session.createdAt,
        rank: results.length,
      })
      break
    }
    if (results.length >= 50) break
  }
  return { results, messagesScanned }
}

function buildSyntheticSessions() {
  const sessions = []
  const now = 1_796_000_000_000
  for (let s = 0; s < SESSION_COUNT; s += 1) {
    const messages = []
    for (let m = 0; m < MESSAGES_PER_SESSION; m += 1) {
      const isTailHit = s === SESSION_COUNT - 1 && m === MESSAGES_PER_SESSION - 1
      const isEarlyHit = s % 100 === 0 && m === 150
      const text = isTailHit
        ? 'Ancient archive entry containing 稀缺历史关键词 and needle-tail-999 for recall check.'
        : isEarlyHit
          ? `Session ${s} milestone checkpoint note with deployment-token-alpha verification.`
          : `Routine log ${s}-${m}: verified request pipeline latency and cache prefix stability without anomalies.`
      messages.push({
        id: `m-${s}-${m}`,
        role: m % 2 === 0 ? 'user' : 'assistant',
        content: text,
        timestamp: now - (SESSION_COUNT - s) * 1000 - (MESSAGES_PER_SESSION - m),
      })
    }
    sessions.push({
      id: `s-${s}`,
      title: `Conversation ${s}`,
      createdAt: now - (SESSION_COUNT - s) * 1000,
      updatedAt: now - (SESSION_COUNT - s) * 1000,
      messages,
    })
  }
  return sessions
}

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]
}

const sessions = buildSyntheticSessions()
const queries = [
  { label: 'worstCaseNoMatch', query: 'zxqv-nonexistent-query-404' },
  { label: 'rareTailOlderResult', query: '稀缺历史关键词' },
  { label: 'sparseMatches', query: 'deployment-token-alpha' },
]

// Warm the WeakMap session/message index once, as happens on first search open.
searchLocalSessionsWithStats(sessions, 'warmup-index')

const report = {
  version: 1,
  fixture: {
    sessions: SESSION_COUNT,
    messagesPerSession: MESSAGES_PER_SESSION,
    totalMessages: SESSION_COUNT * MESSAGES_PER_SESSION,
    rounds: ROUNDS,
  },
  scenarios: {},
  scope: 'Node-side synthetic local history search benchmark measuring latency and work counts, not browser FPS',
}

for (const { label, query } of queries) {
  const baseTimes = []
  const indexedTimes = []
  const asyncTimes = []
  let baseOut
  let indexedOut
  let asyncOut

  for (let r = 0; r < ROUNDS; r += 1) {
    const t0 = performance.now()
    baseOut = linearBaselineSearch(sessions, query)
    baseTimes.push(performance.now() - t0)

    const t1 = performance.now()
    indexedOut = searchLocalSessionsWithStats(sessions, query)
    indexedTimes.push(performance.now() - t1)

    const t2 = performance.now()
    asyncOut = await searchLocalSessionsAsync(sessions, query, { yieldChunk: () => Promise.resolve() })
    asyncTimes.push(performance.now() - t2)
  }

  const identical = JSON.stringify(baseOut.results) === JSON.stringify(indexedOut.results)
    && JSON.stringify(baseOut.results) === JSON.stringify(asyncOut.results)
  if (!identical) {
    console.error(`Result mismatch on scenario ${label}`)
    process.exit(1)
  }

  report.scenarios[label] = {
    query,
    matchCount: baseOut.results.length,
    correctness: 'identical results',
    baseline: {
      medianMs: Number(percentile(baseTimes, 0.5).toFixed(3)),
      p95Ms: Number(percentile(baseTimes, 0.95).toFixed(3)),
      messagesScanned: baseOut.messagesScanned,
    },
    indexedSync: {
      medianMs: Number(percentile(indexedTimes, 0.5).toFixed(3)),
      p95Ms: Number(percentile(indexedTimes, 0.95).toFixed(3)),
      messagesScanned: indexedOut.stats.messagesScanned,
      sessionsFilteredByIndex: indexedOut.stats.sessionsFilteredByIndex,
    },
    indexedChunkedAsync: {
      medianMs: Number(percentile(asyncTimes, 0.5).toFixed(3)),
      p95Ms: Number(percentile(asyncTimes, 0.95).toFixed(3)),
      messagesScanned: asyncOut.stats.messagesScanned,
      chunks: asyncOut.stats.chunks,
    },
  }
}

console.log(JSON.stringify(report, null, 2))
