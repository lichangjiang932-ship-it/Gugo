import { redactSensitiveText } from '../../../../../shared/sensitiveText.js'
import { manageTodosFromToolResult } from '../../../../lib/sessionTodos.js'
import { callArguments, callResult, callSucceeded, isDryRunCall } from '../../../../lib/toolCallMutationEvidence.js'
import { stepKindForTool } from '../../../../lib/toolStepKinds.js'

export const publicText = (text, max = 300) => typeof text === 'string'
  ? redactSensitiveText(text.slice(0,max)).replace(/\s+/gu,' ').trim() : ''

function confirmed(call, result) {
  return call.status === 'success' && callSucceeded(call,result) && !isDryRunCall(call,result)
    && !result?.truncated && !result?._truncated
}

export function workGroups(calls, offset = 0) {
  const groups = []
  calls.forEach((call,i) => {
    const result = call.name === 'manage_todos' ? callResult(call) : null
    const todos = result && confirmed(call,result) && result.ok === true
      ? manageTodosFromToolResult(result, null) : null
    const key = call.id || offset + i
    if (todos?.length) {
      groups.push({key,todos,update:publicText(result.update,400),call,offset:offset+i})
    } else if (groups.at(-1)?.calls) groups.at(-1).calls.push(call)
    else groups.push({key,calls:[call],offset:offset+i})
  })
  return groups
}

// Distinct file targets, not "four files" for four windows of the same file.
// Failed/unknown/dry runs stay visible but never earn a success label.
export function summarizeBatch(calls,t) {
  const counts = new Map(), seen = new Set()
  for (const call of calls) {
    const args = callArguments(call), result = callResult(call)
    let key = 'other'
    if (call.status === 'running') key = 'running'
    else if (!confirmed(call,result)) key = 'unconfirmed'
    else if (call.name === 'draft_text') key = result?.viewOnly ? 'excerpt' : 'draft'
    else if (call.name === 'read_file') key = 'read'
    else if (['edit_file','write_file','multi_edit'].includes(call.name) && result?.changed !== false) key = 'changed'
    else if (['command','search','create','delegate'].includes(stepKindForTool(call.name))) key = stepKindForTool(call.name)
    if (key === 'read' || key === 'changed') {
      const path = result?.absolutePath || result?.path || args.path
      if (!path) key = 'other'
      else if (seen.has(key+':'+path)) continue
      else seen.add(key+':'+path)
    }
    counts.set(key,(counts.get(key)||0)+1)
  }
  return [...counts].map(([kind,count])=>t('chatMessages.batch_'+kind,{count})).join(t('toolActivity.kindCountSeparator'))
}
