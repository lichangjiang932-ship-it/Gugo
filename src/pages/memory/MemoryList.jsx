import { FolderOpen, Pin, Users } from 'lucide-react'

export default function MemoryList({ agentNameById, editingId, error, items, loading, onEdit, t }) {
  return <div className="memory-list w-[330px] shrink-0 space-y-1 overflow-auto border-r border-ink/10 p-2">
    {loading && <div className="p-4 text-sm text-ink-fade">{t('memory.loading')}</div>}
    {error && <div className="p-4 text-sm text-danger">{error}</div>}
    {!loading && items.length === 0 && <div className="p-6 text-center text-sm text-ink-fade">{t('memory.empty')}</div>}
    {items.map((memory) => <button key={memory.id} type="button" onClick={() => onEdit(memory)} aria-pressed={editingId === memory.id} className={`block w-full rounded-xl px-3 py-3 text-left transition-colors ${editingId === memory.id ? 'bg-accent/[0.09] ring-1 ring-inset ring-accent/20' : 'hover:bg-ink/[0.035]'}`}>
      <div className="flex items-center gap-2"><span className="shrink-0 rounded-md bg-accent/10 px-1.5 py-0.5 text-xs text-accent-ink">{t(`memory.types.${memory.type}.0`)}</span>{memory.frontmatter?.proposal === 'skill' && <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[0.5625rem] text-accent-ink">{t('memory.skillProposalBadge')}</span>}{memory.pinned && <Pin className="h-3 w-3 text-accent-ink" />}{memory.agentId && <span className="inline-flex items-center gap-0.5 rounded bg-ink/5 px-1.5 py-0.5 text-[0.5625rem] text-ink-fade"><Users className="h-2.5 w-2.5" />{agentNameById.get(memory.agentId) || memory.agentId.slice(0, 6)}</span>}<span className="truncate text-sm font-medium text-ink">{memory.title}</span></div>
      {memory.frontmatter?.workspace && (
        <span className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-accent-ink">
          <FolderOpen size={13} className="shrink-0" aria-hidden="true" />
          <span className="truncate" title={String(memory.frontmatter.workspace)}>{String(memory.frontmatter.workspace)}</span>
        </span>
      )}
      <div className="mt-1.5 truncate text-xs leading-5 text-ink-soft">{(memory.body || '').split('\n')[0]}</div>
    </button>)}
  </div>
}
