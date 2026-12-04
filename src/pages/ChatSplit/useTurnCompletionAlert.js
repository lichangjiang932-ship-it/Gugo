import { useEffect, useRef } from 'react'

/**
 * Alerts the user gently when a long turn completes while the tab is hidden:
 * prefixes document.title until the tab becomes visible again, and fires a
 * native browser Notification only if permission was already granted.
 */
export default function useTurnCompletionAlert({ isGenerating, sessionTitle = '' }) {
  const wasGeneratingRef = useRef(Boolean(isGenerating))
  const baseTitleRef = useRef(typeof document !== 'undefined' ? document.title : '')

  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const restoreTitle = () => {
      if (!document.hidden && baseTitleRef.current && document.title.startsWith('✓ ')) {
        document.title = baseTitleRef.current
      }
    }
    document.addEventListener('visibilitychange', restoreTitle)
    return () => document.removeEventListener('visibilitychange', restoreTitle)
  }, [])

  useEffect(() => {
    const wasGenerating = wasGeneratingRef.current
    wasGeneratingRef.current = Boolean(isGenerating)
    if (!wasGenerating || isGenerating || typeof document === 'undefined' || !document.hidden) return

    if (!document.title.startsWith('✓ ')) {
      baseTitleRef.current = document.title
    }
    const cleanTitle = String(sessionTitle || '').trim()
    document.title = cleanTitle ? `✓ ${cleanTitle} · Gugo` : `✓ ${baseTitleRef.current || 'Gugo'}`

    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        new Notification(cleanTitle || 'Gugo', { silent: true })
      } catch {
        // Notification API may be restricted in embedded webviews
      }
    }
  }, [isGenerating, sessionTitle])
}
