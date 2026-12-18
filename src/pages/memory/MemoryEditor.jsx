import { Brain, FolderOpen, Pin, Save, Trash2, Users, X } from 'lucide-react'
import { projectWorkspaceKey } from '../../../shared/projectWorkspaceKey.js'

export default function MemoryEditor({
  activeAgentId,
  projects = new Map(),
  agents,
  editing,
  onChange,
  onClose,
  onDelete,
  onInstallSkill,
  onSave,
  saving,
  skillInstallError = '',
  skillInstalling = false,
  t,
  types,
}) {
  if (!editing) return <div className="flex h-full items-center justify-center text-sm text-ink-fade">{t('memory.selectHint')}</div>
  const update = (patch) => onChange({ ...editing, ...patch })
  const workspace = editing.frontmatter?.workspace
  const scope = projectWorkspaceKey(workspace)
  const bindProject = key => {
    const frontmatter = { ...editing.frontmatter }
    if (projects.has(key)) frontmatter.workspace = projects.get(key)
    else delete frontmatter.workspace
    update({ frontmatter })
  }
  return <div className="mx-auto max-w-[720px] space-y-4 px-4 py-5 sm:px-7">
    <div className="flex items-center justify-between"><div className="text-sm font-semibold text-ink">{editing.id ? t('memory.editTitle') : t('memory.newTitle')}</div><button type="button" onClick={onClose} className="text-ink-fade hover:text-ink" title={t('memory.close')}><X className="h-4 w-4" /></button></div>
    {editing.frontmatter?.proposal === 'skill' && (
      // A skill the experience pipeline proposed. Installing it is the reader's
      // decision — the same rule that keeps a model from granting itself a
      // capability anywhere else in this app.
      <div className="flex flex-wrap items-center gap-2 rounded-md border border-accent/30 bg-accent/5 px-3 py-2" data-testid="memory-skill-proposal">
        <Brain className="h-3.5 w-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
        <span className="min-w-0 flex-1 text-xs text-ink-soft">{t('memory.skillProposalHint')}</span>
        {editing.frontmatter.installedSkillId
          ? <span className="text-xs text-success" data-testid="memory-skill-installed">{t('memory.skillInstalled', { id: editing.frontmatter.installedSkillId })}</span>
          : <button
              type="button"
              onClick={() => onInstallSkill?.(editing)}
              disabled={skillInstalling || saving || !editing.id}
              data-testid="memory-skill-install"
              className="flex h-7 items-center gap-1 rounded-md bg-accent px-3 text-xs text-accent-contrast hover:bg-accent/90 disabled:opacity-50"
            >
              <Brain className="h-3 w-3" aria-hidden="true" />
              {t(skillInstalling ? 'memory.skillInstalling' : 'memory.skillInstall')}
            </button>}
      </div>
    )}
    {skillInstallError && (
      <p role="alert" data-testid="memory-skill-error" className="text-xs text-danger">
        {t('memory.skillInstallFailed', { reason: skillInstallError })}
      </p>
    )}
    <div><label className="mb-1.5 block text-xs text-ink-fade">{t('memory.type')}</label><div className="flex flex-wrap gap-1.5">{types.map((type) => <button key={type.id} type="button" aria-pressed={editing.type === type.id} onClick={() => update({ type: type.id })} className={`rounded-md border px-3 py-1 text-xs transition-colors ${editing.type === type.id ? 'border-accent bg-accent text-accent-contrast' : 'border-ink/15 bg-paper-2 text-ink-soft hover:border-accent/50'}`} title={type.hint}>{type.label}</button>)}</div></div>
    {(editing.type === 'project' || workspace) && (
      <label className="block rounded-xl border border-ink/10 bg-ink/[0.02] p-3 text-xs">
        <span className="flex items-center gap-1.5 font-medium"><FolderOpen size={14} className="text-accent-ink" aria-hidden="true" />{t('memory.workspace')}</span>
        <select className="input my-2 block truncate text-xs" value={scope ?? 'invalid'} aria-label={t('memory.workspace')}
          data-testid="memory-workspace" onChange={event => bindProject(event.target.value)}>
          <option value="">{t('memory.unbound')}</option>
          {workspace && !projects.has(scope) && <option value={scope ?? 'invalid'}>{String(workspace)}</option>}
          {Array.from(projects, ([key, path]) => <option key={key} value={key}>{path}</option>)}
        </select>
        <span className="text-ink-soft">{t(workspace ? 'memory.workspaceHint' : 'memory.unboundHint')}</span>
      </label>
    )}
    <Field label={t('memory.titleLabel')}><input aria-label={t('memory.titleLabel')} value={editing.title} onChange={(event) => update({ title: event.target.value })} placeholder={t('memory.titlePlaceholder')} className="h-9 w-full rounded-md border border-ink/15 bg-paper-2 px-3 text-sm outline-none focus:border-focus" /></Field>
    <Field label={t('memory.bodyLabel')}><textarea aria-label={t('memory.bodyLabel')} value={editing.body} onChange={(event) => update({ body: event.target.value })} rows={6} placeholder={t('memory.bodyPlaceholder')} className="w-full rounded-md border border-ink/15 bg-paper-2 px-3 py-2 font-mono text-sm outline-none focus:border-focus" /><div className="mt-1 text-[0.625rem] text-ink-fade">{t('memory.linkHint')}</div></Field>
    <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-soft"><input type="checkbox" checked={!!editing.pinned} onChange={(event) => update({ pinned: event.target.checked })} /><Pin className="h-3.5 w-3.5" />{t('memory.pinned')}</label>
    <Field label={<span className="flex items-center gap-1"><Users className="h-3 w-3" />{t('memory.bindAgent')}</span>}><select aria-label={t('memory.bindAgent')} value={editing.agentId || ''} onChange={(event) => update({ agentId: event.target.value || null })} className="h-8 w-full rounded-md border border-ink/15 bg-paper-2 px-2 text-xs outline-none focus:border-focus"><option value="">{t('memory.globalAgent')}</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}{agent.id === activeAgentId ? t('memory.current') : ''}</option>)}</select><div className="mt-1 text-[0.625rem] text-ink-fade">{t('memory.agentHint')}</div></Field>
    <div className="sticky bottom-0 flex items-center gap-2 border-t border-ink/10 bg-paper py-3"><button type="button" onClick={onSave} disabled={saving || !editing.title.trim() || !editing.body.trim()} className="flex h-8 items-center gap-1 rounded-md bg-accent px-4 text-xs text-accent-contrast hover:bg-accent/90 disabled:opacity-50"><Save className="h-3.5 w-3.5" />{saving ? t('memory.saving') : t('memory.save')}</button>{editing.id && <button type="button" onClick={() => onDelete(editing.id)} className="flex h-8 items-center gap-1 rounded-md border border-danger/30 px-3 text-xs text-danger hover:bg-danger/5"><Trash2 className="h-3.5 w-3.5" />{t('memory.delete')}</button>}</div>
  </div>
}

function Field({ label, children }) { return <div><label className="mb-1.5 block text-xs text-ink-fade">{label}</label>{children}</div> }
