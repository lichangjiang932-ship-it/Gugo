import { isDeepStrictEqual } from 'node:util'
import { parseToolArguments, validateToolCall } from '../../utils/toolCallHarness.js'

// A gateway can emit multiple IDs for the same checklist even for a named
// single-tool request. Only the public note may differ. Project BEFORE
// scheduling, leaving the raw model-response checkpoint intact for replay.
export function coalescePlanningProposals(result, cycle, offered) {
  const calls = result?.toolCalls
  if (cycle?.mode !== 'plan' || result?.providerReplay || result?.nativeContent
    || !Array.isArray(calls) || calls.length < 2 || calls.length > 8
    || offered?.length !== 1 || offered[0]?.function?.name !== 'manage_todos') return result

  let proposal
  const ids = new Set()
  for (const call of calls) {
    if (!call?.function || call.function.name !== 'manage_todos'
      || (call.type && call.type !== 'function') || typeof call.id !== 'string'
      || !call.id.trim() || ids.has(call.id.trim())) return result
    ids.add(call.id.trim())
    const parsed = parseToolArguments(call.function.arguments)
    if (!parsed.ok || parsed.repair || !parsed.args.todos?.length
      || validateToolCall({ name:call.function.name, args:parsed.args }, offered)) return result
    const comparable = { ...parsed.args }
    delete comparable.update
    if (proposal && !isDeepStrictEqual(proposal,comparable)) return result
    proposal = comparable
  }
  return { ...result, toolCalls:[calls.at(-1)] }
}
