import { useId } from 'react'
import { useT } from '../../i18n/I18nProvider.jsx'
import Modal from '../Modal.jsx'
import ActionButton from './ActionButton.jsx'

export default function ConfirmDialog({
  open,
  title,
  description = '',
  confirmLabel = '',
  cancelLabel = '',
  variant = 'danger',
  busy = false,
  onConfirm,
  onCancel,
  portalTarget = null,
  dataModalLayer = undefined,
  testId = 'confirm-dialog',
}) {
  const { t } = useT()
  const titleId = useId()
  if (!open) return null

  return (
    <Modal
      open={open}
      onClose={() => { if (!busy) onCancel?.() }}
      closeOnBackdrop={!busy}
      ariaLabelledby={titleId}
      portalTarget={portalTarget}
      dataModalLayer={dataModalLayer}
      testId={testId}
      className="flex w-[400px] max-w-[90vw] flex-col gap-3 p-5"
    >
      <div id={titleId} className="text-base font-semibold text-ink">
        {title}
      </div>
      {description && <p className="text-xs leading-relaxed text-ink-soft">{description}</p>}
      <div className="flex justify-end gap-2 pt-1" aria-busy={busy || undefined}>
        <ActionButton
          data-testid="confirm-dialog-cancel"
          disabled={busy}
          onClick={() => onCancel?.()}
        >
          {cancelLabel || t('common.cancel')}
        </ActionButton>
        <ActionButton
          data-testid="confirm-dialog-confirm"
          busy={busy}
          variant={variant}
          onClick={() => onConfirm?.()}
        >
          {confirmLabel || t('common.confirm')}
        </ActionButton>
      </div>
    </Modal>
  )
}
