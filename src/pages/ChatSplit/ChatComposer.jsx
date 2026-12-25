import { useRef, useEffect, useState } from 'react'
import { useT } from '../../i18n/I18nProvider.jsx'
import SlashCommandMenu from './SlashCommandMenu.jsx'
import MentionMenu from './MentionMenu.jsx'
import useMentionMenu from './useMentionMenu.js'
import ComposerActions from './chatComposer/ComposerActions.jsx'
import ComposerComments from './chatComposer/ComposerComments.jsx'
import { useReviewComments } from './preview/reviewComments.js'
import ComposerAttachments from './chatComposer/ComposerAttachments.jsx'
import ComposerContextHeader from './chatComposer/ComposerContextHeader.jsx'
import {
  AlertCircle,
  Paperclip,
} from 'lucide-react'
import { getClipboardFiles } from '../../lib/chatAttachmentFiles.js'
import { attachmentSendState } from '../../lib/chatAttachmentUpload.js'
import { subtractAcceptedAttachments } from './chatAcceptedDraft.js'
import { composerKeyIsComposing, initialComposerComposition, releaseComposerKey } from './chatComposerKeyGuard.js'
import { buildAttachmentPreviewArtifact } from '../../lib/attachmentPreview.js'
import { resolveSlashMenuKey } from '../../lib/slashMenuNavigation.js'
import { splitLeadingSkillCommand } from './chatComposer/skillCommand.js'

const COMPOSER_INTERACTIVE_SELECTOR = 'button, input, textarea, select, option, a, label, [role="button"], [role="menuitem"], [role="option"], [contenteditable="true"]'

