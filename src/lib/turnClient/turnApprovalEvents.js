function proposedChanges({ preview, toolName, args }) {
  if (Array.isArray(preview)) return preview
  if (toolName === 'edit_file' && typeof args?.old_string === 'string' && typeof args.new_string === 'string') {
    const removed = args.old_string.slice(0, 4000).replaceAll('\n', '\n-')
    const added = args.new_string.slice(0, 4000).replaceAll('\n', '\n+')
    return [{ op: 'update', path: args.path, preview: `-${removed}\n+${added}` }]
  }
  if (!['apply_patch', 'patch_file'].includes(toolName) || typeof args?.patch !== 'string') return null
  const changes = []
  for (const line of args.patch.slice(0, 64000).split(/\r?\n/u)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(line)
    if (header) {
      if (changes.length >= 8) break
      changes.push({ op: header[1].toLowerCase(), path: header[2], preview: [] })
    } else if (line === '*** End Patch') break
    else if (changes.length && changes.at(-1).preview.length < 40) changes.at(-1).preview.push(line)
  }
  return changes.length ? changes : null
}

/**
 * The approval request as the card reads it.
 *
 * The card is about one tool call, so the request keeps the tool name, its
 * arguments and the risk the policy decided on.
 */
export function approvalRequest(payload = {}) {
  const preview = proposedChanges(payload)
  return {
    id: payload.approvalId,
    name: payload.toolName,
    args: payload.args || {},
    risk: payload.risk,
    metadataSource: payload.metadataSource === 'declared' ? 'declared' : 'fallback',
    reason: payload.reason,
    ...(preview ? { preview } : {}),
  }
}

/** Approval events identify a request, not the step that raised it. */
export function dispatchApprovalEvents(dispatchMessage, { open, payload, cursor, createdAt }) {
  dispatchMessage({
    type: 'UPDATE_TOOL_CALL_APPROVAL',
    payload: { approvalId: payload.approvalId, toolName: payload.toolName, pending: open ? 'open' : 'closed' },
    ...(Number.isFinite(createdAt) ? { approvalAt: createdAt } : {}),
    ...cursor,
  })
}
