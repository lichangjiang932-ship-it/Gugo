import { Plus } from 'lucide-react'

/** Plain plus for new chat, with a stroke matched to each placement. */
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
    <Plus
      data-new-chat-glyph="compose"
      strokeWidth={1.65}
      className={className}
      aria-hidden="true"
    />
  )
}