export default function ChatComposer({
  input: draftInput,
  setInput,
  onSend,
  attachments: draftAttachments = [],
  setAttachments,
  contextPanelOpen,
  contextUsage,
  modelPickerOpen,
  modelOptions,
  modelReadiness,
  selectedModel,
  effortPicker,
  selectedModelProviderId,
  isGenerating,
  onPause,
  onFileChange,
  onToggleContext,
  onOpenModelPicker,
  onCloseModelPicker,
  onModelChange,
  onModelRetry,
  onManageModels,
  onOpenAttachment,
  approvalMode,
  onApprovalModeChange,
  handleKeyDown,
  skillIds = [],
  slashCommands = [],
  onSlashCommandSelect,
  onClearWorkspace,
  onSelectWorkspace,
  recentWorkspaces = [],
  selectedWorkspacePath = '',
  showWorkspacePicker = false,
  workspaceBusy = false,
  workspaceError = '',
  directoryApprovalOpen = false,
  toolApprovalOpen = false,
  sessions = [],
  activeSessionId = null,
  sendScope = activeSessionId,
  messages = [],
}) {
  const { t } = useT()
  const review = useReviewComments()
  const hasComments = Boolean(review?.items.length)
  const emptyComment = review?.items.some(item => !item.note.trim())
  // Keep the original draft recoverable until ACK. Only the next draft belongs
  // in the editor and action bar, even when the local run registers early.
  const pendingSendRef = useRef(new Map())
  const [pendingSessions, setPendingSessions] = useState(() => new Map())
  const submitted = pendingSessions.get(sendScope)
  const sending = Boolean(submitted)
  const input = submitted && submitted.input === draftInput ? '' : draftInput
  const attachments = submitted?.attachments.length
    ? subtractAcceptedAttachments(draftAttachments, submitted.attachments).remaining
    : draftAttachments
  const markDraftEdited = () => {
    const token = pendingSendRef.current.get(sendScope)
    if (!token || token.edited) return
    // Pasting the same text into the newly empty editor is still a new draft.
    token.edited = true
    setPendingSessions(current => new Map(current).set(sendScope, { ...current.get(sendScope), input: null }))
  }
  const requestSend = () => {
    const pending = pendingSendRef.current
    if (pending.has(sendScope) || emptyComment) return
    const token = { edited: false }
    pending.set(sendScope, token)
    // Steering submits text only. Files remain in the next draft.
    setPendingSessions(current => new Map(current).set(sendScope, { input, attachments: isGenerating ? [] : attachments }))
    const settle = () => {
      if (pending.get(sendScope) !== token) return
      pending.delete(sendScope)
      setPendingSessions(current => {
        const next = new Map(current)
        next.delete(sendScope)
        return next
      })
    }
    try {
      const result = onSend?.({
        onReceipt: settle,
        isDraftEdited: () => token.edited,
        ...(hasComments && { commentText: review.text, onCommentsAccepted: review.accept }),
      })
      if (typeof result?.then === 'function') result.then(settle, settle)
      else settle()
    } catch (error) {
      settle()
      throw error
    }
  }
  const compositionRef = useRef(initialComposerComposition())
  const textareaRef = useRef(null)
  const fileInputRef = useRef(null)
  const composerSurfaceRef = useRef(null)
  const slashListRef = useRef(null)
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0)
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false)
  const skillCommand = splitLeadingSkillCommand(input, skillIds)
  const slashMatch = String(input || '').match(/^\/([^\s/]*)$/i)
  const slashMenuOpen = !!slashMatch && !slashMenuDismissed
  const safeSlashIndex = Math.min(slashSelectedIndex, Math.max(0, slashCommands.length - 1))
  const mention = useMentionMenu({
    input,
    setInput,
    textareaRef,
    composerSurfaceRef,
    slashMenuOpen,
    selectedWorkspacePath,
    sessions,
    activeSessionId,
    messages,
    conversationPrefix: t('chatMessages.mentionConversationPrefix'),
  })
  const attachmentState = attachmentSendState(attachments)
  const draftText = String(input || '').trim()
  const hasAttachments = (attachments?.length || 0) > 0
  const hasSendableContent = Boolean(draftText) || hasAttachments || hasComments
  const sendBlockedReason = emptyComment ? t('chatPreview.emptyComment') : directoryApprovalOpen
    ? t('chatSteering.directoryAuthorizationRequired')
    : attachmentState.uploading
      ? t('chatAttachments.waitingForUploads')
      : attachmentState.failed
        ? t('chatAttachments.removeFailed')
        : isGenerating && !hasComments && !draftText && hasAttachments
          ? t('chatSteering.textOnly')
          : !hasSendableContent
            ? t('chatComposer.emptySend')
            : ''
  const activeSendBlocker = directoryApprovalOpen
    || attachmentState.uploading
    || attachmentState.failed
    || (isGenerating && !hasComments && !draftText && hasAttachments)
    ? sendBlockedReason
    : ''
  const sendDisabled = Boolean(sendBlockedReason)
    || attachmentState.uploading
    || attachmentState.failed
    || directoryApprovalOpen
    || (isGenerating && !hasComments && !draftText)

  useEffect(() => {
    if (!slashMenuOpen) return undefined
    const selected = slashListRef.current?.querySelector(`[data-slash-index="${safeSlashIndex}"]`)
    selected?.scrollIntoView?.({ block: 'nearest' })
    const dismissOnOutsidePointer = (event) => {
      if (!composerSurfaceRef.current?.contains(event.target) && !slashListRef.current?.contains(event.target)) setSlashMenuDismissed(true)
    }
    window.addEventListener('pointerdown', dismissOnOutsidePointer)
    return () => window.removeEventListener('pointerdown', dismissOnOutsidePointer)
  }, [safeSlashIndex, slashMenuOpen])
  // ★ #21: input 被外部清空 (发送后) 也回弹到 1 行高度
  useEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    if (!input) {
      ta.style.height = 'auto'
    } else {
      ta.style.height = 'auto'
      ta.style.height = Math.min(ta.scrollHeight, 24 * 8) + 'px'
    }
  }, [input])

  // Feature 9: 命令面板/外部触发的 prefill 事件
  useEffect(() => {
    const onPrefill = (e) => {
      const text = String(e.detail || '')
      if (!text) return
      setInput(text)
      // focus + 光标到末尾
      requestAnimationFrame(() => {
        const ta = textareaRef.current
        if (ta) {
          ta.focus()
          ta.setSelectionRange(text.length, text.length)
        }
      })
    }
    window.addEventListener('command-palette:prefill', onPrefill)
    return () => window.removeEventListener('command-palette:prefill', onPrefill)
  }, [setInput])

  // 拖放上传：dragCounter 计数解决移到子元素时 dragleave 误触发导致高亮闪烁。
  const [isDraggingFile, setIsDraggingFile] = useState(false)
  const dragCounter = useRef(0)

  // 全局守卫：拖放文件到 composer 以外的任何区域时，浏览器默认会"打开/下载该文件"
  // 从而离开整个聊天页。这里在 window 级别 preventDefault，把误拖变成无害操作。
  // composer 自身的 onDrop 仍照常处理文件，不受影响。
  useEffect(() => {
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files')
    const onWindowDragOver = (e) => { if (hasFiles(e)) e.preventDefault() }
    const onWindowDrop = (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragCounter.current = 0
      setIsDraggingFile(false)
    }
    window.addEventListener('dragover', onWindowDragOver)
    window.addEventListener('drop', onWindowDrop)
    return () => {
      window.removeEventListener('dragover', onWindowDragOver)
      window.removeEventListener('drop', onWindowDrop)
    }
  }, [])

  const isFileDrag = (e) => Array.from(e.dataTransfer?.types || []).includes('Files')

  return (
    <div
      className="chat-composer relative px-4 pb-3 pt-2 backdrop-blur-sm sm:px-6 sm:pb-4"
      onDragEnter={(e) => {
        if (!isFileDrag(e)) return
        e.preventDefault()
        dragCounter.current += 1
        setIsDraggingFile(true)
      }}
      onDragOver={(e) => {
        if (!isFileDrag(e)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
      }}
      onDragLeave={(e) => {
        if (!isFileDrag(e)) return
        dragCounter.current = Math.max(0, dragCounter.current - 1)
        if (dragCounter.current === 0) setIsDraggingFile(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        dragCounter.current = 0
        setIsDraggingFile(false)
        if (!e.dataTransfer?.files?.length) return
        onFileChange?.({ target: { files: e.dataTransfer.files, value: '' } })
      }}
    >
      {isDraggingFile && (
        <div className="absolute inset-2 z-20 rounded-card border-2 border-dashed border-accent bg-accent-soft/80 flex items-center justify-center pointer-events-none">
          <span className="inline-flex items-center gap-2 text-sm text-accent-ink font-medium">
            <Paperclip className="w-4 h-4" />
            {t('chatComposer.dropFiles')}
          </span>
        </div>
      )}
      <div ref={composerSurfaceRef} className="relative mx-auto w-full max-w-[780px]">
        {slashMenuOpen && (
          <SlashCommandMenu
            items={slashCommands}
            selectedIndex={safeSlashIndex}
            listRef={slashListRef}
            anchorRef={composerSurfaceRef}
            onDismiss={() => setSlashMenuDismissed(true)}
            onHighlight={setSlashSelectedIndex}
            onSelect={(entry) => {
              setSlashMenuDismissed(true)
              onSlashCommandSelect?.(entry)
            }}
          />
        )}
        {!slashMenuOpen && mention.mentionMenuOpen && (
          <MentionMenu
            items={mention.items}
            selectedIndex={mention.safeSelectedIndex}
            loading={mention.loading}
            listRef={mention.mentionListRef}
            anchorRef={composerSurfaceRef}
            onDismiss={mention.dismiss}
            onHighlight={mention.setSelectedIndex}
            onSelect={mention.selectItem}
          />
        )}
        <ComposerContextHeader
          onClearWorkspace={onClearWorkspace}
          onSelectWorkspace={onSelectWorkspace}
          recentWorkspaces={recentWorkspaces}
          selectedWorkspacePath={selectedWorkspacePath}
          showWorkspacePicker={showWorkspacePicker}
          t={t}
          workspaceBusy={workspaceBusy}
          workspaceError={workspaceError}
        />
        <div
          data-testid="chat-composer-surface"
          onClick={(event) => {
            if (event.defaultPrevented || event.target?.closest?.(COMPOSER_INTERACTIVE_SELECTOR)) return
            textareaRef.current?.focus()
          }}
          className="chat-composer-surface flex min-h-[108px] flex-col justify-between rounded-[22px] border bg-paper px-3.5 py-3"
        >
          {hasComments && <ComposerComments key={review.scope} review={review} t={t} />}
          <ComposerAttachments
            attachments={attachments}
            onClear={() => setAttachments(current => current.filter(item => !attachments.includes(item)))}
            onOpen={(attachment) => {
              const artifact = buildAttachmentPreviewArtifact(attachment)
              if (artifact) onOpenAttachment?.(artifact)
            }}
            onRemove={(id) => setAttachments((current) => current.filter((item) => item.id !== id))}
            t={t}
          />
          <div className="flex min-h-6 cursor-text items-start gap-2">
            {skillCommand.command && (
              <span
                data-testid="active-skill-command"
                className="mt-0.5 inline-flex h-6 shrink-0 items-center rounded-control bg-ink/5 px-2 font-mono text-xs font-medium text-ink-soft"
              >
                {skillCommand.command}
              </span>
            )}
            <textarea
              ref={textareaRef}
              value={skillCommand.command ? skillCommand.body : input}
              onChange={(e) => {
                markDraftEdited()
                setSlashMenuDismissed(false)
                setSlashSelectedIndex(0)
                const prefixOffset = skillCommand.command ? skillCommand.command.length + 1 : 0
                mention.onTextChanged((e.target.selectionStart ?? e.target.value.length) + prefixOffset)
                setInput(skillCommand.command ? `${skillCommand.command} ${e.target.value}` : e.target.value)

                // ★ #21: 自动撑高 textarea (1 ~ 8 行)
                const ta = e.target
                ta.style.height = 'auto'
                ta.style.height = Math.min(ta.scrollHeight, 24 * 8) + 'px'
              }}
              onClick={(e) => {
                const prefixOffset = skillCommand.command ? skillCommand.command.length + 1 : 0
                mention.syncCaret((e.target.selectionStart ?? e.target.value.length) + prefixOffset)
              }}
              onCompositionStart={() => { compositionRef.current = { ...initialComposerComposition(), active: true } }}
              onCompositionEnd={() => {
                compositionRef.current.active = false
                compositionRef.current.ended = true
              }}
              onKeyUp={(e) => releaseComposerKey(e, compositionRef.current)}
              onBlur={() => { compositionRef.current = initialComposerComposition() }}
              onKeyDown={(e) => {
                if (composerKeyIsComposing(e, compositionRef.current) || e.defaultPrevented) return
                // Shift+Enter is a line break even with suggestions open.
                if (e.key === 'Enter' && e.shiftKey) return
                if (slashMenuOpen) {
                  const action = resolveSlashMenuKey(e.key, safeSlashIndex, slashCommands.length)
                  if (action.handled) {
                    e.preventDefault()
                    if (action.selectedIndex !== undefined) setSlashSelectedIndex(action.selectedIndex)
                    if (action.dismiss) setSlashMenuDismissed(true)
                    if (action.completeIndex !== undefined) {
                      const entry = slashCommands[action.completeIndex]
                      if (entry?.name) setInput(`/${entry.name} `)
                    }
                    if (action.selectIndex !== undefined) onSlashCommandSelect?.(slashCommands[action.selectIndex])
                    return
                  }
                }
                if (mention.handleMentionKeyDown(e)) return
                if (skillCommand.command && !skillCommand.body && e.key === 'Backspace' && !e.nativeEvent?.isComposing) {
                  e.preventDefault()
                  setInput('')
                  return
                }
                // Esc interrupts a running turn, as in Claude Code. It pauses
                // rather than cancels, so the turn can still be continued.
                // An open approval is not an interruption: the reader is being
                // asked to decide, and Escape there belongs to the card. The
                // page-level pause hook is gated the same way.
                if (e.key === 'Escape' && isGenerating && !toolApprovalOpen && !e.nativeEvent?.isComposing
                  && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
                  e.preventDefault()
                  onPause?.()
                  return
                }
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (!e.repeat) requestSend()
                  return
                }
                if (handleKeyDown) handleKeyDown(e)
              }}
              onPaste={(e) => {
                const files = getClipboardFiles(e.clipboardData)
                if (!files.length) return
                e.preventDefault()
                onFileChange?.({ target: { files, value: '' } })
              }}
              placeholder={t(isGenerating ? 'chatComposer.placeholderRunning' : 'chatComposer.placeholder')}
              aria-label={t('chatComposer.placeholder')}
              role="combobox"
              aria-expanded={slashMenuOpen}
              aria-autocomplete="list"
              aria-controls={slashMenuOpen ? 'slash-command-menu' : undefined}
              aria-activedescendant={slashMenuOpen && slashCommands.length > 0 ? `slash-option-${safeSlashIndex}` : undefined}
              className="chat-composer-input w-full min-w-0 flex-1 cursor-text resize-none overflow-y-auto bg-transparent text-sm leading-6 text-ink outline-none placeholder:text-ink-soft max-h-48"
              rows={1}
            />
          </div>
          <ComposerActions
            approvalMode={approvalMode}
            contextPanelOpen={contextPanelOpen}
            contextUsage={contextUsage}
            hasDraftText={hasComments || Boolean(String(input || '').trim())}
            hasAttachments={Array.isArray(attachments) && attachments.length > 0}
            fileInputRef={fileInputRef}
            isGenerating={isGenerating}
            modelOptions={modelOptions}
            modelReadiness={modelReadiness}
            modelPickerOpen={modelPickerOpen}
            onPause={onPause}
            onApprovalModeChange={onApprovalModeChange}
            onCloseModelPicker={onCloseModelPicker}
            onFileChange={onFileChange}
            onManageModels={onManageModels}
            onModelChange={onModelChange}
            onModelRetry={onModelRetry}
            onOpenModelPicker={onOpenModelPicker}
            onSend={requestSend}
            sending={sending}
            onToggleContext={onToggleContext}
            sendBlockedReason={sending ? t('chatComposer.sending') : sendBlockedReason}
            sendDisabled={sendDisabled}
            selectedModel={selectedModel}
            effortPicker={effortPicker}
            selectedModelProviderId={selectedModelProviderId}
            t={t}
          />
        </div>
        {activeSendBlocker && (
          <p
            role="status"
            data-testid="composer-blocked-hint"
            className={`mt-1.5 flex items-center gap-1.5 px-2 text-xs ${attachmentState.failed ? 'text-danger' : 'text-ink-soft'}`}
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{activeSendBlocker}</span>
          </p>
        )}
      </div>
    </div>
  )
}
