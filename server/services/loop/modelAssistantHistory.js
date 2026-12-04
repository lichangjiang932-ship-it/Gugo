import { cloneProviderReplay, geminiReplayParts } from '../../adapters/providerReplayState.js'

/** Keep signed model history distinct from a host-composed/display-safe answer. */
export function modelAssistantHistoryMessage(content, response, extra = {}) {
  const providerReplay = cloneProviderReplay(response?.providerReplay)
  const reasoning = typeof response?.reasoning === 'string' ? response.reasoning : ''
  const message = {
    role: 'assistant',
    content: providerReplay ? String(response.content ?? '') : content,
    ...extra,
    ...(providerReplay ? { providerReplay } : {}),
    ...(!providerReplay && reasoning.trim() ? { reasoning_content: reasoning } : {}),
  }
  if (providerReplay) geminiReplayParts(message, providerReplay)
  return message
}
