// One accepted checklist must fit the tool, checkpoints, summaries and UI.
export const TODO_LIMIT = 50

// null means no accepted update; [] means the user/agent cleared the list.
// Only a confirmed completion may use arguments from older sparse receipts.
export function checklistUpdate(result, args, confirmed = false) {
  if (result?.ok === false || (result?.ok !== true && !confirmed)
    || result?.executed === false || result?.cancelled || result?.interrupted
    || result?.denied || result?.dryRun || result?.dry_run || result?.requiresUserVerification) return null
  const items = result && Object.hasOwn(result, 'todos') ? result.todos : args?.todos
  return Array.isArray(items) && items.length <= TODO_LIMIT ? items : null
}
