import { resolveDeliveryArtifacts } from '../../../lib/artifactReferences.js'
import { buildAttachmentPreviewArtifact } from '../../../lib/attachmentPreview.js'
import {
  buildRetainedLocalFileReferences,
  buildVerifiedLocalFileReferences,
} from '../../../lib/localFileReferences.js'
import {
  currentDeliveryReferences, messageScopeMatchesIndex, normalizeTrustedSessionScope,
} from '../../../lib/trustedSessionFileIndex.js'

function collectAttachmentArtifacts(attachments, { messageId = '', current = false } = {}) {
  return (Array.isArray(attachments) ? attachments : [])
    .map((attachment) => buildAttachmentPreviewArtifact(attachment, { messageId }))
    .filter(Boolean)
    .map((artifact, index) => ({
      ...artifact.directFile,
      id: artifact.directFile.id || `${messageId || 'current'}-${index}-${artifact.directFile.url}`,
      messageId,
      userAttachment: true,
      currentAttachment: current,
    }))
}

export function collectArtifacts(messages, currentAttachments = [], options = {}) {
  const scope = normalizeTrustedSessionScope(options)
  const scoped = options.ownerScope === undefined ? messages
    : messages.map(msg => scope && messageScopeMatchesIndex(msg, scope) ? msg : null)
  const messageArtifacts = scoped.flatMap((message, index) => {
    if (message?.role === 'user') {
      if (options.outputsOnly) return []
      return collectAttachmentArtifacts(message.attachments, { messageId: message.id || String(index) })
    }
    if (message?.role !== 'assistant') return []
    const suspended = message?.meta?.interrupted === true || message?.meta?.paused === true
    const canPresentLocalFiles = message?.meta?.streaming !== true
      || suspended
      || message?.meta?.failed === true
    if (!canPresentLocalFiles) return []
    const deliveryArtifacts = message?.meta?.failed || suspended || message?.meta?.streaming
      ? []
      : resolveDeliveryArtifacts(message?.meta)
    const verifiedLocalFiles = buildVerifiedLocalFileReferences({
      toolCalls: message?.meta?.toolCalls,
      verifiedLocalFiles: message?.meta?.verifiedLocalFiles,
      messageId: message?.id,
      turnId: message?.meta?.serverTurnId,
    }).map((reference) => ({
      ...reference,
      ...(reference.previewArtifact?.directFile || {}),
      id: reference.id,
      messageId: message.id,
      verifiedLocalFile: true,
    }))
    const retainedLocalFiles = buildRetainedLocalFileReferences({
      toolCalls: message?.meta?.toolCalls,
      retainedLocalFiles: message?.meta?.retainedLocalFiles,
      messageId: message?.id,
      turnId: message?.meta?.serverTurnId,
    }).map((reference) => ({
      ...reference,
      ...(reference.previewArtifact?.directFile || {}),
      id: reference.id,
      messageId: message.id,
      retainedLocalFile: true,
      verificationPending: true,
    }))
    const managedArtifacts = deliveryArtifacts
      .filter((artifact) => artifact?.url)
      .map((artifact) => ({
        ...artifact,
        id: artifact.id || `${message.id || index}-${artifact.url}`,
        messageId: message.id,
      }))
    return [...managedArtifacts, ...retainedLocalFiles, ...verifiedLocalFiles].map(file => ({
      ...file, userAttachment: false, sourceMessageIndex: index, sourceTurnId: message.meta?.serverTurnId,
    }))
  }).reverse()
  const newestFirst = [
    ...collectAttachmentArtifacts(currentAttachments, { current: true }).reverse(),
    ...messageArtifacts,
  ]
  const live = new Set(currentDeliveryReferences(scoped, messageArtifacts.filter(file => !file.userAttachment)))
  const seenAttachments = new Set()
  return newestFirst.filter((artifact) => {
    if (artifact?.userAttachment === true) {
      const identity = String(artifact.id || artifact.url || '')
      if (!identity || seenAttachments.has(identity)) return false
      seenAttachments.add(identity)
      return true
    }
    return live.has(artifact)
  })
}
