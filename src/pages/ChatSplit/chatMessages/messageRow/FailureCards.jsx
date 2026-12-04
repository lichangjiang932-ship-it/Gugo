import { useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { stripChoices } from '../../../../lib/choices.js'
import { getVisibleModelErrorMessage } from '../../../../lib/chatFlowGuards.js'
import { modelRequestFailureCopy } from '../../../../lib/modelRequestDiagnostics.js'
import {
  getModelRequestRecoveryApi,
  resolveModelRequestRecoveryApi,
} from '../../../../lib/modelRequestRecoveryClient.js'

function FailureLine({ action, className = '', detail, testId, title }) {
  return (
    <section
      className={`flex items-start gap-2 border-l-2 border-l-warning/55 py-1.5 pl-3 text-ui text-ink ${className}`}
      data-testid={testId}
      role="alert"
    >
      <AlertTriangle className="mt-1 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1 leading-5">
        <strong className="font-semibold">{title}</strong>
        {detail ? <span className="ml-1 text-ink-soft">{detail}</span> : null}
        {action}
      </div>
    </section>
  )
}

const actionClass = 'ml-2 inline-flex font-medium text-accent-ink underline-offset-4 hover:underline focus-visible:underline'
const inlineContinueClass = 'inline-flex items-center rounded-control border border-accent/35 bg-accent/10 px-2.5 py-0.5 text-xs font-medium text-accent-ink transition-colors hover:bg-accent/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/45 disabled:cursor-not-allowed disabled:opacity-50'

export function SideEffectRecoveryCard({
  modelRequest = false,
  msg,
  sessionId = '',
  onModelRequestResumed = null,
  loadModelRequestRecovery = getModelRequestRecoveryApi,
  resolveModelRequestRecovery = resolveModelRequestRecoveryApi,
  t,
}) {
  const [resuming, setResuming] = useState(false)
  const [resumeError, setResumeError] = useState('')
  const modelCopy = modelRequest ? modelRequestFailureCopy(msg?.meta?.serverFailure, t) : null
  const turnId = String(msg?.meta?.serverTurnId || '')
  const expectedModelRequestId = String(msg?.meta?.serverRecoveryModelRequestId || '')
  const recoveryQuery = new URLSearchParams({
    tab: 'recovery',
    turnId,
    modelRequestId: expectedModelRequestId,
  })
  const canContinueInline = Boolean(
    modelRequest && sessionId && turnId && typeof onModelRequestResumed === 'function',
  )

  const handleContinueInline = async () => {
    if (!canContinueInline || resuming) return
    setResuming(true)
    setResumeError('')
    try {
      const recovery = await loadModelRequestRecovery({ sessionId, turnId })
      if (!recovery || (expectedModelRequestId && recovery.modelRequestId !== expectedModelRequestId)) {
        throw new Error('recovery_mismatch')
      }
      if (recovery.status !== 'resolved_pending_resume') {
        await resolveModelRequestRecovery({
          sessionId,
          turnId,
          recovery,
          resolution: 'not_sent',
          verificationConfirmed: true,
          confirmModelRequestId: recovery.modelRequestId,
          note: 'User confirmed inline continuation after interrupted model response',
        })
      }
      const resumed = onModelRequestResumed({
        sessionId,
        turnId,
        code: String(msg?.meta?.serverFailure?.code || 'MODEL_REQUEST_OUTCOME_UNKNOWN'),
        manualRetryable: true,
        retryRecovery: true,
      })
      if (resumed === false) setResumeError(t('chatMessages.continueModelRequestFailed'))
    } catch {
      setResumeError(t('chatMessages.continueModelRequestFailed'))
    } finally {
      setResuming(false)
    }
  }

  if (modelRequest) {
    return (
      <div
        className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-danger"
        data-testid="model-request-recovery-blocked"
        role="alert"
      >
        <span>{modelCopy?.reason || t('chatMessages.modelRequestUnknownBody')}</span>
        {canContinueInline ? (
          <button
            type="button"
            className={inlineContinueClass}
            data-testid="inline-model-request-continue"
            disabled={resuming}
            onClick={() => void handleContinueInline()}
          >
            {resuming ? t('chatMessages.continuingModelRequest') : t('chatMessages.continueModelRequest')}
          </button>
        ) : null}
        <a
          className="text-xs text-ink-fade underline-offset-4 hover:text-ink-soft hover:underline"
          href={`#/settings?${recoveryQuery}`}
        >
          {t(canContinueInline ? 'chatMessages.modelRequestRecoveryDetails' : 'chatMessages.openModelRequestRecovery')}
        </a>
        {resumeError ? <p className="w-full text-xs text-danger">{resumeError}</p> : null}
      </div>
    )
  }

  return <FailureLine
    className="mt-3"
    testId="side-effect-recovery-blocked"
    title={t('chatMessages.sideEffectUnknownTitle')}
    detail={t('chatMessages.sideEffectUnknownBody')}
    action={(
      <a className={actionClass} href="#/settings?tab=recovery">
        {t('chatMessages.openSideEffectRecovery')}
      </a>
    )}
  />
}

export function ModelSetupFailureCard({ msg, onManageModels, t }) {
  const actionCopy = String(t('errors.modelConfigurationAction') || '').trim()
  const content = String(stripChoices(msg.content) || '').trim()
  const title = String(t('errors.modelConfigurationFailure') || '').trim()
  const fallbackDetail = String(getVisibleModelErrorMessage(msg, t) || '').trim()
  const rawDetail = content || fallbackDetail
  const detail = actionCopy ? rawDetail.replace(actionCopy, '').trim() : rawDetail
  return <FailureLine
    testId="model-setup-error-card"
    title={title}
    detail={detail && detail !== title ? detail : ''}
    action={(
      <button
        type="button"
        className={actionClass}
        data-testid="open-model-settings"
        onClick={onManageModels}
      >
        {t('modelProviders.manage')}
      </button>
    )}
  />
}

export function RuntimeRecoveryCard({ msg, t }) {
  return <FailureLine
    testId="runtime-recovery-error-card"
    title={t('errors.runtimeAttentionRequired')}
    detail={getVisibleModelErrorMessage(msg, t)}
    action={(
      <a
        className={actionClass}
        data-testid="open-runtime-diagnostics"
        href="#/settings?tab=about"
      >
        {t('errors.openRuntimeDiagnostics')}
      </a>
    )}
  />
}
