import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Archive, ArchiveRestore, Folder, FolderOpen, GitFork, MoreHorizontal, PenLine, Pin, PinOff, Search, X } from 'lucide-react'
import NewChatGlyph from './NewChatGlyph.jsx'
import ActionButton from '../ui/ActionButton.jsx'
import { isCompositionEvent } from '../../lib/compositionEvent.js'
import { groupSessionsByProject, pinnedTimestampOf, sessionTimePresentation, workspacePathKey } from './sessionListUtils.js'

const CONTEXT_MENU_WIDTH = 176
const CONTEXT_MENU_HEIGHT = 160
const VIEWPORT_MARGIN = 8
const PROJECT_PAGE_SIZE = 12
const PROJECT_PREVIEW_SIZE = 3
const SESSION_PAGE_SIZE = 30

function clampMenuPosition(desiredLeft, desiredTop, measured = {}) {
  const width = Math.min(measured.width || CONTEXT_MENU_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2)
  const height = Math.min(measured.height || CONTEXT_MENU_HEIGHT, window.innerHeight - VIEWPORT_MARGIN * 2)
  return {
    left: Math.max(VIEWPORT_MARGIN, Math.min(desiredLeft, window.innerWidth - width - VIEWPORT_MARGIN)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(desiredTop, window.innerHeight - height - VIEWPORT_MARGIN)),
  }
}

function contextMenuPosition(event) {
  const bounds = event.currentTarget.getBoundingClientRect()
  return clampMenuPosition(event.clientX || bounds.left + 12, event.clientY || bounds.top + 12)
}

function triggerMenuPosition(element, measured = {}) {
  const bounds = element?.getBoundingClientRect()
  if (!bounds) return clampMenuPosition(VIEWPORT_MARGIN, VIEWPORT_MARGIN)
  const width = measured.width || CONTEXT_MENU_WIDTH
  const height = measured.height || CONTEXT_MENU_HEIGHT
  const below = bounds.bottom + 4
  const top = below + height <= window.innerHeight - VIEWPORT_MARGIN
    ? below : bounds.top - height - 4
  return clampMenuPosition(bounds.right - width, top, measured)
}

function sessionTooltip(title, time) {
  return time ? `${title}\n${time.full}` : title
}

function moveMenuFocus(event) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]:not(:disabled)')]
  if (!items.length) return
  event.preventDefault()
  const current = items.indexOf(document.activeElement)
  if (event.key === 'Home') items[0].focus()
  else if (event.key === 'End') items.at(-1).focus()
  else if (event.key === 'ArrowDown') items[(current + 1 + items.length) % items.length].focus()
  else items[(current - 1 + items.length) % items.length].focus()
}

