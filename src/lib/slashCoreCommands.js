import { normalizeUiLanguage, SLASH_ACTION_COPY } from '../i18n/translations.js'

export const CORE_SLASH_COMMANDS = [
  'mcp', 'init', 'compact', 'feedback', 'continue', 'pet', 'new', 'status', 'goals', 'plan',
]

function localeCopy(lang) {
  return SLASH_ACTION_COPY[normalizeUiLanguage(lang)] || SLASH_ACTION_COPY.en
}

function localized(lang) {
  const local = localeCopy(lang)
  return {
    ...local,
    notices: { ...SLASH_ACTION_COPY.en.notices, ...(local.notices || {}) },
    prompts: { ...SLASH_ACTION_COPY.en.prompts, ...(local.prompts || {}) },
    statusPanel: { ...SLASH_ACTION_COPY.en.statusPanel, ...(local.statusPanel || {}) },
    mcpPanel: { ...SLASH_ACTION_COPY.en.mcpPanel, ...(local.mcpPanel || {}) },
    feedbackPanel: { ...SLASH_ACTION_COPY.en.feedbackPanel, ...(local.feedbackPanel || {}) },
    goalsPanel: { ...SLASH_ACTION_COPY.en.goalsPanel, ...(local.goalsPanel || {}) },
    continuePrefix: local.continuePrefix || SLASH_ACTION_COPY.en.continuePrefix,
    petGreeting: local.petGreeting || SLASH_ACTION_COPY.en.petGreeting,
  }
}

function textArg(args) {
  return typeof args === 'string' ? args.trim() : String(args?.text || '').trim()
}

function currentSession(ctx) {
  const state = ctx.getState?.() || ctx.state || {}
  return (state.sessions || []).find((session) => session.id === state.activeSessionId) || null
}

function command(name, copy, handler, extra = {}) {
  return { name, description: copy[name][1], handler, meta: { displayName: copy[name][0] }, ...extra }
}

