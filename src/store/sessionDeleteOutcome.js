import { isSessionDeleteReceipt, sessionDeleteError } from '../lib/sessionDeleteProtocol.js'
import { normalizeSessionMutationFailure } from '../lib/sessionMutationFailure.js'

function needsReconciliation(error) {
  const { code, outcome } = normalizeSessionMutationFailure(error)
  return outcome === 'unknown' || code === 'SESSION_NOT_FOUND' || code === 'SESSION_REVISION_CONFLICT'
}

/** The only follow-up to an ambiguous DELETE is an owner-scoped, no-cache read. */
export async function runSessionDelete({ plan, verifyOnly, deleteSession, readMetadata, applyServerAction,
  currentRevision, assertSameScope }) {
  const { sessionId, expectedRevision } = plan
  const acceptRemoval = (kind) => {
    assertSameScope()
    applyServerAction({ type: 'APPLY_SERVER_SESSION_DELETE', payload: { sessionId } })
    return kind
  }

  if (!verifyOnly) {
    try {
      const receipt = await deleteSession({ sessionId, expectedRevision })
      if (!isSessionDeleteReceipt(receipt, expectedRevision)) throw sessionDeleteError('INVALID_SESSION_DELETE_RECEIPT')
      if (currentRevision() <= expectedRevision) return acceptRemoval('acknowledged')
      // A newer record appeared before our ACK. Read it back before clearing it.
    } catch (error) {
      assertSameScope()
      if (!needsReconciliation(error)) throw error
    }
  }

  assertSameScope()
  if (typeof readMetadata !== 'function') throw sessionDeleteError('SESSION_DELETE_CHECK_REQUIRED')
  const revisionBeforeRead = currentRevision()
  let metadata
  try { metadata = await readMetadata({ sessionId, confirmDeletion: true }) } catch {
    throw sessionDeleteError('SESSION_DELETE_CHECK_REQUIRED')
  }
  assertSameScope()
  if (metadata === null && currentRevision() <= revisionBeforeRead) return acceptRemoval('absent')
  if (metadata?.id !== sessionId || !Number.isSafeInteger(metadata.revision)
      || metadata.revision < Math.max(expectedRevision, currentRevision())) {
    throw sessionDeleteError('SESSION_DELETE_CHECK_REQUIRED')
  }
  applyServerAction({ type: 'APPLY_SERVER_SESSION_METADATA', payload: { sessionId, session: metadata } })
  throw sessionDeleteError('SESSION_DELETE_PRESENT')
}
