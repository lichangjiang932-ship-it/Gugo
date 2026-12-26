import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { readScopedWorkspaceTabs, workspaceScopeKey } from './preview/previewTabs.js'

/** Existing preview registry is the only collection of open file and tool tabs.
 * The sidebar visibility is independent: hiding it never closes a resource. */
export default function useWorkbenchResources({ state, dispatch, ownerScope, sessionId, workspacePath, setWorkbenchOpen }) {
  // Local auth can establish the account just before the backend catalog arrives.
  // That provisional scope is separately keyed and cleared when catalog identity changes.
  const effectiveOwner = ownerScope || (state.isLoggedIn && state.user?.id
    ? JSON.stringify(['awaiting-catalog', state.user.id]) : '')
  const scopeKey = workspaceScopeKey({ ownerScope: effectiveOwner, sessionId, workspacePath, draftVersion: state.newDraftVersion })
  const scopeRef = useRef(scopeKey)
  useLayoutEffect(() => {
    scopeRef.current = scopeKey
    return () => { if (scopeRef.current === scopeKey) scopeRef.current = '' }
  }, [scopeKey])
  const { previewTabs, previewScopeActiveIds } = state
  const resources = useMemo(() => effectiveOwner
    ? readScopedWorkspaceTabs({ previewTabs, previewScopeActiveIds }, scopeKey)
    : { tabs: [], activeId: '' }, [effectiveOwner, previewTabs, previewScopeActiveIds, scopeKey])
  const activeTab = resources.tabs.find(tab => tab.id === resources.activeId)
  const workbenchTab = activeTab?.kind === 'tool' ? activeTab.tool : activeTab ? 'artifact' : 'entry'
  const open = useCallback((type, payload, makeVisible = true) => {
    // A file ticket obtained in a departed workspace/session must not reopen
    // the current sidebar or switch its active tab.
    if (!effectiveOwner || scopeRef.current !== scopeKey) return
    dispatch({ type, payload, scopeKey })
    if (makeVisible) setWorkbenchOpen(true)
  }, [dispatch, effectiveOwner, scopeKey, setWorkbenchOpen])
  const openTool = useCallback((tool, options = {}) => open('OPEN_WORKBENCH_TOOL', {
    tool, mode: options.mode, url: options.url,
    request: options.url || options.mode ? globalThis.crypto?.randomUUID?.() || String(Date.now()) : undefined,
  }), [open])
  const openArtifact = useCallback(artifact => {
    if (artifact) open('OPEN_PREVIEW_ARTIFACT', artifact)
  }, [open])
  const activate = useCallback(id => open('ACTIVATE_PREVIEW_TAB', id), [open])
  const close = useCallback(id => open('CLOSE_PREVIEW_TAB', id, false), [open])
  const consumeNavigation = useCallback((tabId, request, accepted = true) => open('CONSUME_WORKBENCH_NAVIGATION', { tabId, request, accepted }, false), [open])
  return { scopeKey, tabs: resources.tabs, activeId: resources.activeId, activeArtifact: activeTab?.artifact || null,
    workbenchTab, openTool, openArtifact, activate, close, consumeNavigation }
}