export default function SessionList({
  sessions,
  activeSessionId,
  activeWorkspacePath = '',
  openMenuId,
  onMenuOpen,
  onMenuToggle,
  onMenuClose,
  onNewInProject,
  onNewRecent,
  onProjectToggle,
  onSearch,
  onOpen,
  onFork,
  onPinToggle,
  onArchiveToggle,
  onDelete,
  onRename,
  storedProjects = [],
  showSearchAction = true,
  locale = 'zh',
  t,
}) {
  const listRef = useRef(null)
  const [projectLimit, setProjectLimit] = useState(PROJECT_PAGE_SIZE)
  const [sessionLimits, setSessionLimits] = useState(() => new Map())
  const menuRef = useRef(null)
  // Which row is being renamed, and what has been typed into it. Editing in
  // place rather than in a dialog: the title is one line in a list the reader is
  // already looking at, and a modal for it would hide the list they are naming
  // one item of.
  const [renamingId, setRenamingId] = useState(null)
  const [renameDraft, setRenameDraft] = useState('')
  // Which row is editing, tracked synchronously. Enter commits and then removes
  // the input, which fires blur; a state-only guard is still the old value in
  // that handler, so the same rename would be sent twice.
  const renamingRef = useRef(null)
  const beginRename = (session, currentTitle) => {
    renamingRef.current = session.id
    setRenamingId(session.id)
    setRenameDraft(currentTitle)
  }
  const commitRename = (session, currentTitle) => {
    if (renamingRef.current !== session.id) return
    renamingRef.current = null
    setRenamingId(null)
    const next = renameDraft.replace(/\s+/gu, ' ').trim()
    // An unchanged or blank name is a cancel, not a rename: the title is the
    // only way to tell one conversation from another, and blanking it would
    // leave a row nobody can identify.
    if (!next || next === currentTitle) return
    onRename?.(session, next)
  }
  const cancelRename = () => {
    renamingRef.current = null
    setRenamingId(null)
  }
  const menuOriginRef = useRef(null)
  const menuOriginIdRef = useRef(null)
  const menuTriggersRef = useRef(new Map())
  const restoreMenuFocusRef = useRef(null)
  const [contextMenu, setContextMenu] = useState(null)
  const [collapsedProjectKeys, setCollapsedProjectKeys] = useState(() => new Set())
  const { projects, ungrouped: orderedSessions } = useMemo(
    () => groupSessionsByProject(sessions, storedProjects),
    [sessions, storedProjects],
  )

  useEffect(() => {
    if (openMenuId == null) return undefined
    const closeOutside = (event) => {
      if (menuRef.current?.contains(event.target) || menuOriginRef.current?.contains(event.target)) return
      onMenuClose()
    }
    const closeOnEscape = (event) => {
      if (event.key !== 'Escape' || isCompositionEvent(event)) return
      event.preventDefault()
      event.stopPropagation()
      onMenuClose()
      menuOriginRef.current?.focus?.({ preventScroll: true })
    }
    const closeOnViewportChange = (event) => {
      if (
        event?.type === 'scroll'
        && listRef.current
        && event.target !== document
        && event.target !== window
        && !listRef.current.contains(event.target)
        && !(typeof event.target?.contains === 'function' && event.target.contains(listRef.current))
      ) {
        return
      }
      if (!menuRef.current?.contains(event.target)) onMenuClose()
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    document.addEventListener('scroll', closeOnViewportChange, true)
    window.addEventListener('resize', closeOnViewportChange)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
      document.removeEventListener('scroll', closeOnViewportChange, true)
      window.removeEventListener('resize', closeOnViewportChange)
    }
  }, [onMenuClose, openMenuId])

  useLayoutEffect(() => {
    if (openMenuId == null) {
      const request = restoreMenuFocusRef.current
      if (!request) return
      restoreMenuFocusRef.current = null
      if (listRef.current?.querySelector('[data-session-rename-input]')) return
      const rows = [...(listRef.current?.querySelectorAll('[data-session-open]') || [])]
        .filter((element) => !element.closest('[hidden]'))
      const target = request.origin?.isConnected && !request.origin.closest('[hidden]') ? request.origin
        : rows[Math.min(Math.max(request.index, 0), rows.length - 1)] || listRef.current
      target?.focus?.({ preventScroll: true })
      return
    }
    if (menuOriginIdRef.current !== openMenuId) {
      menuOriginIdRef.current = openMenuId
      menuOriginRef.current = menuTriggersRef.current.get(openMenuId)
    }
    if (menuRef.current) {
      const measured = menuRef.current.getBoundingClientRect()
      const pointerPosition = contextMenu?.sessionId === openMenuId && !contextMenu.anchored
        ? contextMenu : null
      const position = pointerPosition
        ? clampMenuPosition(pointerPosition.left, pointerPosition.top, measured)
        : triggerMenuPosition(menuOriginRef.current, measured)
      menuRef.current.style.left = `${position.left}px`
      menuRef.current.style.top = `${position.top}px`
    }
    menuRef.current?.querySelector('[role="menuitem"]')?.focus({ preventScroll: true })
  }, [openMenuId, contextMenu])

  const closeMenuAfterAction = ({ restoreFocus = true } = {}) => {
    if (restoreFocus) {
      const origin = menuOriginRef.current
      const rows = [...(listRef.current?.querySelectorAll('[data-session-row]') || [])]
        .filter((element) => !element.closest('[hidden]'))
      restoreMenuFocusRef.current = { origin, index: rows.indexOf(origin?.closest('[data-session-row]')) }
    } else {
      restoreMenuFocusRef.current = null
    }
    onMenuClose()
  }

  const handleMenuKeyDown = (event) => {
    if (event.key === 'Tab') {
      onMenuClose()
      // Let the browser continue Tab traversal from the opener once the menu
      // is gone; do not override a mobile drawer's existing focus fence.
      if (!event.defaultPrevented) menuOriginRef.current?.focus?.({ preventScroll: true })
      return
    }
    moveMenuFocus(event)
  }

  const renderSession = (session, index) => {
    const isActive = session.id === activeSessionId
    const isMenuOpen = openMenuId === session.id
    const isPinned = pinnedTimestampOf(session) > 0
    const title = String(session.title || '').trim() || t('nav.untitledSession')
    const time = sessionTimePresentation(session, { locale })
    const contextPosition = contextMenu?.sessionId === session.id ? contextMenu : null
    const menuId = `session-actions-${session.id}`
    const isRenaming = renamingId === session.id
    return <div
      key={session.id ?? index}
      className="left-rail-session-row left-rail-action-scope"
      data-session-row={session.id}
      data-active={isActive ? 'true' : 'false'}
      data-pinned={isPinned ? 'true' : 'false'}
      onContextMenu={(event) => {
        if (menuRef.current?.contains(event.target)) return
        event.preventDefault()
        event.stopPropagation()
        menuOriginRef.current = event.currentTarget.querySelector('[data-session-open]')
        menuOriginIdRef.current = session.id
        setContextMenu({ sessionId: session.id, ...contextMenuPosition(event) })
        onMenuOpen(session.id)
      }}
    >
      {isRenaming ? <div className="left-rail-session-open">
        <input
          data-session-rename-input
          autoFocus
          value={renameDraft}
          maxLength={200}
          aria-label={t('nav.renameSessionFor', { title })}
          onChange={(event) => setRenameDraft(event.target.value)}
          onKeyDown={(event) => {
            if (isCompositionEvent(event)) { event.stopPropagation(); return }
            if (event.key === 'Enter') {
              event.preventDefault()
              commitRename(session, title)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              cancelRename()
            }
          }}
          // Enter commits and then unmounts the input, which fires blur: the
          // second of the two finds the row already closed and does nothing.
          onBlur={() => commitRename(session, title)}
          className="min-w-0 flex-1 rounded-control border border-focus bg-paper px-1.5 py-0.5 text-ui leading-5 text-ink outline-none"
        />
      </div> : (
      <button
        type="button"
        data-session-open
        onClick={() => { onMenuClose(); onOpen(session.id) }}
        onKeyDown={(event) => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
          event.preventDefault()
          event.stopPropagation()
          menuOriginRef.current = event.currentTarget
          menuOriginIdRef.current = session.id
          setContextMenu({ sessionId: session.id, ...contextMenuPosition(event) })
          onMenuOpen(session.id)
        }}
        aria-current={isActive ? 'page' : undefined}
        aria-label={isPinned ? `${title} · ${t('nav.pinnedSession')}` : title}
        aria-keyshortcuts="Shift+F10"
        title={sessionTooltip(title, time)}
        className="left-rail-session-open"
      >
        {isPinned && <span title={t('nav.pinnedSession')} className="left-rail-session-pin" aria-hidden="true"><Pin data-session-pinned className="h-3 w-3" strokeWidth={1.65} /></span>}
        <span data-session-title className={`left-rail-session-title min-w-0 flex-1 text-ui leading-5 ${isActive ? 'font-medium text-ink' : 'text-ink-soft'}`}>{title}</span>
        {time && <time className="left-rail-session-time" dateTime={time.dateTime} aria-hidden="true">{time.compact}</time>}
      </button>)}
      <button
        type="button"
        ref={(element) => {
          if (element) menuTriggersRef.current.set(session.id, element)
          else menuTriggersRef.current.delete(session.id)
        }}
        onClick={(event) => {
          event.stopPropagation()
          setContextMenu({ sessionId: session.id, anchored: true, ...triggerMenuPosition(event.currentTarget) })
          menuOriginRef.current = event.currentTarget
          menuOriginIdRef.current = session.id
          onMenuToggle(session.id)
        }}
        title={t('nav.sessionMenu')}
        aria-label={t('nav.sessionMenuFor', { title })}
        aria-haspopup="menu"
        aria-expanded={isMenuOpen}
        aria-controls={isMenuOpen ? menuId : undefined}
        className="left-rail-action"
      >
        <MoreHorizontal className="h-4 w-4" strokeWidth={1.65} aria-hidden="true" />
      </button>
      {isMenuOpen && <div
        ref={menuRef}
        id={menuId}
        role="menu"
        aria-label={t('nav.sessionMenuFor', { title })}
        onKeyDown={handleMenuKeyDown}
        style={contextPosition ? { left: contextPosition.left, top: contextPosition.top } : undefined}
        className="left-rail-session-menu fixed z-50 rounded-card border border-ink/10 bg-paper p-1.5 shadow-xl"
      >
        <button type="button" role="menuitem" onClick={(event) => { event.stopPropagation(); closeMenuAfterAction(); onPinToggle(session) }} className="flex w-full items-center gap-2 rounded-control px-2.5 py-2 text-xs text-ink-soft hover:bg-paper-2 focus:bg-paper-2 focus:outline-none">
          {isPinned ? <PinOff className="h-3.5 w-3.5" aria-hidden="true" /> : <Pin className="h-3.5 w-3.5" aria-hidden="true" />}
          {isPinned ? t('nav.unpinSession') : t('nav.pinSession')}
        </button>
        <button type="button" role="menuitem" onClick={(event) => { event.stopPropagation(); closeMenuAfterAction(); onArchiveToggle(session) }} className="flex w-full items-center gap-2 rounded-control px-2.5 py-2 text-xs text-ink-soft hover:bg-paper-2 focus:bg-paper-2 focus:outline-none">
          {session.archivedAt ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
          {session.archivedAt ? t('nav.unarchiveSession') : t('nav.archiveSession')}
        </button>
        <button type="button" role="menuitem" onClick={(event) => { event.stopPropagation(); closeMenuAfterAction(); onFork?.(session) }} className="flex w-full items-center gap-2 rounded-control px-2.5 py-2 text-xs text-ink-soft hover:bg-paper-2 focus:bg-paper-2 focus:outline-none">
          <GitFork className="h-3.5 w-3.5" />{t('nav.forkSession')}
        </button>
        <button type="button" role="menuitem" onClick={(event) => { event.stopPropagation(); closeMenuAfterAction({ restoreFocus: false }); beginRename(session, title) }} className="flex w-full items-center gap-2 rounded-control px-2.5 py-2 text-xs text-ink-soft hover:bg-paper-2 focus:bg-paper-2 focus:outline-none">
          <PenLine className="h-3.5 w-3.5" aria-hidden="true" />{t('nav.renameSession')}
        </button>
        <button type="button" role="menuitem" onClick={(event) => { event.stopPropagation(); closeMenuAfterAction(); onDelete(session) }} className="left-rail-menu-danger flex w-full items-center gap-2 rounded-control px-2.5 py-2 text-xs focus:outline-none">
          <X className="h-3.5 w-3.5" />{t('nav.deleteSession')}
        </button>
      </div>}
    </div>
  }

  const renderSessionPage = (items, key, initialLimit = SESSION_PAGE_SIZE) => {
    const limit = sessionLimits.get(key) || initialLimit
    const visible = items.slice(0, limit)
    const active = items.find((session) => session.id === activeSessionId)
    if (active && !visible.includes(active)) visible.push(active)
    const remaining = items.length - visible.length
    return <>
      {visible.map((session, index) => renderSession(session, index))}
      {limit > initialLimit && initialLimit === PROJECT_PREVIEW_SIZE && items.length > initialLimit && (
        <ActionButton size="sm" variant="ghost" data-session-less={key}
          onClick={() => {
            onMenuClose()
            setSessionLimits(current => {
              const next = new Map(current)
              next.delete(key)
              return next
            })
          }}>
          {t('nav.fewerConversations')}
        </ActionButton>
      )}
      {remaining > 0 && <ActionButton size="sm" variant="ghost" data-session-more={key}
        onClick={() => { onMenuClose(); setSessionLimits((current) => new Map(current).set(key, limit + SESSION_PAGE_SIZE)) }}
        className="my-1">
        {t('nav.moreConversations', { count: remaining })}
      </ActionButton>}
    </>
  }
  const visibleProjects = projects.slice(0, projectLimit)
  const activeProject = projects.find((project) => project.sessions.some((session) => session.id === activeSessionId)
    || (activeWorkspacePath && project.key === workspacePathKey(activeWorkspacePath)))
  if (activeProject && !visibleProjects.includes(activeProject)) visibleProjects.push(activeProject)
  const remainingProjects = projects.length - visibleProjects.length
  const projectNameCounts = new Map()
  for (const project of projects) projectNameCounts.set(project.name, (projectNameCounts.get(project.name) || 0) + 1)
  const projectSections = visibleProjects.map((project) => {
    const isCollapsed = collapsedProjectKeys.has(project.key)
    const ProjectIcon = isCollapsed ? Folder : FolderOpen
    const regionId = `session-project-${encodeURIComponent(project.key)}`
    return <section key={project.key} aria-label={project.name} data-session-project={project.path} className="mb-0.5">
      <div className="left-rail-project-header left-rail-action-scope">
        <button
          type="button"
          onClick={() => {
            onMenuClose()
            onProjectToggle?.(project, { expanded: isCollapsed })
            setCollapsedProjectKeys((current) => {
              const next = new Set(current)
              if (next.has(project.key)) next.delete(project.key)
              else next.add(project.key)
              return next
            })
          }}
          aria-expanded={!isCollapsed}
          aria-controls={regionId}
          aria-label={t(isCollapsed ? 'nav.expandProject' : 'nav.collapseProject', { project: project.name, count: project.sessions.length })}
          title={`${t(isCollapsed ? 'nav.expandProject' : 'nav.collapseProject', { project: project.name, count: project.sessions.length })}\n${project.path}`}
          className="left-rail-project-toggle"
          data-project-toggle={project.path}
        >
          <ProjectIcon data-project-state-icon={isCollapsed ? 'collapsed' : 'expanded'} className="left-rail-folder-icon h-4 w-4 shrink-0 text-ink-fade" strokeWidth={1.45} fill="currentColor" fillOpacity={0.1} aria-hidden="true" />
          <span className="min-w-0 flex-1" title={project.path}>
            <span className="block truncate text-ui font-medium leading-5 text-ink">{project.name}</span>
            {projectNameCounts.get(project.name) > 1 && <span className="block truncate text-xs text-ink-fade">{project.path}</span>}
          </span>
        </button>
        <button
          type="button"
          onClick={() => { onMenuClose(); onNewInProject?.(project) }}
          title={t('nav.newChatInProject', { project: project.name })}
          aria-label={t('nav.newChatInProject', { project: project.name })}
          className="left-rail-action"
          data-new-project-chat={project.path}
        >
          <NewChatGlyph variant="inline" className="h-[15px] w-[15px]" />
        </button>
      </div>
      <div id={regionId} hidden={isCollapsed} className="left-rail-project-sessions" data-project-sessions={project.path}>
        {!isCollapsed && (project.sessions.length ? renderSessionPage(project.sessions, `project:${project.key}`, PROJECT_PREVIEW_SIZE)
          : <p className="px-2 py-2 text-xs text-ink-fade">{t('nav.emptyProject')}</p>)}
      </div>
    </section>
  })

  return <div ref={listRef} tabIndex={-1} className="left-rail-session-list">
    {projects.length > 0 && <section aria-label={t('chatMessages.workspaceProjects')}>
      <div className="left-rail-section-heading">
        {t('chatMessages.workspaceProjects')}
      </div>
      {projectSections}
      {remainingProjects > 0 && <ActionButton size="sm" variant="ghost" data-projects-more
        onClick={() => setProjectLimit((current) => current + PROJECT_PAGE_SIZE)}
        className="mt-1">
        {t('nav.moreProjects', { count: remainingProjects })}
      </ActionButton>}
    </section>}
    {(orderedSessions.length > 0 || !projects.length || showSearchAction) && <section aria-label={t('chatMessages.workspaceRecent')}>
      <div className="left-rail-section-heading left-rail-action-scope">
        <span className="min-w-0 flex-1">
          {t('chatMessages.workspaceRecent')}
        </span>
        {showSearchAction && <button type="button" onClick={() => { onMenuClose(); onSearch?.() }} title={t('nav.searchPlaceholder')} aria-label={t('nav.searchPlaceholder')} className="left-rail-action">
          <Search className="h-3.5 w-3.5" />
        </button>}
        <button type="button" onClick={() => { onMenuClose(); onNewRecent?.() }} title={t('nav.newChat')} aria-label={t('nav.newChat')} className="left-rail-action" data-new-recent-chat>
          <NewChatGlyph variant="inline" className="h-[15px] w-[15px]" />
        </button>
      </div>
      {orderedSessions.length
        ? <div>{renderSessionPage(orderedSessions, 'recent')}</div>
        : <div className="studio-empty-history text-ink-fade">
          <span aria-hidden="true"><i /><i /><i /></span>
          <p>{t('nav.emptyTitle')}</p>
        </div>}
    </section>}
  </div>
}
