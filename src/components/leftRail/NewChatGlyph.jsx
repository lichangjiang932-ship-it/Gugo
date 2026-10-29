/** One restrained conversation-plus glyph shared by every core new-chat entry. */
export default function NewChatGlyph({ className = '' }) {
  return (
    <svg
      viewBox="0 0 24 24"
      data-new-chat-glyph="message-plus"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M7 4h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H9l-5 3V7a3 3 0 0 1 3-3Z" />
      <path d="M9 10.5h6M12 7.5v6" />
    </svg>
  )
}
