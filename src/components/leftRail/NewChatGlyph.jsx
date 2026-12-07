import { MessageSquarePlus, Plus } from 'lucide-react'

/**
 * Refined new-chat iconography aligned with the sidebar's Lucide stroke system:
 * - `compose` (default): crisp message-bubble-plus for the primary "New chat" entry.
 * - `inline`: minimal plus for compact project/section quick-create actions.
 */
export default function NewChatGlyph({ className = '', variant = 'compose' }) {
  if (variant === 'inline') {
    return (
      <Plus
        data-new-chat-glyph="inline-plus"
        strokeWidth={1.75}
        className={className}
        aria-hidden="true"
      />
    )
  }
  return (
    <MessageSquarePlus
      data-new-chat-glyph="compose"
      strokeWidth={1.7}
      className={className}
      aria-hidden="true"
    />
  )
}