function createId(ctx) {
  return ctx.createId?.() || globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function buildCoreSlashCommands(_t, lang = 'en') {
  const copy = localized(lang)
  const commands = [
    command('mcp', copy, async (_args, ctx = {}) => {
      ctx.openMcp?.()
      return ''
    }),
    command('init', copy, async (_args, ctx = {}) => {
      const started = await ctx.triggerSendFlow?.(copy.prompts.init)
      if (started === false) return copy.notices.initFailed
      return copy.notices.init
    }, { requiresModel: true }),
    command('compact', copy, async (args, ctx = {}) => {
      const session = currentSession(ctx)
      const instruction = textArg(args)
      const minMessages = instruction ? 2 : 9
      if (!session || (session.messages || []).length < minMessages) return copy.notices.compactEmpty
      if (typeof ctx.compactSession === 'function') {
        const result = await ctx.compactSession({
          sessionId: session.id,
          messages: session.messages,
          keepMessages: 6,
          semantic: true,
          ...(instruction ? { compactPrompt: instruction } : {}),
        })
        const messages = Array.isArray(result?.messages)
          ? result.messages
          : result?.outboundMessages
        if (result?.ok !== true || !Array.isArray(messages)) {
          throw new Error(result?.error || copy.notices.compactFailed)
        }
        ctx.dispatch?.({ type: 'COMPACT_SESSION', payload: { sessionId: session.id, messages } })
        return result.compacted === false ? copy.notices.compactEmpty : copy.notices.compact
      }
      ctx.dispatch?.({ type: 'COMPRESS_CURRENT_SESSION' })
      return copy.notices.compact
    }, { hint: '[focus]' }),
    command('feedback', copy, async (args, ctx = {}) => {
      const value = textArg(args)
      if (!value) {
        ctx.openFeedback?.()
        return ''
      }
      const saved = await ctx.recordFeedback?.(value)
      if (saved === false) throw new Error(copy.feedbackPanel.failed)
      return copy.notices.feedback
    }, { hint: '<feedback>' }),
    command('continue', copy, async (_args, ctx = {}) => {
      const session = currentSession(ctx)
      if (!session) return copy.notices.noSession
      const id = createId(ctx)
      const carried = (session.messages || []).slice(-8).map((message) => {
        const role = message.role === 'user' ? 'User' : 'Assistant'
        return `${role}: ${String(message.content || '').slice(0, 1200)}`
      }).join('\n\n')
      ctx.dispatch?.({
        type: 'NEW_SESSION',
        payload: {
          id,
          title: `${session.title || copy.new[0]} · ${copy.continue[0]}`,
          ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
        },
      })
      const draftText = `${copy.continuePrefix}${carried}\n\n`
      ctx.dispatch?.({ type: 'SET_SESSION_DRAFT', payload: { sessionId: id, text: draftText } })
      ctx.navigate?.('/chat')
      return copy.notices.continue
    }),
    command('pet', copy, async (args, ctx = {}) => {
      const value = textArg(args).toLowerCase()
      if (['on', 'show', 'open', 'true', '1', '\u5f00', '\u5f00\u542f', '\u663e\u793a'].includes(value)) {
        ctx.setPetVisible?.(true)
        return copy.notices.petShown
      }
      if (['off', 'hide', 'close', 'false', '0', '\u5173', '\u5173\u95ed', '\u9690\u85cf'].includes(value)) {
        ctx.setPetVisible?.(false)
        return copy.notices.petHidden
      }
      ctx.togglePet?.()
      return ''
    }, { hint: '[on|off]' }),
    command('new', copy, async (_args, ctx = {}) => {
      const workspacePath = currentSession(ctx)?.workspacePath || ''
      ctx.dispatch?.(workspacePath
        ? { type: 'START_NEW_DRAFT', payload: { workspacePath } }
        : { type: 'START_NEW_DRAFT' })
      ctx.navigate?.('/chat')
      return copy.notices.new
    }),
    command('status', copy, async (_args, ctx = {}) => {
      ctx.openStatus?.()
      return ''
    }),
    command('goals', copy, async (args, ctx = {}) => {
      const goal = textArg(args)
      if (!goal) {
        ctx.openGoals?.()
        return ''
      }
      // The durable Goal execution path is the existing JobRuntime. It owns
      // plan proposal, approval, checkpoints, verification, and recovery.
      // Keep the legacy session todo fallback for non-chat/embedded callers.
      if (typeof ctx.createGoalJob === 'function') {
        const created = await ctx.createGoalJob(goal, { requirePlanApproval: true })
        const jobId = String(created?.job?.id || '').trim()
        if (jobId) ctx.navigate?.(`/tasks?job=${encodeURIComponent(jobId)}`)
        return copy.notices.goal.replace('{goal}', goal)
      }
      let session = currentSession(ctx)
      if (!session) {
        const id = createId(ctx)
        ctx.dispatch?.({ type: 'NEW_SESSION', payload: { id, title: copy.goals[0] } })
        session = { id, todos: [] }
      }
      const todos = [...(session.todos || []), { id: createId(ctx), text: goal, done: false }]
      ctx.dispatch?.({ type: 'SET_TODOS', payload: { sessionId: session.id, todos } })
      return copy.notices.goal.replace('{goal}', goal)
    }, { hint: '<goal>' }),
    command('plan', copy, async (_args, ctx = {}) => {
      const ok = await ctx.setApprovalMode?.('plan')
      if (ok === false) return copy.notices.planFailed
      return copy.notices.plan
    }),
  ]
  return commands.map((entry, order) => ({ ...entry, meta: { ...entry.meta, order } }))
}

const VALID_APPROVAL_MODES = new Set(['normal', 'acceptEdits', 'plan', 'bypass'])

export function buildUtilitySlashCommands(_t, lang = 'en') {
  const copy = localized(lang)
  const baseOrder = CORE_SLASH_COMMANDS.length
  const list = [
    command('help', copy, async (_args, ctx = {}) => {
      const names = (ctx.listCommands?.() || []).map((item) => `/${item.name}`)
      const summary = names.length > 0 ? names.join(' ') : CORE_SLASH_COMMANDS.map((n) => `/${n}`).join(' ')
      return copy.notices.helpList.replace('{commands}', summary)
    }),
    command('model', copy, async (args, ctx = {}) => {
      const query = textArg(args)
      if (!query) {
        ctx.openModelPicker?.()
        return ''
      }
      const options = Array.isArray(ctx.modelOptions) ? ctx.modelOptions : []
      const lower = query.toLowerCase()
      const match = options.find((item) => String(item?.name || '').toLowerCase() === lower)
        || options.find((item) => String(item?.name || '').toLowerCase().includes(lower))
      if (!match) return copy.notices.modelNotFound.replace('{model}', query)
      ctx.selectModel?.(match.name, match.provider || '')
      return copy.notices.modelSwitched.replace('{model}', match.name)
    }, { hint: '[name]' }),
    command('mode', copy, async (args, ctx = {}) => {
      const raw = textArg(args)
      const normalized = raw.toLowerCase() === 'acceptedits' ? 'acceptEdits' : raw
      if (!VALID_APPROVAL_MODES.has(normalized)) return copy.notices.modeUsage
      const ok = await ctx.setApprovalMode?.(normalized)
      if (ok === false) return copy.notices.planFailed
      return copy.notices.modeChanged.replace('{mode}', copy.statusPanel[normalized] || normalized)
    }, { hint: '<normal|acceptEdits|plan|bypass>' }),
    command('effort', copy, (args, ctx) => ctx.runBudgetCommand('effort', textArg(args)), { hint: '[level]' }),
    command('budget', copy, (_args, ctx) => ctx.runBudgetCommand('budget')),
    command('context', copy, async (args, ctx = {}) => {
      const value = textArg(args).toLowerCase()
      if (['hide', 'off', 'close', '\u9690\u85cf'].includes(value)) {
        ctx.setContextUsageVisible?.(false)
        return copy.notices.contextHidden
      }
      if (['show', 'on', 'open', '\u663e\u793a'].includes(value)) {
        ctx.setContextUsageVisible?.(true)
        return copy.notices.contextShown
      }
      const next = ctx.toggleContextUsage?.()
      return next === false ? copy.notices.contextHidden : copy.notices.contextShown
    }, { hint: '[show|hide]' }),
    command('copy', copy, async (_args, ctx = {}) => {
      const session = currentSession(ctx)
      const latest = [...(session?.messages || [])].reverse().find((msg) => msg?.role === 'assistant' && String(msg.content || '').trim())
      if (!latest) return copy.notices.copyEmpty
      await globalThis.navigator?.clipboard?.writeText?.(String(latest.content))
      return copy.notices.copyDone
    }),
    command('clear', copy, async (_args, ctx = {}) => {
      const session = currentSession(ctx)
      if (!session) return copy.notices.noSession
      if (typeof ctx.requestClearSession === 'function') {
        const cleared = await ctx.requestClearSession(session)
        return cleared === false ? '' : copy.notices.clearDone
      }
      ctx.dispatch?.({ type: 'CLEAR_CURRENT_SESSION' })
      return copy.notices.clearDone
    }),
  ]
  return list.map((entry, idx) => ({ ...entry, meta: { ...entry.meta, order: baseOrder + idx } }))
}

export function registerCoreSlashCommands(registry, { t, lang } = {}) {
  for (const entry of buildCoreSlashCommands(t, lang)) registry.register(entry, 'core')
  return registry
}

export function registerUtilitySlashCommands(registry, { t, lang } = {}) {
  for (const entry of buildUtilitySlashCommands(t, lang)) registry.register(entry, 'utility')
  return registry
}

export function getSlashActionCopy(lang) {
  return localized(lang)
}
