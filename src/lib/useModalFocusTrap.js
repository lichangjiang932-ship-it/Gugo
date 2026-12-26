import { useEffect, useRef } from 'react'
import { isCompositionEvent } from './compositionEvent.js'

const ACTIVE_MODAL_STACK = []
let savedBodyOverflow = null
let restoreCurrentBackgroundIsolation = null

function syncModalBackgroundIsolation() {
  if (typeof restoreCurrentBackgroundIsolation === 'function') {
    const restore = restoreCurrentBackgroundIsolation
    restoreCurrentBackgroundIsolation = null
    restore()
  }
  const topDialog = ACTIVE_MODAL_STACK[ACTIVE_MODAL_STACK.length - 1] || null
  if (topDialog && topDialog.isConnected) {
    restoreCurrentBackgroundIsolation = isolateModalBackground(topDialog)
  }
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function focusWithoutScrolling(element) {
  if (typeof element?.focus !== 'function') return false
  try {
    element.focus({ preventScroll: true })
  } catch {
    element.focus()
  }
  return true
}

export function getModalFocusableElements(dialog) {
  if (!dialog?.querySelectorAll) return []
  return [...dialog.querySelectorAll(FOCUSABLE_SELECTOR)].filter((element) => (
    element.tabIndex >= 0
    && !element.closest('[hidden], [aria-hidden="true"], [inert]')
  ))
}

function cancelScheduledRestore(scheduled) {
  if (!scheduled) return
  if (scheduled.kind === 'animation-frame') window.cancelAnimationFrame(scheduled.id)
  else window.clearTimeout(scheduled.id)
}

function scheduleRestore(callback) {
  if (typeof window.requestAnimationFrame === 'function') {
    return { kind: 'animation-frame', id: window.requestAnimationFrame(callback) }
  }
  return { kind: 'timeout', id: window.setTimeout(callback, 0) }
}

function isolateModalBackground(dialog) {
  const records = []
  let activeBranch = dialog
  let parent = dialog.parentElement
  while (parent) {
    for (const sibling of parent.children) {
      if (sibling === activeBranch) continue
      records.push({
        element: sibling,
        inert: sibling.getAttribute('inert'),
        ariaHidden: sibling.getAttribute('aria-hidden'),
      })
      sibling.setAttribute('inert', '')
      sibling.setAttribute('aria-hidden', 'true')
    }
    if (parent === document.body) break
    activeBranch = parent
    parent = parent.parentElement
  }
  return () => {
    for (const record of records) {
      if (record.inert == null) record.element.removeAttribute('inert')
      else record.element.setAttribute('inert', record.inert)
      if (record.ariaHidden == null) record.element.removeAttribute('aria-hidden')
      else record.element.setAttribute('aria-hidden', record.ariaHidden)
    }
  }
}

export default function useModalFocusTrap({
  dialogRef,
  initialFocusRef,
  onClose,
  restoreFocusSelector,
  preservePanelFocus = false,
}) {
  const scheduledRestoreRef = useRef(null)

  useEffect(() => {
    cancelScheduledRestore(scheduledRestoreRef.current)
    scheduledRestoreRef.current = null

    const dialog = dialogRef.current
    if (!dialog) return undefined
    const previouslyFocused = document.activeElement
    if (ACTIVE_MODAL_STACK.length === 0) {
      savedBodyOverflow = document.body.style.overflow
    }
    ACTIVE_MODAL_STACK.push(dialog)
    document.body.style.overflow = 'hidden'
    syncModalBackgroundIsolation()

    const isTopModal = () => ACTIVE_MODAL_STACK[ACTIVE_MODAL_STACK.length - 1] === dialog

    const initialFocus = initialFocusRef?.current || getModalFocusableElements(dialog)[0] || dialog
    if (!preservePanelFocus || !dialog.contains(previouslyFocused)) focusWithoutScrolling(initialFocus)

    const keepFocusInside = (event) => {
      if (!isTopModal()) return
      if (dialog.contains(event.target)) return
      const next = initialFocusRef?.current || getModalFocusableElements(dialog)[0] || dialog
      focusWithoutScrolling(next)
    }

    // Escape runs after inner React/menu handlers; Tab retains capture-phase trapping.
    const onEscape = (event) => {
      if (!isTopModal()) return
      if (event.key === 'Escape' && !event.defaultPrevented && !isCompositionEvent(event)) {
        const nestedDialog = event.target?.closest?.('[data-modal-layer="nested"][role="dialog"]')
        if (nestedDialog && nestedDialog !== dialog && dialog.contains(nestedDialog)) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    const onKeyDown = (event) => {
      if (!isTopModal()) return
      if (event.key !== 'Tab' || isCompositionEvent(event)) return

      const focusable = getModalFocusableElements(dialog)
      if (focusable.length === 0) {
        event.preventDefault()
        focusWithoutScrolling(dialog)
        return
      }

      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (!dialog.contains(active)) {
        event.preventDefault()
        focusWithoutScrolling(event.shiftKey ? last : first)
      } else if (event.shiftKey && active === first) {
        event.preventDefault()
        focusWithoutScrolling(last)
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        focusWithoutScrolling(first)
      }
    }

    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('keydown', onEscape)
    document.addEventListener('focusin', keepFocusInside, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('keydown', onEscape)
      document.removeEventListener('focusin', keepFocusInside, true)
      const stackIndex = ACTIVE_MODAL_STACK.lastIndexOf(dialog)
      if (stackIndex >= 0) ACTIVE_MODAL_STACK.splice(stackIndex, 1)
      syncModalBackgroundIsolation()
      if (ACTIVE_MODAL_STACK.length === 0) {
        document.body.style.overflow = savedBodyOverflow ?? ''
        savedBodyOverflow = null
      }
      // Responsive panels can leave modal mode while their editor stays mounted.
      if (preservePanelFocus && dialog.isConnected && dialog.contains(document.activeElement)) return
      scheduledRestoreRef.current = scheduleRestore(() => {
        const topRemaining = ACTIVE_MODAL_STACK[ACTIVE_MODAL_STACK.length - 1] || null
        const canRestorePrevious = previouslyFocused
          && previouslyFocused !== document.body
          && previouslyFocused !== document.documentElement
          && previouslyFocused.isConnected
          && !dialog.contains(previouslyFocused)
          && (!topRemaining || topRemaining.contains(previouslyFocused))
        const fallback = topRemaining
          ? (getModalFocusableElements(topRemaining)[0] || topRemaining)
          : (restoreFocusSelector ? document.querySelector(restoreFocusSelector) : null)
        focusWithoutScrolling(canRestorePrevious ? previouslyFocused : fallback)
        scheduledRestoreRef.current = null
      })
    }
  }, [dialogRef, initialFocusRef, onClose, preservePanelFocus, restoreFocusSelector])
}
