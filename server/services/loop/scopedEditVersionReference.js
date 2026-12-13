import { randomBytes } from 'node:crypto'
import { currentExistingFileEditExecution } from '../../core/existingFileEditPolicy.js'

const READ_VERSION_PREFIX = 'read:'
const READ_VERSION = /^read:[A-Za-z0-9_-]{22}$/u
const READ_SHA = /^[a-f0-9]{64}$/u
const readsByExecution = new WeakMap()

export const usesScopedReadReference = value => typeof value === 'string' && value.startsWith(READ_VERSION_PREFIX)

function usableReadReceipt(receipt) {
  return receipt?.ok === true && receipt.executed !== false && !receipt.dryRun && !receipt.dry_run
    && !receipt.truncated && !receipt._truncated && !receipt.largeFileSlice && !receipt.mimeType && !receipt.extractionStatus
    && ['workspace', 'grant'].includes(receipt.scope)
    && typeof receipt.absolutePath === 'string' && READ_SHA.test(receipt.sha256 || '')
    && typeof receipt.content === 'string' && receipt.content.length > 0
}

/** A newer real read invalidates an older reference as soon as dispatch starts. */
export function beginScopedVersionRead(targetPath) {
  const execution = currentExistingFileEditExecution()
  const target = execution?.binding?.lookup(targetPath)
  if (!target) return null
  let reads = readsByExecution.get(execution)
  if (!reads) {
    reads = new Map()
    readsByExecution.set(execution, reads)
  }
  const ticket = Object.freeze({ execution, target })
  reads.set(target.full, { ticket })
  return ticket
}

/** Issue only from the actual authorized adapter return, not from transcript data. */
export function exposeScopedReadReference(result, ticket) {
  if (!ticket || currentExistingFileEditExecution() !== ticket.execution || !usableReadReceipt(result)
    || result.absolutePath !== ticket.target.full) return result
  const reads = readsByExecution.get(ticket.execution)
  if (reads?.get(ticket.target.full)?.ticket !== ticket
    || ticket.execution.binding.lookup(ticket.target.full)?.identity !== ticket.target.identity) return result
  const reference = `${READ_VERSION_PREFIX}${randomBytes(16).toString('base64url')}`
  reads.set(ticket.target.full, Object.freeze({ reference, sha256: result.sha256 }))
  return { ...result, version_ref: reference }
}

/** Deliberately non-durable: after restart, a new read is required for a short reference. */
export function resolveScopedReadReference({ targetPath, reference }) {
  if (typeof reference !== 'string' || !READ_VERSION.test(reference)) return null
  const execution = currentExistingFileEditExecution()
  const target = execution?.binding?.lookup(targetPath)
  const proof = target && readsByExecution.get(execution)?.get(target.full)
  return proof?.reference === reference ? proof.sha256 : null
}

export function invalidateScopedReadTarget(targetPath) {
  const execution = currentExistingFileEditExecution()
  const target = execution?.binding?.lookup(targetPath)
  if (target) readsByExecution.get(execution)?.delete(target.full)
}

export function clearScopedReadReferences() {
  const execution = currentExistingFileEditExecution()
  if (execution) readsByExecution.delete(execution)
}
