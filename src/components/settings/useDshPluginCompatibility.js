import { useEffect, useRef, useState } from 'react'
import { dshFixtureActionApi, listDshPluginCompatibilityApi } from '../../lib/pluginClient.js'

export default function useDshPluginCompatibility(onRuntimeChanged) {
  const [request, setRequest] = useState(0)
  const [state, setState] = useState(null)
  const [action, setAction] = useState('')
  const inFlight = useRef(false)
  const mounted = useRef(false)
  const current = state?.request === request ? state : null

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    listDshPluginCompatibilityApi({ signal: controller.signal }).then(
      snapshot => { if (!controller.signal.aborted) setState({ request, snapshot }) },
      () => { if (!controller.signal.aborted) setState({ request, error: 'load' }) },
    )
    return () => { mounted.current = false; controller.abort() }
  }, [request])

  const refresh = () => {
    if (!inFlight.current) setRequest(value => value + 1)
  }

  const mutate = async (next) => {
    const fixture = current?.snapshot?.fixture
    const permitted = next === 'enable' ? fixture?.state === 'disabled'
      : next === 'uninstall' && ['enabled', 'error'].includes(fixture?.state)
    if (!permitted || inFlight.current) return
    inFlight.current = true
    setAction(next)
    try {
      const snapshot = await dshFixtureActionApi(next)
      if (mounted.current) {
        setState({ request, snapshot })
        // Runtime inventory is a separate native view; reload it rather than
        // predicting which host contribution was registered or removed.
        try { await onRuntimeChanged?.() } catch { /* Fixture snapshot remains authoritative. */ }
      }
    } catch {
      // The action outcome could be unknown. Discard the old snapshot and let
      // the owner query current state; never blindly resend an action.
      if (mounted.current) setState({ request, error: 'action' })
    } finally {
      inFlight.current = false
      if (mounted.current) setAction('')
    }
  }

  return { snapshot: current?.snapshot || null, error: current?.error || '', loading: !current, action, refresh, mutate }
}
