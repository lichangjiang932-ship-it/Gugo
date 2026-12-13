import {
  attachVisionDescriptions,
  hasVisionAssistConfigured,
  replaceUnsupportedVisionContent,
} from './visionAssist.js'

export async function prepareToolLoopVision({
  messages = [],
  candidates = [],
  requiresVision = false,
  singlePhysicalAttempt = false,
  supportsVision = () => false,
  userId = null,
  env = process.env,
  fetchImpl = fetch,
  modelName = '',
  onAssistError = null,
} = {}) {
  const preparedMessages = Array.isArray(messages) ? messages : []
  const preparedCandidates = Array.isArray(candidates) ? candidates : []
  if (singlePhysicalAttempt === true) {
    const bound = preparedCandidates.slice(0, 1)
    const needsLocalFallback = requiresVision && bound[0] && !supportsVision(bound[0])
    return {
      candidates: bound,
      messages: needsLocalFallback
        ? replaceUnsupportedVisionContent({ messages: preparedMessages, modelName }).messages : preparedMessages,
    }
  }
  if (!requiresVision) return { messages: preparedMessages, candidates: preparedCandidates }

  const visionCandidates = preparedCandidates.filter(supportsVision)
  if (visionCandidates.length > 0) {
    return { messages: preparedMessages, candidates: visionCandidates }
  }

  if (hasVisionAssistConfigured({ userId, env })) {
    try {
      const assisted = await attachVisionDescriptions({ messages: preparedMessages, userId, env, fetchImpl })
      return { messages: assisted.messages, candidates: preparedCandidates }
    } catch (error) {
      onAssistError?.(error)
    }
  }

  return {
    messages: replaceUnsupportedVisionContent({ messages: preparedMessages, modelName }).messages,
    candidates: preparedCandidates,
  }
}
