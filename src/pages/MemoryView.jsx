import { useCallback, useEffect, useMemo, useState } from 'react'
import { BookOpen, Plus } from 'lucide-react'
import { projectWorkspaceKey } from '../../shared/projectWorkspaceKey.js'
import { useAppContext } from '../store/AppContext.jsx'
import AppLayout from '../components/AppLayout.jsx'
import ConfirmDialog from '../components/ui/ConfirmDialog.jsx'
import { useActiveAgent } from '../agents/activeAgentContext.js'
import { useT } from '../i18n/I18nProvider.jsx'
import { deleteMemoryApi, listMemoriesApi, upsertMemoryApi } from '../lib/memoryClient.js'
import MemoryEditor from './memory/MemoryEditor.jsx'
import { installSkillFromMemory } from '../lib/skillClient.js'
import MemoryFilters from './memory/MemoryFilters.jsx'
import MemoryList from './memory/MemoryList.jsx'

const TYPE_IDS = ['user', 'feedback', 'project', 'reference']
const emptyMemory = () => ({ id: '', type: 'user', title: '', body: '', pinned: false, agentId: null, frontmatter: {} })

export default function MemoryView() {
  const { lang, t } = useT()
  const { agents, activeAgentId } = useActiveAgent()
  const { state } = useAppContext()
  const types = TYPE_IDS.map(id => ({
    id, label: t(`memory.types.${id}.0`), hint: t(`memory.types.${id}.1`),
  }))
  const [memories, setMemories] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [filterType, setFilterType] = useState('all')
  const [projectFilter, setProjectFilter] = useState('all')
  const projects = useMemo(() => {
    const paths = new Map()
    for (const value of [state.draftWorkspacePath, ...state.sessions.map(session => session.workspacePath),
      ...memories.map(memory => memory.frontmatter?.workspace)]) {
      const key = projectWorkspaceKey(value)
      if (key && !paths.has(key)) paths.set(key, value)
    }
    return paths
  }, [memories, state.draftWorkspacePath, state.sessions])
  const [filterAgent, setFilterAgent] = useState('all')
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState(null)
  const [skillInstalling, setSkillInstalling] = useState(false)
  const [skillInstallError, setSkillInstallError] = useState('')
  const [saving, setSaving] = useState(false)
  const [pendingDeleteId, setPendingDeleteId] = useState(null)
  const [deleting, setDeleting] = useState(false)
  const agentNameById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent.name])), [agents])
  const reload = useCallback(async () => {
    setLoading(true); setError('')
    try { setMemories((await listMemoriesApi()).memories || []) } catch (caught) { setError(caught.message || t('memory.loadFailed')) } finally { setLoading(false) }
  }, [t])
  useEffect(() => { const timer = window.setTimeout(reload, 0); return () => window.clearTimeout(timer) }, [reload])
  const filtered = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase()
    return memories.filter((memory) => {
      if (filterType !== 'all' && memory.type !== filterType) return false
      const scope = projectWorkspaceKey(memory.frontmatter?.workspace)
      if (projectFilter !== 'all' && scope !== projectFilter) return false
      if (filterAgent === '__global__' && memory.agentId) return false
      if (!['all', '__global__'].includes(filterAgent) && memory.agentId !== filterAgent) return false
      return !normalizedQuery || memory.title.toLowerCase().includes(normalizedQuery) || memory.body.toLowerCase().includes(normalizedQuery)
        || String(memory.frontmatter?.workspace || '').toLowerCase().includes(normalizedQuery)
    })
  }, [filterAgent, filterType, memories, query, projectFilter])
  const handleNew = () => setEditing({
    ...emptyMemory(),
    type: filterType === 'all' ? 'user' : filterType,
    agentId: !['all', '__global__'].includes(filterAgent) ? filterAgent : null,
    ...(projects.has(projectFilter) ? { type: 'project', frontmatter: { workspace: projects.get(projectFilter) } } : {}),
  })

  // Installing a proposed skill is the reader's decision, so it is a button here
  // rather than something the abstraction run does on its own.
  const handleInstallSkill = async (memory) => {
    if (!memory?.id) return
    setSkillInstalling(true)
    setSkillInstallError('')
    try {
      const result = await installSkillFromMemory(memory.id, { locale: lang })
      setEditing({
        ...memory,
        frontmatter: { ...(memory.frontmatter || {}), installedSkillId: result.skillId },
      })
      await reload()
    } catch (caught) {
      setSkillInstallError(caught?.message || String(caught))
    } finally {
      setSkillInstalling(false)
    }
  }
  const handleSave = async () => {
    if (!editing) return
    setSaving(true)
    try { await upsertMemoryApi({ ...editing, id: editing.id || undefined, pinned: !!editing.pinned, agentId: editing.agentId || null, frontmatter: editing.frontmatter || {} }); setEditing(null); await reload() } catch (caught) { setError(caught.message || t('memory.saveFailed')) } finally { setSaving(false) }
  }
  const handleDelete = (id) => {
    if (!id) return
    setPendingDeleteId(id)
  }
  const confirmDelete = async () => {
    const id = pendingDeleteId
    if (!id) return
    setDeleting(true)
    try { await deleteMemoryApi(id); if (editing?.id === id) setEditing(null); setPendingDeleteId(null); await reload() } catch (caught) { setError(caught.message || t('memory.deleteFailed')) } finally { setDeleting(false) }
  }
  return (
    <AppLayout className="flex h-screen overflow-hidden bg-paper" mainAs="main" mainClassName="memory-main flex min-w-0 flex-1 flex-col" mainProps={{ 'data-editing': Boolean(editing) }}>
        <div className="flex items-center gap-3 border-b border-ink/10 px-6 py-4">
          <span className="rounded-xl bg-accent/10 p-2.5 text-accent-ink"><BookOpen size={20} aria-hidden="true" /></span>
          <div className="flex-1">
            <div className="text-base font-semibold text-ink">{t('memory.title')}</div>
            <div className="text-xs text-ink-fade">{t('memory.subtitle')}</div>
          </div>
          <button type="button" onClick={handleNew} className="btn-primary gap-1.5">
            <Plus className="h-3.5 w-3.5" />
            {t('memory.add')}
          </button>
        </div>
        <MemoryFilters projects={projects} projectFilter={projectFilter} onProjectChange={setProjectFilter} agents={agents} filterAgent={filterAgent} filterType={filterType} onAgentChange={setFilterAgent} onQueryChange={setQuery} onTypeChange={setFilterType} query={query} t={t} types={types} />
        <div className="flex min-h-0 flex-1">
          <MemoryList agentNameById={agentNameById} editingId={editing?.id} error={error} items={filtered} loading={loading} onEdit={setEditing} t={t} />
          <div className="memory-detail min-w-0 flex-1 overflow-auto">
            <MemoryEditor projects={projects} activeAgentId={activeAgentId} agents={agents} editing={editing} onChange={setEditing} onClose={() => setEditing(null)} onDelete={handleDelete} onInstallSkill={handleInstallSkill} onSave={handleSave} saving={saving} skillInstallError={skillInstallError} skillInstalling={skillInstalling} t={t} types={types} />
          </div>
        </div>
        <ConfirmDialog
          open={!!pendingDeleteId}
          title={t('memory.confirmDelete')}
          confirmLabel={t('common.delete')}
          busy={deleting}
          onConfirm={confirmDelete}
          onCancel={() => setPendingDeleteId(null)}
        />
    </AppLayout>
  )
}
