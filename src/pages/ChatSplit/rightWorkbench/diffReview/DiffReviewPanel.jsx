import ReviewNavigator from './ReviewNavigator.jsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { buildFileDiff } from '../../../../lib/diffRows.js'
import { compareLabel, diffTextFromPayload, filesFromStatusPayload, WIRED_COMPARE_MODES } from '../../../../lib/diffReviewModel.js'
import { subscribeSessionChanges } from '../../../../lib/sessionChangesFeed.js'
import { getAuthToken } from '../../../../lib/accountClient.js'

/**
 * The two reads below go through the same authorized workbench routes the
 * terminal does, so they carry the same bearer token — without it the server
 * answers 401, the payload parses to an error object, and the review reports an
 * empty change set for a workspace that is full of changes.
 */
function authHeaders() {
  const token = getAuthToken?.()
  return { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
}
import DiffToolbar from './DiffToolbar.jsx'
import DiffViewerPane from './DiffViewerPane.jsx'
import FeedbackComposer from './FeedbackComposer.jsx'
import FileListOverlay from './FileListOverlay.jsx'

const DEFAULT_TARGET = Object.freeze({ mode: 'uncommitted', branch: 'main' })
const DEFAULT_VIEW = Object.freeze({
  sideBySide: false,
  wordWrap: false,
  highlightWords: true,
  hideWhitespace: false,
  collapseToken: 0,
  expandToken: 0,
})

/**
 * The docked diff review panel: reviewer chrome, changed files on the left, the
 * selected file's diff on the right, collected comments at the bottom.
 *
 * The list is read once and refreshed on demand, and a file's diff is only read
 * when it is selected — the panel never loads the whole change set. Comments are
 * local to the review until the reader sends them, and then they travel as one
 * ordinary user message, so the agent sees them in the conversation it already
 * knows how to read.
 */
export default function DiffReviewPanel({ initialTargetMode, managedTargetRequests = false, targetRequest, onTargetRequestHandled, onClose, onExpandToggle, onSendMessage, panelExpanded = false, t, workspacePath = '' }) {
  const [target, setTarget] = useState(() => WIRED_COMPARE_MODES.includes(initialTargetMode) ? { ...DEFAULT_TARGET, mode: initialTargetMode } : DEFAULT_TARGET)
  const [view, setView] = useState(DEFAULT_VIEW)
  const [files, setFiles] = useState([])
  const [status, setStatus] = useState('loading')
  const [refreshToken, setRefreshToken] = useState(0)
  const [selected, setSelected] = useState('')
  const [fileListOpen, setFileListOpen] = useState(false)
  const [diffs, setDiffs] = useState({})
  const [comments, setComments] = useState([])
  const [sending, setSending] = useState(false)
  const [sendFailed, setSendFailed] = useState(false)
  const [feed, setFeed] = useState({ files: [], diffs: {}, revision: 0 })
  const [draftActive, setDraftActive] = useState(false)
  const [pendingRefresh, setPendingRefresh] = useState(false)
  const seenRevision = useRef(0)
  const [targetDecision, setTargetDecision] = useState(null)
  const handledTarget = useRef(null)
  const locked = draftActive || comments.length > 0
  // Declared before the effects: a dependency array is evaluated during render,
  // so reading this below its declaration would throw before the panel mounts.
  const isSession = target.mode === 'session'
  // The comparison base the server understands: HEAD for "all changes", a
  // revision name for "compare against", and nothing for the working tree.
  const base = target.mode === 'all' ? 'HEAD' : target.mode === 'branch' ? (target.branch || 'main') : ''

  // The conversation's changes arrive by subscription. A new revision refreshes
  // the panel — unless a comment is being written, in which case the reader is
  // told and decides when to take the update.
  useEffect(() => {
    let unsubscribe = null
    const timer = setTimeout(() => { unsubscribe = subscribeSessionChanges((next) => {
      const revision = next.contentRevision ?? next.revision
      if (revision === seenRevision.current) return
      if (locked) { setPendingRefresh(true); return }
      seenRevision.current = revision
      setFeed(next)
      setPendingRefresh(false)
      if (!isSession) { setDiffs({}); setRefreshToken(token => token + 1) }
    }) }, 0)
    return () => { clearTimeout(timer); unsubscribe?.() }
  }, [locked, isSession])

  useEffect(() => {
    if (isSession) return undefined
    let cancelled = false
    const load = async () => {
      try {
        const response = await fetch('/api/workbench/git/status', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ ...(workspacePath ? { cwd: workspacePath } : {}), ...(base ? { base } : {}) }),
        })
        const payload = await response.json().catch(() => null)
        if (cancelled) return
        if (!response.ok || !payload || payload.error) {
          setFiles([])
          setStatus('error')
          return
        }
        setFiles(filesFromStatusPayload(payload))
        setStatus('ready')
      } catch {
        if (!cancelled) { setFiles([]); setStatus('error') }
      }
    }
    void load()
    return () => { cancelled = true }
  }, [refreshToken, workspacePath, base, isSession])

  useEffect(() => {
    if (isSession || !selected || diffs[selected]) return undefined
    let cancelled = false
    const load = async () => {
      try {
        const response = await fetch('/api/workbench/git/diff', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ path: selected, ...(workspacePath ? { cwd: workspacePath } : {}), ...(base ? { base } : {}) }),
        })
        const payload = await response.json().catch(() => null)
        if (!response.ok || !payload || payload.error) throw new Error('Git diff unavailable')
        const built = buildFileDiff(diffTextFromPayload(payload))
        if (!cancelled) setDiffs((current) => ({ ...current, [selected]: { status: 'ready', ...built } }))
      } catch {
        if (!cancelled) setDiffs((current) => ({ ...current, [selected]: { status: 'error', rows: [], additions: 0, deletions: 0 } }))
      }
    }
    void load()
    return () => { cancelled = true }
  }, [selected, diffs, workspacePath, base, isSession])

  // Opening the review from the chat asks for the conversation target, whether
  // or not this panel was already mounted; the breadcrumb can change it after.
  useEffect(() => {
    if (managedTargetRequests || typeof window === 'undefined') return undefined
    const onOpen = (event) => {
      const mode = event?.detail?.mode
      if (locked || !WIRED_COMPARE_MODES.includes(mode)) return
      setTarget((current) => ({ ...current, mode }))
      setDiffs({})
      setPendingRefresh(false)
    }
    window.addEventListener('chat-workbench:open-diff', onOpen)
    return () => window.removeEventListener('chat-workbench:open-diff', onOpen)
  }, [locked, managedTargetRequests])

  const changeTarget = next => {
    if (locked) return
    setTarget(next)
    setFiles([])
    setStatus('loading')
    setSelected('')
    setDiffs({})
    setPendingRefresh(false)
  }

  // Decide once per request, before loading a diff. Unlocking a draft must
  // never replay an earlier rejected change. Notify the owner after commit.
  const { mode, request } = targetRequest || {}
  if (request && request !== targetDecision?.request) {
    const accepted = !locked && WIRED_COMPARE_MODES.includes(mode)
    setTargetDecision({ request, accepted })
    if (accepted && mode !== target.mode) changeTarget({ ...target, mode })
  }
  useEffect(() => {
    if (!request || request !== targetDecision?.request || handledTarget.current === request) return
    handledTarget.current = request
    onTargetRequestHandled?.(request, targetDecision.accepted)
  }, [request, targetDecision, onTargetRequestHandled])

  const source = isSession ? feed.files : files
  // Land on a file rather than on an empty pane. The review is opened to read a
  // change, and a reader who has to guess that a row is clickable reads the blank
  // right-hand side as "there is nothing here" — which is what it looked like.
  // Adjusted during render, not in an effect: an effect would paint the empty
  // pane first and then replace it, and this panel is often opened on data that
  // is already in hand.
  const [prevSource, setPrevSource] = useState(source)
  if (prevSource !== source) {
    setPrevSource(source)
    if (!source.some((file) => file.path === selected)) setSelected(String(source[0]?.path || ''))
  }
  const activeFile = source.find((file) => file.path === selected) || null
  const recorded = isSession && selected ? feed.diffs[selected] : null
  const diff = useMemo(() => selected
    ? isSession
      ? { status: 'ready', ...buildFileDiff(recorded || '') }
      : diffs[selected] || { status: 'loading', rows: [], additions: 0, deletions: 0 }
    : null, [diffs, isSession, recorded, selected])
  const label = compareLabel(target, t)
  const initialCollapsed = view.collapseToken > view.expandToken

  const send = async text => {
    if (!text || sending || draftActive) return false
    setSending(true)
    setSendFailed(false)
    try {
      const accepted = typeof onSendMessage === 'function' && await onSendMessage(text) === true
      setSendFailed(!accepted)
      return accepted
    } catch {
      setSendFailed(true)
      return false
    } finally {
      setSending(false)
    }
  }
  const sendFeedback = async () => {
    if (comments.length === 0) return
    const lines = [t('diffReview.feedbackHeader', { label })]
    comments.forEach((entry, index) => {
      lines.push(t('diffReview.feedbackLine', { index: index + 1, path: entry.path, line: entry.line, text: entry.text }))
      if (entry.codeLine?.trim()) lines.push(t('diffReview.feedbackCode', { code: entry.codeLine.trim() }))
    })
    if (await send(lines.join('\n'))) {
      const sent = new Set(comments.map(comment => comment.id))
      setComments(current => current.filter(comment => !sent.has(comment.id)))
    }
  }
  const reviewCode = (team = false) => {
    send(t(team === true ? 'diffReview.teamPrompt' : 'diffReview.reviewPrompt', { label, files: source.map((file) => file.path).slice(0, 20).join(', ') || '—' }))
  }

  return (
    <section className="relative flex min-h-0 flex-1 flex-col" data-testid="diff-review-panel" data-target-mode={target.mode} data-status={status}>
      <DiffToolbar
        compact={!panelExpanded}
        label={label}
        fileListOpen={fileListOpen}
        onClose={onClose}
        onExpandToggle={onExpandToggle}
        onRefresh={() => { if (locked) return; setDiffs({}); setRefreshToken((token) => token + 1) }}
        onReviewCode={reviewCode}
        onToggleFileList={() => { if (!draftActive) setFileListOpen(open => !open) }}
        onViewChange={next => { if (!draftActive) setView(next) }}
        draftActive={draftActive}
        locked={locked}
        target={target}
        onTargetChange={changeTarget}
        t={t}
        view={view}
      />
      {!isSession && status === 'error' && <p role="alert" className="px-3 py-2 text-xs text-danger">{t('diffReview.failed')}</p>}
      {sendFailed && <p role="alert" className="px-3 py-1.5 text-xs text-danger">{t('diffReview.sendFailed')}</p>}
      {(locked || pendingRefresh) && <p role="status" data-testid={pendingRefresh ? 'diff-new-changes' : undefined}
        className="shrink-0 bg-warning/10 px-3 py-1.5 text-xs leading-5 text-warning">
        {t(pendingRefresh ? 'diffReview.keepDraft' : draftActive ? 'diffReview.lockDraft' : 'diffReview.lockedReview')}
      </p>}
      <ReviewNavigator key={JSON.stringify([workspacePath, target.mode, base])} files={source} selected={selected}
        onSelect={setSelected} locked={draftActive} versions={isSession ? feed.diffs : diffs}
        ready={diff?.status === 'ready' && diff.rows.length > 0} t={t} />
      {/* Changes has one reading surface. The ≡ lists only this comparison
          set and selecting a path opens its diff, not another content mode. */}
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <DiffViewerPane
              key={JSON.stringify([selected, target.mode, base, view.collapseToken, view.expandToken])}
              comments={comments}
              diff={diff}
              file={activeFile}
              initialCollapsed={initialCollapsed}
              onAddComment={(comment) => setComments((current) => [...current, comment])}
              onDraftActiveChange={setDraftActive}
              onRemoveComment={(id) => setComments((current) => current.filter((entry) => entry.id !== id))}
              t={t}
              view={view}
            />
          <FeedbackComposer comments={comments} onReviewCode={reviewCode} onSend={sendFeedback} sending={sending || draftActive} t={t} />
        </div>
        {fileListOpen && (
          <FileListOverlay
            entries={source}
            onClose={() => setFileListOpen(false)}
            onPick={(path) => { setSelected(path); setFileListOpen(false) }}
            selectedPath={selected}
            rootPath={workspacePath}
            t={t}
          />
        )}
      </div>
    </section>
  )
}
