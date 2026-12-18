import { useRef, useState } from 'react'
import { ChevronDown, ListTree } from 'lucide-react'

// Resolve nodes inside this response at interaction time, not by matching
// strings in Markdown fences or globally unique IDs in a virtualized list.
function sections(element) {
  return [...(element?.parentElement?.querySelectorAll(':scope > .chat-markdown > :is(h1,h2,h3)') || [])].slice(0, 64)
}

export default function AnswerNavigator({ t }) {
  const ref = useRef(null)
  const [titles, setTitles] = useState([])
  function select(index) {
    const target = sections(ref.current)[index]
    if (!target) return
    ref.current.open = false
    target.tabIndex = -1
    target.focus({ preventScroll:true })
    target.scrollIntoView?.({ block:'start', behavior:'instant' })
  }
  return <details className="answer-outline" ref={ref} data-testid="answer-outline"
    onToggle={event => {
      if (event.currentTarget.open) setTitles(sections(event.currentTarget).map(node => node.textContent.trim().slice(0,140)))
    }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || !ref.current.open) return
      event.stopPropagation()
      ref.current.open = false
      ref.current.querySelector('summary').focus()
    }}>
    <summary><ListTree size={15} aria-hidden="true" />{t('chatMessages.answerOutline')}<ChevronDown size={14} aria-hidden="true" /></summary>
    {titles.map((title,index) => <button type="button" key={index} onClick={() => select(index)}>
      <span>{String(index+1).padStart(2,'0')}</span><span className="truncate">{title || '#' + (index+1)}</span>
    </button>)}
  </details>
}
