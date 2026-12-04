import { useEffect, useMemo, useRef, useState } from 'react'
import { listMentionCandidatesApi } from '../../lib/localFileAccessClient.js'
import {
  applyMentionSelection,
  buildMentionItems,
  extractSessionMentionFiles,
  parseMentionQuery,
  resolveMentionMenuKey,
} from '../../lib/mentionSuggestions.js'

export default function useMentionMenu({
  input,
  setInput,
  textareaRef,
  composerSurfaceRef,
  slashMenuOpen,
  selectedWorkspacePath = '',
  sessions = [],
  activeSessionId = null,
  messages = [],
  conversationPrefix = 'Conversation',
}) {
  const mentionListRef = useRef(null)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [caretIndex, setCaretIndex] = useState(null)
  const [workspaceCache, setWorkspaceCache] = useState({ path: null, items: [], loading: false })

  const mentionMatch = useMemo(
    () => (slashMenuOpen ? null : parseMentionQuery(input, caretIndex)),
    [caretIndex, input, slashMenuOpen],
  )
  const mentionMenuOpen = Boolean(mentionMatch) && !dismissed
  const referencedFiles = useMemo(() => extractSessionMentionFiles(messages), [messages])

  useEffect(() => {
    if (!mentionMenuOpen) return undefined
    const cacheKey = String(selectedWorkspacePath || '').trim()
    if (workspaceCache.path === cacheKey) return undefined
    let cancelled = false
    const controller = new AbortController()
    listMentionCandidatesApi(cacheKey, { signal: controller.signal })
      .then((res) => {
        if (cancelled) return
        setWorkspaceCache({
          path: cacheKey,
          items: Array.isArray(res?.items) ? res.items : [],
          loading: false,
        })
      })
      .catch(() => {
        if (cancelled) return
        setWorkspaceCache({ path: cacheKey, items: [], loading: false })
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [mentionMenuOpen, selectedWorkspacePath, workspaceCache.path])

  const workspaceFiles = useMemo(
    () => (workspaceCache.path === String(selectedWorkspacePath || '').trim() ? workspaceCache.items : []),
    [selectedWorkspacePath, workspaceCache.items, workspaceCache.path],
  )
  const loading = mentionMenuOpen && workspaceCache.path !== String(selectedWorkspacePath || '').trim()

  const items = useMemo(() => buildMentionItems({
    query: mentionMatch?.query || '',
    workspaceFiles,
    referencedFiles,
    sessions,
    activeSessionId,
  }), [activeSessionId, mentionMatch?.query, referencedFiles, sessions, workspaceFiles])

  const safeSelectedIndex = Math.min(selectedIndex, Math.max(0, items.length - 1))

  useEffect(() => {
    if (!mentionMenuOpen) return undefined
    const selected = mentionListRef.current?.querySelector(`[data-mention-index="${safeSelectedIndex}"]`)
    selected?.scrollIntoView?.({ block: 'nearest' })
    const dismissOnOutsidePointer = (event) => {
      if (!composerSurfaceRef.current?.contains(event.target) && !mentionListRef.current?.contains(event.target)) {
        setDismissed(true)
      }
    }
    window.addEventListener('pointerdown', dismissOnOutsidePointer)
    return () => window.removeEventListener('pointerdown', dismissOnOutsidePointer)
  }, [composerSurfaceRef, mentionMenuOpen, safeSelectedIndex])

  const selectItem = (item) => {
    if (!mentionMatch || !item) return
    const { nextInput, nextCaret } = applyMentionSelection(input, mentionMatch, item, { conversationPrefix })
    setDismissed(true)
    setSelectedIndex(0)
    setCaretIndex(nextCaret)
    setInput(nextInput)
    requestAnimationFrame(() => {
      const ta = textareaRef.current
      if (ta) {
        ta.focus()
        ta.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }

  const handleMentionKeyDown = (event) => {
    if (!mentionMenuOpen) return false
    const action = resolveMentionMenuKey(event.key, safeSelectedIndex, items.length)
    if (!action.handled) return false
    event.preventDefault()
    if (action.selectedIndex !== undefined) setSelectedIndex(action.selectedIndex)
    if (action.dismiss) setDismissed(true)
    if (action.selectIndex !== undefined) selectItem(items[action.selectIndex])
    return true
  }

  const onTextChanged = (nextCaret) => {
    setDismissed(false)
    setSelectedIndex(0)
    setCaretIndex(nextCaret)
  }

  return {
    items,
    loading,
    mentionListRef,
    mentionMenuOpen,
    safeSelectedIndex,
    setSelectedIndex,
    dismiss: () => setDismissed(true),
    selectItem,
    handleMentionKeyDown,
    onTextChanged,
    syncCaret: (pos) => setCaretIndex(pos),
  }
}
