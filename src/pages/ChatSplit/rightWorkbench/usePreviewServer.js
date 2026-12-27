import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  createStarterPreviewConfig,
  readPreviewState,
  restartPreviewServer,
  setPreviewAutoVerify,
  startPreviewServer,
  stopPreviewServer,
} from '../../../lib/previewClient.js'
import { createFactsRelay } from '../../../lib/previewFactRunner.js'

const POLL_INTERVAL_MS = 2_000

/**
 * The workspace's preview server, as the panel sees it.
 *
 * The server owns the process; this polls its state while the preview tab is on
 * screen and stops polling when it is not, so a backgrounded panel costs nothing.
 * Failures are kept as data rather than thrown: the panel shows what the server
 * refused (no grant, no shell, no config) next to the button that tried.
 */
export default function usePreviewServer({ active = true, workspaceRoot = '' } = {}) {
  const scope = useMemo(() => ({ workspaceRoot, active }), [workspaceRoot, active])
  const [snapshot, setSnapshot] = useState(null)
  const [action, setAction] = useState(null)
  const panelRef = useRef(null)
  const current = snapshot?.scope === scope ? snapshot : null
  const operation = action?.scope === scope ? action : null
  const state = current?.state || null
  const busy = operation?.busy || ''
  const error = operation?.error || current?.error || null

  const refresh = useCallback(async () => {
    const panel = panelRef.current
    if (panel?.scope !== scope || panel.polling || panel.busy) return null
    panel.polling = true
    const revision = panel.revision
    const isCurrent = () => panelRef.current === panel && panel.revision === revision
    try {
      const next = await readPreviewState({ workspaceRoot })
      if (!isCurrent()) return null
      setSnapshot({ scope, state: next })
      await panel.relay({ workspaceRoot, requests: next?.pendingFacts, isCurrent })
      return next
    } catch (caught) {
      if (!isCurrent()) return null
      const error = { code: caught?.code || 'PREVIEW_STATE_FAILED', message: caught?.message || String(caught) }
      setSnapshot(previous => ({ scope, state: previous?.scope === scope ? previous.state : null, error }))
      return null
    } finally {
      panel.polling = false
    }
  }, [scope, workspaceRoot])

  useEffect(() => {
    if (!active || !workspaceRoot) return undefined
    const panel = { scope, relay: createFactsRelay(), revision: 0, polling: false, busy: false }
    panelRef.current = panel
    queueMicrotask(() => {
      if (panelRef.current === panel) void refresh()
    })
    const timer = setInterval(() => { void refresh() }, POLL_INTERVAL_MS)
    return () => {
      panelRef.current = null
      clearInterval(timer)
    }
  }, [active, refresh, scope, workspaceRoot])

  const run = useCallback(async (label, execute) => {
    const panel = panelRef.current
    if (panel?.scope !== scope || panel.busy) return null
    // A stop or restart supersedes any poll sent before that action.
    panel.revision++
    panel.busy = true
    setAction({ scope, busy: label })
    try {
      const next = await execute()
      if (panelRef.current !== panel) return null
      setSnapshot({ scope, state: next })
      setAction(null)
      return next
    } catch (caught) {
      if (panelRef.current !== panel) return null
      const error = { code: caught?.code || 'PREVIEW_ACTION_FAILED', message: caught?.message || String(caught) }
      setAction({ scope, error })
      return null
    } finally {
      panel.busy = false
    }
  }, [scope])

  const start = useCallback((name = '') => run('start', () => startPreviewServer({ workspaceRoot, name })), [run, workspaceRoot])
  const stop = useCallback(() => run('stop', () => stopPreviewServer({ workspaceRoot })), [run, workspaceRoot])
  const restart = useCallback((name = '') => run('restart', () => restartPreviewServer({ workspaceRoot, name })), [run, workspaceRoot])
  const setup = useCallback(() => run('setup', () => createStarterPreviewConfig({ workspaceRoot })), [run, workspaceRoot])
  const setAutoVerify = useCallback((autoVerify) => run('auto-verify', () => setPreviewAutoVerify({ workspaceRoot, autoVerify })), [run, workspaceRoot])

  return { busy, error, refresh, restart, setAutoVerify, setup, start, state, stop }
}
