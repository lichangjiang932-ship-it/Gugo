import { useEffect } from 'react'
import { isCompositionEvent } from '../../lib/compositionEvent.js'

export default function useChatEscapePause({
  directoryApprovalOpen,
  handlePause,
  inputRef,
  isGenerating,
  showContextPanel,
  showModelPicker,
  slashCommandsLength,
  slashInlinePanel,
  toolApprovalOpen,
  triggerSendFlow,
}) {
  useEffect(() => {
    if (!isGenerating) return undefined
    const onEscapePause = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || isCompositionEvent(event)) return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      if (toolApprovalOpen || directoryApprovalOpen
        || showContextPanel || showModelPicker || slashInlinePanel || slashCommandsLength > 0) return
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="menu"]')) return
      const target = event.target
      const tag = target?.tagName
      if (target?.isContentEditable || tag === 'INPUT' || tag === 'SELECT') return
      if (tag === 'TEXTAREA' && target !== inputRef.current) return
      event.preventDefault()
      handlePause()
    }
    window.addEventListener('keydown', onEscapePause)
    return () => window.removeEventListener('keydown', onEscapePause)
  }, [
    directoryApprovalOpen, handlePause, inputRef, isGenerating,
    showContextPanel, showModelPicker, slashCommandsLength, slashInlinePanel, toolApprovalOpen,
  ])

  useEffect(() => {
    const handler = (event) => {
      const { choiceId, choiceTitle } = event.detail || {}
      if (choiceId && choiceTitle) triggerSendFlow(`[[choice:${choiceId}]] ${choiceTitle}`)
    }
    window.addEventListener('choice-selected', handler)
    return () => window.removeEventListener('choice-selected', handler)
  }, [triggerSendFlow])
}
