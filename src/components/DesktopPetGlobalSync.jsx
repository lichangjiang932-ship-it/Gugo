import { useEffect, useRef, useState } from 'react'
import { useLocation } from '../lib/router.jsx'
import { useAppContext } from '../store/AppContext'
import { readDesktopPetVisible, writeDesktopPetVisible } from '../lib/chatUiPreferences.js'
import { deriveDesktopPetStatus } from '../pages/ChatSplit/desktopPetState.js'
import { getTurnRun, subscribeTurnRuns } from '../pages/ChatSplit/turnRunRegistry.js'

/**
 * App-level desktop pet lifecycle and status bridge.
 *
 * Keeps Electron pet visibility persisted across route switches and ensures pet
 * status updates continue even when the user navigates away from `/chat`.
 */
export default function DesktopPetGlobalSync() {
  const location = useLocation()
  const { state } = useAppContext()
  const [hasActiveRun, setHasActiveRun] = useState(() => Boolean(getTurnRun(state.activeSessionId)))
  const lastStatusRef = useRef('')

  useEffect(() => {
    const syncRun = () => setHasActiveRun(Boolean(getTurnRun(state.activeSessionId)))
    syncRun()
    return subscribeTurnRuns(syncRun)
  }, [state.activeSessionId])

  useEffect(() => {
    const desktop = window.gugoDesktop
    if (!desktop?.isDesktop) return undefined
    let alive = true
    const storedVisible = readDesktopPetVisible()
    const syncInitial = async () => {
      try {
        const current = await desktop.getPetState?.()
        if (!alive) return
        if (typeof current?.visible === 'boolean') {
          if (current.visible !== storedVisible) {
            await desktop.setPetVisible?.(storedVisible).catch(() => {})
          }
        } else {
          await desktop.setPetVisible?.(storedVisible).catch(() => {})
        }
      } catch {
        desktop.setPetVisible?.(storedVisible)?.catch?.(() => {})
      }
    }
    void syncInitial()
    const unsub = desktop.onPetVisibility?.((visible) => {
      const enabled = Boolean(visible)
      writeDesktopPetVisible(enabled)
      window.dispatchEvent(new CustomEvent('gugo:desktop-pet-visibility', { detail: { visible: enabled } }))
    })
    return () => {
      alive = false
      unsub?.()
    }
  }, [])

  useEffect(() => {
    if (!window.gugoDesktop?.isDesktop) return
    // When on /chat, ChatSplit owns detailed status including local toolApproval & directoryApproval.
    if (location.pathname === '/chat' || location.pathname === '/') return
    const activeSession = state.activeSessionId
      ? (state.sessions || []).find((session) => session.id === state.activeSessionId)
      : null
    const activeMessages = activeSession?.messages || []
    const status = deriveDesktopPetStatus({
      isGenerating: hasActiveRun,
      messages: activeMessages,
      tasks: state.tasks,
      activeSessionId: state.activeSessionId,
      permRequest: state.permRequest,
    })
    const key = `${status.kind}:${status.tool || ''}`
    if (lastStatusRef.current === key) return
    lastStatusRef.current = key
    window.gugoDesktop?.updatePetStatus?.(status)?.catch?.(() => {})
  }, [hasActiveRun, location.pathname, state.activeSessionId, state.permRequest, state.sessions, state.tasks])

  return null
}
