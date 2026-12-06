import { Plus, SquarePen } from 'lucide-react'

/**
 * Refined new-chat iconography aligned with the sidebar's Lucide stroke system:
 * - `compose` (default): crisp square-pen for the primary "New chat" entry.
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
    <SquarePen
      data-new-chat-glyph="compose"
      strokeWidth={1.65}
      className={className}
      aria-hidden="true"
    />
  )
}
