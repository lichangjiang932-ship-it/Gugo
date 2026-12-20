export function hasHistory(snapshot) {
  const cursor = snapshot?.historyCursor
  return snapshot?.complete === false && Number.isSafeInteger(cursor?.offset)
    && cursor.offset > 0 && cursor.offset < cursor.total && cursor.revision === snapshot.revision
    && cursor.turnEventRevision === snapshot.turnEventRevision
}

function sameRevision(session, snapshot) {
  return session.serverRevision === snapshot.revision
    && (snapshot.turnEventRevision == null || session.serverTurnEventRevision === snapshot.turnEventRevision)
}

export function createHistoryLoader({
  getState, getSessionCredential, fetchSessionSnapshot, fetchSessionWindow, applyServerAction, reportFailure,
}) {
  const requests = new Map()
  return function loadHistory(action, options) {
    const { sessionId, full } = action.payload
    const current = () => getState().sessions.find(session => session.id === sessionId)
    const before = current()?.historyCursor
    if (!before || getState().activeSessionId !== sessionId) return false
    const credential = getSessionCredential()
    const pending = requests.get(before)
    if (pending && (pending.full || !full)) return pending.promise
    const request = { full }
    const valid = () => requests.get(before) === request && current()?.historyCursor === before
      && getState().activeSessionId === sessionId && getSessionCredential() === credential
    const load = async () => {
      let snapshot
      try {
        snapshot = full
          ? await fetchSessionSnapshot({ sessionId, isCurrent: valid })
          : await fetchSessionWindow({ sessionId, before })
      } catch (error) {
        if (full || error.code !== 'SESSION_SNAPSHOT_CHANGED' || !valid()) throw error
        snapshot = await fetchSessionWindow({ sessionId })
      }
      if (!valid()) return false
      const earlier = !full && snapshot.complete === false && snapshot.nextOffset === before.offset
      if (earlier && !sameRevision(current(), snapshot)) return false
      applyServerAction({
        type: 'APPLY_SERVER_SESSION_SNAPSHOT',
        payload: { sessionId, snapshot, ...(earlier ? { before } : {}) },
      })
      return true
    }
    requests.set(before, request)
    request.promise = load().catch(error => {
      if (valid()) reportFailure(error, { action, sessionId }, options)
      return false
    }).finally(() => {
      if (requests.get(before) === request) requests.delete(before)
    })
    return request.promise
  }
}

// A replacement writes the entire transcript. Project the UI action against
// its visible indices, then retain the unseen prefix from this exact revision.
export async function preserveHistory(plan, session, fetchSessionSnapshot) {
  const snapshot = await fetchSessionSnapshot({ sessionId: session.id })
  const first = session.messages[0]?.id
  const start = snapshot?.messages?.findIndex(message => message.id === first)
  if (!snapshot?.complete || !sameRevision(session, snapshot) || !first || !(start >= 0)
    || !session.messages.every((message, index) => snapshot.messages[start + index]?.id === message.id)
    || start + session.messages.length !== snapshot.messages.length) {
    throw Object.assign(new Error('Session history changed'), { code: 'SESSION_SNAPSHOT_CHANGED' })
  }
  plan.sourceMessages = snapshot.messages
  plan.messages = [...snapshot.messages.slice(0, start), ...plan.messages]
}
