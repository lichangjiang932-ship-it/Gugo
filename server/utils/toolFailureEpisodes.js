// A bounded, persisted diagnostic ledger independent of the consecutive-call guard.
// Only exact successful executions resolve previously failed operations; unrelated
// success and cosmetic argument variation must not erase the same scoped failure.
import { createHash } from 'node:crypto'

const MAX_EPISODES = 64
const MAX_OPERATIONS = 24
const HASH = /^[a-f0-9]{64}$/u
const TOOL = /^[a-zA-Z0-9_.:-]{1,128}$/u
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const text = value => typeof value === 'string' ? value : ''
const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0

function failureScope(call, result) {
  const args = call.args || {}
  const target = [result.absolutePath, result.path, args.path, args.filePath, args.file_path,
    args.cwd, args.working_directory, args.url, args.target].find(value => typeof value === 'string' && value.trim())
  const normalized = text(target).trim().replace(/\\/gu, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function failureCause(call, result) {
  // Keep semantic details (e.g. the missing module's name). Remove only the
  // actual echoed command and volatile line/column positions. Store hashes,
  // never raw stderr, command text, credentials or filenames in checkpoints.
  const command = text(call.args?.command)
  const normalize = value => {
    let body = text(value).slice(0, 4096)
    if (command && command.length < 4096) body = body.replaceAll(command, '<command>')
    return body.replace(/:\d+:\d+(?=\s|[)\]]|$)/gu, ':<line>:<column>')
      .replace(/\bline\s+\d+(?:,\s*column\s+\d+)?\b/giu, 'line <location>')
      .replace(/\s+/gu, ' ').trim()
  }
  return [text(result.code), text(result.cause?.code), result.status || null,
    Number.isInteger(result.exitCode) ? result.exitCode : null,
    normalize(result.error), normalize(result.stderr)]
}

function observed(result) {
  return result && result.executed !== false && !result.dryRun && !result.dry_run
    && !result.denied && !result.cancelled && !result.canceled && !result.interrupted && !result.aborted
    && !result.skipped && !result.systemFailure && !result.indeterminate
    && !result.requiresUserVerification && !result.unsafeToReplay
    && result.verificationVerdict !== 'indeterminate'
    && !/outcome_unknown/iu.test(text(result.code))
    && !result.truncated && !result._truncated
}

function restore(entries, hardLimit) {
  const episodes = new Map()
  for (const entry of (Array.isArray(entries) ? entries.slice(0, MAX_EPISODES) : [])) {
    if (!HASH.test(entry?.key || '') || !TOOL.test(entry?.tool || '') || episodes.has(entry.key)) continue
    const operations = new Map()
    for (const operation of (Array.isArray(entry.operations) ? entry.operations.slice(0, MAX_OPERATIONS) : [])) {
      if (Array.isArray(operation) && HASH.test(operation[0] || '') && count(operation[1])) {
        operations.set(operation[0], Math.min(hardLimit, operation[1]))
      }
    }
    if (!operations.size) continue
    episodes.set(entry.key, { key: entry.key, tool: entry.tool, operations,
      emitted: Math.min(hardLimit, count(entry.emitted)) })
  }
  return episodes
}

function failureCount(episode) {
  return [...episode.operations.values()].reduce((sum, value) => sum + value, 0)
}

export function createScopedFailureLedger({ initial, hardLimit, thresholds }) {
  const episodes = restore(initial, hardLimit)
  const level = episode => thresholds.findLastIndex(threshold => failureCount(episode) >= threshold) + 1
  const pending = () => [...episodes.values()].flatMap(episode => {
    const next = level(episode)
    return next > episode.emitted ? [{ key: episode.key, tool: episode.tool, count: failureCount(episode), level: next }] : []
  })

  return {
    observe(call, result, operation) {
      const tool = text(call?.name)
      if (!TOOL.test(tool) || !HASH.test(operation) || !observed(result)) return null
      if (result.ok === true) {
        if (result.passed === false || result.verificationVerdict === 'failed' || result.error
          || (Number.isInteger(result.exitCode) && result.exitCode !== 0)) return null
        for (const [key, episode] of episodes) {
          if (episode.tool !== tool || !episode.operations.delete(operation)) continue
          if (!episode.operations.size) episodes.delete(key)
          else episode.emitted = Math.min(episode.emitted, level(episode))
        }
        return null
      }
      if (result.ok !== false) return null
      const cause = failureCause(call, result)
      // A generic execution failure is not evidence that different commands
      // share a root cause. Group only concrete diagnostics across operations.
      const generic = value => !value || /^(?:(?:tool |command |operation |execution )?(?:failed|failure|error|timed out|timeout)(?: with (?:exit )?code\s*\d+)?[.!]?|exit (?:code|status)\s*\d+|<command>)$/iu.test(value)
      const identifiable = !generic(cause[4]) || !generic(cause[5]) || Boolean(cause[1])
      const key = digest([tool, failureScope(call, result), cause, identifiable ? null : operation])
      let episode = episodes.get(key)
      if (!episode) {
        if (episodes.size >= MAX_EPISODES) episodes.delete(episodes.keys().next().value)
        episode = { key, tool, operations: new Map(), emitted: 0 }
      }
      // LRU eviction favors the actively recurring problems without retaining
      // every operation ever attempted in a long turn.
      episodes.delete(key)
      episodes.set(key, episode)
      if (!episode.operations.has(operation) && episode.operations.size >= MAX_OPERATIONS) {
        // Forget the oldest operation rather than retaining an unresolvable
        // overflow count that a later exact successful retry could not clear.
        episode.operations.delete(episode.operations.keys().next().value)
      }
      episode.operations.set(operation, Math.min(hardLimit, (episode.operations.get(operation) || 0) + 1))
      return { tool, count: failureCount(episode), level: level(episode), operationCount: episode.operations.get(operation),
        hard: episode.operations.get(operation) >= hardLimit }
    },
    pending,
    hasOperation(operation) {
      return [...episodes.values()].some(episode => episode.operations.has(operation))
    },
    commitPending() {
      for (const advisory of pending()) episodes.get(advisory.key).emitted = advisory.level
    },
    snapshot() {
      return [...episodes.values()].map(({ key, tool, operations, emitted }) =>
        ({ key, tool, operations: [...operations], emitted }))
    },
  }
}
