import { FileText, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import PopoverPortal from '../../../components/ui/PopoverPortal.jsx'
import { isCompositionEvent } from '../../../lib/compositionEvent.js'
import {
  BUILTIN_DOCUMENT_PRESETS,
  deleteCustomDocumentPreset,
  loadCustomDocumentPresets,
  saveCustomDocumentPreset,
} from '../../../lib/documentPresets.js'

export default function DocumentPresetPopover({
  disabled = false,
  onSelectPreset,
  t,
}) {
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftPrompt, setDraftPrompt] = useState('')
  const [customPresets, setCustomPresets] = useState(() => loadCustomDocumentPresets())
  const containerRef = useRef(null)
  const triggerRef = useRef(null)
  const panelRef = useRef(null)
  const panelId = useId()

  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    setCreating(false)
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event) => {
      if (!containerRef.current?.contains(event.target) && !panelRef.current?.contains(event.target)) {
        close()
      }
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !isCompositionEvent(event)) {
        event.preventDefault()
        event.stopPropagation()
        close(true)
      }
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [close, open])

  const handleApply = (promptText) => {
    onSelectPreset?.(promptText)
    close(false)
  }

  const handleCreateSubmit = (event) => {
    event.preventDefault()
    const cleanTitle = draftTitle.trim()
    const cleanPrompt = draftPrompt.trim()
    if (!cleanTitle || !cleanPrompt) return
    const updated = saveCustomDocumentPreset({ title: cleanTitle, prompt: cleanPrompt })
    setCustomPresets(updated)
    setDraftTitle('')
    setDraftPrompt('')
    setCreating(false)
  }

  const handleDelete = (event, id) => {
    event.stopPropagation()
    setCustomPresets(deleteCustomDocumentPreset(id))
  }

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        ref={triggerRef}
        disabled={disabled}
        data-testid="document-presets-toggle"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((prev) => !prev)}
        title={t('chatComposer.docPresetsTitle')}
        className={`chat-composer-action-button inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors disabled:opacity-50 ${
          open ? 'bg-paper-2 text-ink' : 'text-ink-fade hover:bg-ink/[0.045] hover:text-ink'
        }`}
      >
        <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="hidden sm:inline">{t('chatComposer.docPresetsButton')}</span>
      </button>

      {open && (
        <PopoverPortal
          anchorRef={triggerRef}
          ref={panelRef}
          align="start"
          preferredSide="top"
          maxWidth={360}
          heightLimit={480}
          onDismiss={close}
        >
          <div
            id={panelId}
            role="dialog"
            aria-label={t('chatComposer.docPresetsTitle')}
            data-testid="document-presets-popover"
            className="flex w-[340px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-ink/12 bg-paper shadow-lg"
            style={{ maxHeight: 'inherit' }}
          >
            <div className="flex items-start justify-between gap-2 border-b border-ink/10 px-3.5 py-2.5">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-ink">{t('chatComposer.docPresetsTitle')}</p>
                <p className="mt-0.5 text-xs leading-snug text-ink-fade">{t('chatComposer.docPresetsSubtitle')}</p>
              </div>
              <button
                type="button"
                data-testid="document-presets-new-toggle"
                onClick={() => setCreating((prev) => !prev)}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-ink/12 bg-paper-2 px-2 py-1 text-xs font-medium text-ink-soft transition-colors hover:border-ink/25 hover:text-ink"
              >
                <Plus className="h-3 w-3" aria-hidden="true" />
                <span>{t('chatComposer.docPresetsNewToggle')}</span>
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-2.5">
              {creating && (
                <form
                  onSubmit={handleCreateSubmit}
                  data-testid="document-preset-create-form"
                  className="space-y-2 rounded-lg border border-ink/12 bg-paper-2/60 p-2.5"
                >
                  <input
                    type="text"
                    value={draftTitle}
                    onChange={(event) => setDraftTitle(event.target.value)}
                    placeholder={t('chatComposer.docPresetsTitlePlaceholder')}
                    data-testid="document-preset-title-input"
                    className="w-full rounded-md border border-ink/12 bg-paper px-2.5 py-1.5 text-xs text-ink outline-none focus:border-ink/35"
                    maxLength={80}
                  />
                  <textarea
                    rows={3}
                    value={draftPrompt}
                    onChange={(event) => setDraftPrompt(event.target.value)}
                    placeholder={t('chatComposer.docPresetsBodyPlaceholder')}
                    data-testid="document-preset-body-input"
                    className="w-full resize-none rounded-md border border-ink/12 bg-paper px-2.5 py-1.5 text-xs leading-relaxed text-ink outline-none focus:border-ink/35"
                    maxLength={4000}
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setCreating(false)}
                      className="rounded-md px-2.5 py-1 text-xs text-ink-fade hover:bg-ink/[0.05] hover:text-ink"
                    >
                      {t('chatComposer.docPresetsCancel')}
                    </button>
                    <button
                      type="submit"
                      disabled={!draftTitle.trim() || !draftPrompt.trim()}
                      data-testid="document-preset-save"
                      className="rounded-md bg-ink px-2.5 py-1 text-xs font-medium text-paper transition-opacity disabled:opacity-40"
                    >
                      {t('chatComposer.docPresetsSave')}
                    </button>
                  </div>
                </form>
              )}

              <div>
                <p className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wider text-ink-fade">
                  {t('chatComposer.docPresetsBuiltinSection')}
                </p>
                <div className="space-y-1">
                  {BUILTIN_DOCUMENT_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      data-testid={`document-preset-item-${preset.id}`}
                      onClick={() => handleApply(t(preset.promptKey))}
                      className="flex w-full items-start gap-2 rounded-lg border border-transparent px-2.5 py-2 text-left transition-colors hover:border-ink/10 hover:bg-paper-2"
                    >
                      <span className="mt-0.5 shrink-0 rounded bg-ink/[0.06] px-1.5 py-0.5 font-mono text-xs font-semibold text-ink-soft">
                        {t(preset.badgeKey)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs font-medium text-ink">{t(preset.titleKey)}</span>
                        <span className="mt-0.5 block text-xs leading-snug text-ink-fade">
                          {t(preset.summaryKey)}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wider text-ink-fade">
                  {t('chatComposer.docPresetsCustomSection')}
                </p>
                {customPresets.length === 0 ? (
                  <p className="px-2 py-1.5 text-xs text-ink-fade">{t('chatComposer.docPresetsEmptyCustom')}</p>
                ) : (
                  <div className="space-y-1">
                    {customPresets.map((preset) => (
                      <div
                        key={preset.id}
                        className="group flex items-start gap-1.5 rounded-lg border border-transparent px-2.5 py-2 transition-colors hover:border-ink/10 hover:bg-paper-2"
                      >
                        <button
                          type="button"
                          onClick={() => handleApply(preset.prompt)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <span className="block truncate text-xs font-medium text-ink">{preset.title}</span>
                          <span className="mt-0.5 line-clamp-2 block text-xs leading-snug text-ink-fade">
                            {preset.prompt}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={(event) => handleDelete(event, preset.id)}
                          aria-label={t('chatComposer.docPresetsDelete')}
                          title={t('chatComposer.docPresetsDelete')}
                          className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-fade opacity-70 transition-colors hover:bg-danger/10 hover:text-danger group-hover:opacity-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </PopoverPortal>
      )}
    </div>
  )
}
