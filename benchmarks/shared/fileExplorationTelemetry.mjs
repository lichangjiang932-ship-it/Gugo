import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { observationSignature } from '../../server/utils/toolLoopGuard.js'

const RESULT_ARRAY = Object.freeze({ find_files: 'files', find_symbol: 'symbols', grep_code: 'matches', list_directory: 'entries' })
const FILE_OBSERVERS = new Set(['read_file', ...Object.keys(RESULT_ARRAY)])
const MAX_TRACKED_CALLS = 2048
const MAX_OBSERVATION_CHARS = 65_536

function readSignature(receipt) {
  const { absolutePath, sha256, offset, returnedLines } = receipt
  if (typeof absolutePath !== 'string' || !isAbsolute(absolutePath) || absolutePath.includes('\0')
    || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(sha256)
    || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(returnedLines) || returnedLines <= 0
    || receipt.mimeType || typeof receipt.content !== 'string') return null
  const target = process.platform === 'win32' ? absolutePath.replace(/\\/g, '/').toLowerCase() : absolutePath
  // A requested line window is an observation in its own right, even when the file has more lines.
  return createHash('sha256').update(JSON.stringify(['read_file', target, sha256.toLowerCase(), offset, returnedLines])).digest('hex')
}

function evidenceSignature(call, completion) {
  const receipt = completion.result
  if (receipt?.ok !== true || receipt.executed === false || receipt._truncated || receipt.truncated
    || receipt.dryRun || receipt.dry_run) return null
  if (call.name === 'read_file') return readSignature(receipt)
  if (receipt.truncated !== false || !Array.isArray(receipt[RESULT_ARRAY[call.name]])
    || JSON.stringify(receipt).length > MAX_OBSERVATION_CHARS) return null
  const args = completion.args ?? call.args
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  if (call.name === 'grep_code' && (typeof args.pattern !== 'string' || !args.pattern.length)) return null
  if (call.name === 'find_symbol' && (typeof args.name !== 'string' || !args.name.length)) return null
  return observationSignature({ name: call.name, args }, receipt)
}

function tallyExploration(calls, unmatchedCalls, boundary) {
  const observations = new Set()
  const counts = { boundary, observedCalls: calls.size + unmatchedCalls, distinctObservations: 0,
    repeatedObservations: 0, failedCalls: 0, inconclusiveCalls: 0, unresolvedCalls: unmatchedCalls }
  for (const { call, completion, ambiguous } of calls.values()) {
    if (ambiguous) counts.inconclusiveCalls += 1
    else if (!completion) counts.unresolvedCalls += 1
    else if (completion.error || completion.failure || completion.ok === false || completion.result?.ok === false) counts.failedCalls += 1
    else {
      const signature = evidenceSignature(call, completion)
      if (!signature) counts.inconclusiveCalls += 1
      else if (observations.has(signature)) counts.repeatedObservations += 1
      else {
        observations.add(signature)
        counts.distinctObservations += 1
      }
    }
  }
  return counts
}

/** Per-turn counts only. No raw fields or fingerprints leave this function. */
export function extractFileExplorationTelemetry(events, startEvent, { isFileMutationReceipt, isTerminalEvent, stdoutTruncated }) {
  const turnId = startEvent?.turnId
  if (stdoutTruncated || typeof turnId !== 'string' || !turnId) return null
  const calls = new Map()
  const seen = new Set()
  let opened = false, unmatchedCalls = 0
  let boundary = 'capture_end'
  for (const event of events) {
    if (event === startEvent) { opened = true; continue }
    if (!opened || event?.turnId !== turnId) continue
    if (isTerminalEvent(event)) { boundary = 'terminal_without_observed_write'; break }
    // Don't infer novelty across a resumed attempt with potentially replayed receipts.
    if (event.type === 'turn.attempt' || event.type === 'turn.started') return null
    const seq = event.sequence
    if (Number.isSafeInteger(seq) && seq >= 0) {
      if (seen.has(seq)) continue
      seen.add(seq)
    }
    if (isFileMutationReceipt(event)) { boundary = 'first_observed_file_write'; break }
    const payload = event.payload || {}
    const id = typeof payload.toolCallId === 'string' && payload.toolCallId ? payload.toolCallId : null
    const entry = calls.get(id)
    if (event.type === 'tool.call' && FILE_OBSERVERS.has(payload.name)) {
      if (entry) entry.ambiguous = true
      else if (id) calls.set(id, { call: payload })
      else unmatchedCalls += 1
      if (calls.size + unmatchedCalls > MAX_TRACKED_CALLS) return null
    } else if (event.type === 'tool.completed' && entry) {
      if (entry.completion || entry.call.name !== payload.name) entry.ambiguous = true
      else entry.completion = payload
    }
  }
  return tallyExploration(calls, unmatchedCalls, boundary)
}
