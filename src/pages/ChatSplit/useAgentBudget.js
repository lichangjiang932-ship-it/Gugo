import { useLayoutEffect, useRef, useState } from 'react'
import { requestAgentBudget } from '../../lib/agentBudgetClient.js'
import { getSlashActionCopy } from '../../lib/slashCoreCommands.js'
import { chatSendScope } from './chatSendScope.js'
import { createChatSessionId } from './chatSessionId.js'

function describeBudget(data, command, invalid, copy) {
  if (command === 'budget') {
    const plan = data.plan
    return copy.budgetDetails.replace('{max}', plan.maxTokens)
      .replace('{input}', plan.estimatedInputTokens)
      .replace('{remaining}', plan.remainingTokens)
      .replace('{thinking}', () => JSON.stringify(plan.thinkingParams))
  }
  if (!data.effortLevels.length) return copy.effortUnsupported
  return (invalid ? copy.effortInvalid : copy.effortLevels)
    .replace('{current}', data.effort || '—')
    .replace('{levels}', data.effortLevels.join(', '))
}

export default function useAgentBudget({ state, dispatch, modelName, modelProviderId, revision, lang }) {
  const sessionId = state.activeSessionId || state.draftSessionId || ''
  const scope = JSON.stringify([chatSendScope(state), modelName, modelProviderId, revision, lang])
  const [display, setDisplay] = useState(null)
  const [picker, setPicker] = useState(null)
  if (picker && picker.scope !== scope) setPicker(null)
  if (display && display.scope !== scope) setDisplay(null)
  const current = useRef(null)

  useLayoutEffect(() => {
    const context = { pending: null }
    current.current = context
    return () => { current.current = null }
  }, [scope])

  async function execute(context, command, level) {
    if (current.current !== context) return
    const copy = getSlashActionCopy(lang).notices
    const target = { sessionId: sessionId || context.reservedId || '', modelName: modelName || '', modelProviderId: modelProviderId || '' }
    try {
      const fromPicker = command === 'picker'
      let data = fromPicker && level ? context.latest : await requestAgentBudget(target, { locale: lang })
      if (current.current !== context) return
      if (!data || (fromPicker && level && data.effortLevels.length < 2)) return
      const effort = level && data.effortLevels.find(value => value.toLowerCase() === level.toLowerCase())
      if (effort) {
        // Use the same draft identity as attachments and the first turn.
        if (!target.sessionId) {
          context.reservedId = createChatSessionId()
          target.sessionId = context.reservedId
          dispatch({ type: 'SET_DRAFT_SESSION_ID', payload: { sessionId: target.sessionId } })
        }
        data = await requestAgentBudget(target, { effort, locale: lang })
      }
      if (current.current === context) {
        context.latest = data
        setPicker({ scope, levels: data.effortLevels, value: data.effort })
        if (fromPicker) {
          if (effort) setDisplay(null)
          return
        }
        setDisplay({
          scope,
          summary: command === 'budget' ? data.plan.budgetSummary : undefined,
          detail: describeBudget(data, command, level && !effort, copy),
        })
      }
    } catch (error) {
      if (current.current !== context) return
      const detail = error.message || copy.commandFailed
      if (command === 'picker') {
        if (level) setPicker(previous => ({ ...previous, scope, error: detail }))
        else setPicker({ scope, error: detail })
      } else setDisplay({ scope, detail })
    }
  }

  function runBudgetCommand(command, level) {
    const context = current.current
    if (!context) return
    const previous = context.pending || Promise.resolve()
    const pending = previous.then(() => execute(context, command, level))
    context.pending = pending
    return pending.finally(() => {
      if (context.pending === pending) context.pending = null
    })
  }

  const effortPicker = {
    scope, ...picker,
    load: () => runBudgetCommand('picker'),
    save: level => runBudgetCommand('picker', level),
  }
  return { effortPicker, summary: display?.summary, detail: display?.detail, runBudgetCommand, dismiss: () => setDisplay(null) }
}
