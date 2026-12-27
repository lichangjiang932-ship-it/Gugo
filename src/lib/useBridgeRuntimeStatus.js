import { useEffect, useState } from 'react'
import { getBridgeStatusApi } from './integrationsClient.js'
import { getSocialBridgeTransport } from '../../shared/socialBridgeCapabilities.js'

export default function useBridgeRuntimeStatus(integrations, enabled = true) {
  const [byId, setById] = useState(null)
  const signature = JSON.stringify(integrations
    .filter((item) => item.enabled !== false && getSocialBridgeTransport(item.provider, item.config))
    .map((item) => [item.id, getSocialBridgeTransport(item.provider, item.config)]))
  useEffect(() => {
    if (!enabled || signature === '[]') return undefined
    let cancelled = false
    let timer
    const poll = async () => {
      try {
        const data = await getBridgeStatusApi()
        if (!cancelled) setById(Object.fromEntries((data.status || []).map((item) => [item.integrationId, item])))
      } catch {
        if (!cancelled) setById(null)
      } finally {
        if (!cancelled) timer = window.setTimeout(poll, 5000)
      }
    }
    poll()
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [enabled, signature])
  return enabled && signature !== '[]' ? byId : null
}
