import { DEFAULT_MESSAGE_WINDOW_SIZE } from '../messageWindow.js'
import {
  DEFAULT_SNAPSHOT_PAGE_SIZE,
  DEFAULT_SNAPSHOT_REVISION_ATTEMPTS,
  headers,
  parseResponse,
} from './turnTransport.js'

function snapshotSyncError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

// The wire cursor counts durable rows, including tools, but excludes virtual evidence.
export async function fetchSnapshotWindow({
  sessionId, signal, fetchImpl = fetch, pageSize = DEFAULT_MESSAGE_WINDOW_SIZE, before,
}, normalizeSnapshot) {
  const size = Math.min(2000, Math.max(1, Math.floor(Number(pageSize) || DEFAULT_MESSAGE_WINDOW_SIZE)))
  const limit = before ? Math.min(size, before.offset) : size
  const query = new URLSearchParams({ limit: String(limit) })
  if (before) query.set('offset', String(before.offset - limit))
  else query.set('tail', '1')
  const response = await fetchImpl(
    `/api/sessions/${encodeURIComponent(sessionId)}/snapshot?${query}`,
    { headers: headers(), signal },
  )
  const page = (await parseResponse(response)).snapshot
  const total = page?.durableTotalMessages ?? page?.totalMessages
  const count = page?.durableMessageCount ?? page?.messages?.length
  if (!Array.isArray(page?.messages) || !Number.isInteger(page.revision)
    || (page.session?.id && page.session.id !== sessionId)
    || !Number.isSafeInteger(page.totalMessages) || total > page.totalMessages
    || !Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(count)
    || count < 0 || count > page.messages.length || page.messages.length - count > page.totalMessages - total) {
    throw snapshotSyncError('INVALID_SESSION_SNAPSHOT', 'Invalid snapshot window')
  }
  if (before && (before.revision !== page.revision || before.turnEventRevision !== page.turnEventRevision
    || before.total !== total || before.totalMessages !== page.totalMessages)) {
    throw snapshotSyncError('SESSION_SNAPSHOT_CHANGED', 'Session changed while loading history')
  }
  const offset = (before?.offset ?? total) - count
  if (count !== Math.min(limit, total) || offset < 0
    || (before ? page.nextOffset !== before.offset || page.complete !== false : page.complete !== true)
    || (!before && !offset && page.messages.length !== page.totalMessages)) {
    throw snapshotSyncError('INCOMPLETE_SESSION_SNAPSHOT', 'Snapshot window does not cover requested rows')
  }
  // A legacy tool result can be the first row of the newer page. Carry only
  // leading results until their assistant is available for normalization.
  const messages = before?.leadingTools ? [...page.messages, ...before.leadingTools] : page.messages
  const firstBody = messages.findIndex(row => row.role !== 'tool')
  const cursor = offset ? {
    ...(firstBody === 0 ? {} : { leadingTools: messages.slice(0, firstBody < 0 ? messages.length : firstBody) }),
    offset, total, totalMessages: page.totalMessages, revision: page.revision, turnEventRevision: page.turnEventRevision,
  } : null
  return normalizeSnapshot({ ...page, messages, offset, historyCursor: cursor, complete: !before && !offset }, {
    window: true, earlier: Boolean(before),
  })
}

export async function fetchServerSessionSnapshotPages({
  sessionId,
  signal,
  fetchImpl = fetch,
  pageSize = DEFAULT_SNAPSHOT_PAGE_SIZE,
  revisionAttempts = DEFAULT_SNAPSHOT_REVISION_ATTEMPTS,
  isCurrent,
}, normalizeSnapshot) {
  const safePageSize = Math.max(1, Math.min(2000, Number(pageSize) || DEFAULT_SNAPSHOT_PAGE_SIZE))
  const safeAttempts = Math.max(1, Number(revisionAttempts) || DEFAULT_SNAPSHOT_REVISION_ATTEMPTS)

  for (let attempt = 0; attempt < safeAttempts; attempt += 1) {
    let offset = 0
    let revision = null
    let turnEventRevision = null
    let totalMessages = null
    let firstPage = null
    const messages = []

    while (true) {
      const query = new URLSearchParams({ limit: String(safePageSize), offset: String(offset) })
      const response = await fetchImpl(
        `/api/sessions/${encodeURIComponent(sessionId)}/snapshot?${query}`,
        { headers: headers(), signal },
      )
      // An explicit full search may span thousands of pages. Drop a stale
      // response before parsing or retaining it after a switch or deletion.
      if (isCurrent && !isCurrent()) {
        await response.body?.cancel()
        throw new DOMException('Session history request superseded', 'AbortError')
      }
      const page = (await parseResponse(response)).snapshot
      if (isCurrent && !isCurrent()) throw new DOMException('Session history request superseded', 'AbortError')
      if (!page || !Array.isArray(page.messages) || !Number.isInteger(page.revision)) {
        throw snapshotSyncError('INVALID_SESSION_SNAPSHOT', 'Server returned an invalid session snapshot page')
      }

      if (revision === null) {
        revision = page.revision
        turnEventRevision = Number.isInteger(page.turnEventRevision)
          ? page.turnEventRevision
          : null
        totalMessages = Number.isInteger(page.totalMessages) ? page.totalMessages : null
        firstPage = page
      } else if (page.revision !== revision
        || (turnEventRevision !== null && page.turnEventRevision !== turnEventRevision)
        || (Number.isInteger(page.totalMessages) && totalMessages !== page.totalMessages)) {
        break
      }

      messages.push(...page.messages)
      if (page.complete === true) {
        if (totalMessages !== null && messages.length !== totalMessages) {
          throw snapshotSyncError(
            'INCOMPLETE_SESSION_SNAPSHOT',
            `Server completed a session snapshot with ${messages.length} of ${totalMessages} messages`,
          )
        }
        return normalizeSnapshot({
          ...firstPage,
          ...page,
          session: firstPage.session || page.session,
          messages,
          revision,
          ...(turnEventRevision !== null ? { turnEventRevision } : {}),
          totalMessages: totalMessages ?? messages.length,
          ...(Number.isInteger(page.durableTotalMessages)
            ? { durableMessageCount: page.durableTotalMessages }
            : {}),
          offset: 0,
          nextOffset: null,
          complete: true,
        })
      }

      const nextOffset = Number(page.nextOffset)
      if (!Number.isInteger(nextOffset) || nextOffset <= offset) {
        throw snapshotSyncError('INVALID_SESSION_SNAPSHOT_PAGE', 'Session snapshot pagination did not advance')
      }
      offset = nextOffset
    }
  }

  throw snapshotSyncError(
    'SESSION_SNAPSHOT_CHANGED',
    'Session changed while its snapshot was being downloaded',
  )
}
