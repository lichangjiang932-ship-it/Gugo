import { useCallback, useEffect } from 'react'
import { useAppContext } from '../../../store/AppContext.jsx'

export default function useSessionHistory({ sessionId, needFull = false }) {
  const context = useAppContext({ optional: true })
  const dispatch = context?.dispatch
  const activeId = context?.state?.activeSessionId
  const session = context?.state?.sessions?.find(item => item.id === activeId)
  const cursor = !sessionId || activeId === sessionId ? session?.historyCursor : null
  const load = useCallback((full = false) => {
    if (!cursor) return false
    return dispatch({ type: 'LOAD_SESSION_HISTORY', payload: { sessionId: activeId, full } })
  }, [activeId, cursor, dispatch])
  useEffect(() => {
    if (needFull) void load(true)
  }, [load, needFull])
  return { remaining: cursor?.offset || 0, load }
}
