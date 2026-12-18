import { FolderOpen, Search, Users } from 'lucide-react'

export default function MemoryFilters({ projects, projectFilter, onProjectChange, agents, filterAgent, filterType, onAgentChange, onQueryChange, onTypeChange, query, t, types }) {
  return <div className="memory-filters flex flex-wrap items-center gap-3 border-b border-ink/10 px-6 py-3">
    <div className="flex flex-wrap items-center gap-0.5 rounded-xl bg-ink/[0.04] p-1 text-xs">
      <FilterChip active={filterType === 'all'} onClick={() => onTypeChange('all')}>{t('memory.all')}</FilterChip>
      {types.map((type) => <FilterChip key={type.id} active={filterType === type.id} onClick={() => onTypeChange(type.id)}>{type.label}</FilterChip>)}
    </div>
    <div className="flex items-center gap-1.5 text-xs"><Users className="h-3 w-3 text-ink-fade" /><select aria-label={t('memory.bindAgent')} value={filterAgent} onChange={(event) => onAgentChange(event.target.value)} className="h-7 rounded-md border border-ink/15 bg-paper-2 px-2 text-xs outline-none focus:border-focus"><option value="all">{t('memory.allAgents')}</option><option value="__global__">{t('memory.globalOnly')}</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{t('memory.agentOnly', { name: agent.name })}</option>)}</select></div>
    <label className="flex min-w-0 items-center gap-1.5 text-xs">
      <FolderOpen className="h-3.5 w-3.5 shrink-0 text-ink-fade" aria-hidden="true" />
      <select className="h-7 max-w-[210px] truncate rounded-md border border-ink/15 bg-paper-2 px-2" aria-label={t('memory.workspace')}
        value={projectFilter} onChange={event => onProjectChange(event.target.value)}>
        <option value="all">{t('memory.allProjects')}</option>
        <option value="">{t('memory.unbound')}</option>
        {Array.from(projects, ([key, path]) => <option key={key} value={key}>{path}</option>)}
      </select>
    </label>
    <div className="relative min-w-[150px] max-w-[280px] flex-1"><Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-fade" /><input aria-label={t('memory.search')} value={query} onChange={(event) => onQueryChange(event.target.value)} placeholder={t('memory.search')} className="h-8 w-full rounded-md border border-ink/15 bg-paper-2 pl-8 pr-3 text-xs outline-none focus:border-focus" /></div>
  </div>
}

function FilterChip({ active, onClick, children }) {
  return <button type="button" aria-pressed={active} onClick={onClick} className={`rounded-lg px-2.5 py-1.5 transition-colors ${active ? 'bg-paper font-medium text-accent-ink shadow-sm' : 'text-ink-soft hover:bg-paper-2'}`}>{children}</button>
}
