import { useCallback, useEffect, useRef } from 'react'
import { getAuthToken } from '../lib/accountClient.js'
import { normalizeSessionMutationFailure } from '../lib/sessionMutationFailure.js'
import { deleteSessionRemote, getSessionMetadataRemote, replaceSessionMessagesRemote } from '../lib/sessionClient.js'
import { fetchServerSessionSnapshot, fetchServerSessionWindow } from '../lib/turnClient/sessionSnapshot.js'
import { releaseLocalSessionSearchIndex } from '../lib/localSessionSearchIndex.js'
import { createSessionMutationDispatcher, needsServerTranscriptHydration } from './sessionServerSync.js'

export default function useSessionMutationDispatch({ dispatch, reducer, state, stateRef }) {
  // The catalog retains inactive sessions, so weak keys alone can outlive navigation.
  useEffect(() => releaseLocalSessionSearchIndex, [state.activeSessionId, state.sessions.length])
  const dispatcherRef = useRef(null)
  const getDispatcher = useCallback(() => {
    if (dispatcherRef.current != null) return dispatcherRef.current
    const dispatcher = createSessionMutationDispatcher({
      getState: () => stateRef.current,
      reduceState: reducer,
      dispatchImmediate: dispatch,
      applyServerAction: (action) => { stateRef.current = reducer(stateRef.current, action); dispatch(action) },
      replaceMessages: ({ sessionId, expectedRevision, messages }) => replaceSessionMessagesRemote(sessionId, { expectedRevision, messages }),
      deleteSession: ({ sessionId, expectedRevision }) => deleteSessionRemote(sessionId, { expectedRevision }),
      canFetchSessionSnapshot: () => !!getAuthToken(),
      fetchSessionSnapshot: fetchServerSessionSnapshot,
      fetchSessionWindow: fetchServerSessionWindow,
      resolveSessionMetadata: ({ sessionId, confirmDeletion }) => getSessionMetadataRemote(sessionId, { confirmDeletion }),
      getSessionCredential: getAuthToken,
      onError: (error, { action, sessionId }) => console.warn(`[AppContext] ${action.type} server session sync failed for ${sessionId}:`, normalizeSessionMutationFailure(error).code),
    })
    dispatcherRef.current = dispatcher
    return dispatcher
  }, [dispatch, reducer, stateRef])
  const dispatchWithSessionSync = useCallback((action, options) => getDispatcher()(action, options), [getDispatcher])
  const activeSession = state.sessions.find((session) => session.id === state.activeSessionId)
  const hydrationSessionId = state.authReady
    && state.isLoggedIn
    && needsServerTranscriptHydration(activeSession)
    ? activeSession.id
    : null
  const hydrationRevision = hydrationSessionId ? activeSession.serverRevision : null
  const hydrationTurnEventRevision = hydrationSessionId
    ? activeSession.serverTurnEventRevision
    : null

  useEffect(() => {
    if (!hydrationSessionId) return
    void dispatchWithSessionSync({
      type: 'HYDRATE_SERVER_SESSION',
      payload: {
        sessionId: hydrationSessionId,
        revision: hydrationRevision,
        turnEventRevision: hydrationTurnEventRevision,
      },
    })
  }, [
    dispatchWithSessionSync,
    hydrationRevision,
    hydrationSessionId,
    hydrationTurnEventRevision,
  ])

  return dispatchWithSessionSync
}
