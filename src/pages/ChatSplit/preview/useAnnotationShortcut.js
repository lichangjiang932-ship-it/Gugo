import { useEffect, useRef } from 'react'

export default function useAnnotationShortcut() {
  const ref = useRef(null)
  useEffect(() => {
    const handle = event => {
      const button = ref.current
      if (!button) return
      if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey) return
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return
      if (event.key !== '.' && event.key !== '>' && event.code !== 'Period') return
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]')
      if (dialog && !dialog.contains(button)) return
      const selector = '[aria-keyshortcuts="Control+Shift+Period"]'
      const panel = document.activeElement?.closest('.chat-preview-pane, #right-workbench')
      const active = panel?.querySelector(selector) || document.querySelector('.chat-preview-pane ' + selector) || document.querySelector(selector)
      if (active !== button || button.disabled) return
      event.preventDefault()
      button.click()
    }
    document.addEventListener('keydown', handle)
    return () => document.removeEventListener('keydown', handle)
  }, [])
  return ref
}
