import { reduceAuthState } from './reducers/authReducer.js'
import { reduceMessageState } from './reducers/messageReducer.js'
import { reduceServerSessionState } from './reducers/serverSessionReducer.js'
import { reduceSessionLifecycleState } from './reducers/sessionLifecycleReducer.js'
import { reduceSyncState } from './reducers/syncReducer.js'
import { reduceTaskSettingsState } from './reducers/taskSettingsReducer.js'
import { syncOpenPreviewArtifactRevisions } from './previewArtifactRevisionSync.js'

const DOMAIN_REDUCERS = [
  reduceAuthState,
  reduceSessionLifecycleState,
  reduceServerSessionState,
  reduceMessageState,
  reduceTaskSettingsState,
  reduceSyncState,
]

export function reducer(state, action) {
  for (const domainReducer of DOMAIN_REDUCERS) {
    const nextState = domainReducer(state, action)
    if (nextState !== null) {
      const ownerChanged = state.user?.id !== nextState.user?.id
        || state.isLoggedIn !== nextState.isLoggedIn
        || state.sessionCatalogSource?.backendInstanceId !== nextState.sessionCatalogSource?.backendInstanceId
      // An old owner's tabs are ephemeral and must not return after re-login.
      const scoped = ownerChanged ? { ...nextState, previewTabs: [], previewArtifact: null,
        previewActiveId: '', previewScopeActiveIds: {} } : nextState
      return syncOpenPreviewArtifactRevisions(state, scoped, action)
    }
  }
  return state
}

