import { createDraftLedger } from './textDraft.js'
import { recordMilestone, restoreMilestones, rememberSearch, restoreSearchMemory } from './workMilestones.js'
import { checklistUpdate, TODO_LIMIT } from '../../../shared/taskChecklist.js'
import { restoreBatchSummary, summarizeBatch, withDeliveryAcceptance } from '../../../shared/subagentOutcome.js'
import { redactSensitiveText } from '../../utils/toolCallHarness.js'
import { normalizeMutationTarget, targetsMatch } from './heuristics/mutationClassification.js'
import { PROJECT_SCOPE_TARGET } from './heuristics/constants.js'
import { createRepairRecorder, repairStrategy } from './repairProgression.js'
import { recoveryDecision, repairAction } from './taskWorkPolicy.js'
import {
  buildTaskVerificationRepairPrompt, hasPendingTaskVerificationRepair,
  observeTaskVerificationMutation, observeTaskVerificationRepair,
  restoreTaskVerificationRepair, serializeTaskVerificationRepair,
  taskVerificationRepairBlockerText, taskVerificationRepairDetails, taskVerificationRepairExhausted,
} from './taskVerificationRepair.js'

const MAX_RECENT_FILES = 12
const MAX_RECENT_QUERIES = 8
const MAX_TEST_LINKS = 16
const TODO_STATES = new Set(['pending', 'in_progress', 'completed'])
const SEARCH_TOOLS = new Set(['grep_code', 'find_symbol', 'find_files', 'list_imports'])

function label(value, limit = 180) {
  if (typeof value !== 'string') return ''
  return redactSensitiveText(value.slice(0, 1000)).replace(/\p{Cc}/gu, ' ').trim().slice(0, limit)
}

function strings(items, limit) {
  return Array.isArray(items) ? items.slice(0, limit).map(item => label(item)).filter(Boolean) : []
}

function todosFrom(items) {
  if (!Array.isArray(items)) return null
  return items.slice(0, TODO_LIMIT).filter(item => TODO_STATES.has(item?.status))
    .map(item => ({ content: label(item.content, 240), status: item.status })).filter(item => item.content)
}

function readWindow(value) {
  const path = label(value?.path, 512)
  if (!path) return null
  const offset = Number.isSafeInteger(value.offset) && value.offset >= 0 ? value.offset : 0
  const count = Number.isSafeInteger(value.returnedLines) && value.returnedLines > 0 ? value.returnedLines : 0
  return { path, offset, returnedLines: count }
}

function normalizeImpact(impact) {
  if (!impact || typeof impact !== 'object') return null
  const symbol = label(impact.symbol, 80)
  if (!symbol) return null
  return {
    symbol, callers: strings(impact.callers, 4), tests: strings(impact.tests, 4),
    dependentTests: strings(impact.dependentTests, 4), partial: impact.partial === true,
  }
}

function testLinksFrom(values) {
  const links = []
  for (const value of Array.isArray(values) ? values : []) {
    const source = label(value?.source, 512)
    const test = label(value?.test, 512)
    if (!source || !test || source !== value.source || test !== value.test) continue
    if (!links.some(link => link.source === source && link.test === test)) links.push({ source, test })
    if (links.length >= MAX_TEST_LINKS) break
  }
  return links
}

function resolveLinkPath(base, file) {
  const clean = typeof file === 'string' ? file.trim() : ''
  if (!clean) return ''
  const normalized = normalizeMutationTarget(clean)
  if (!normalized) return ''
  if (!base || /^(?:[a-z]:\/|\/)/iu.test(normalized)) return normalized
  if (!normalized.includes('/') && /\.[a-z0-9]+$/iu.test(base)
    && base.toLowerCase().endsWith(`/${normalized.toLowerCase()}`)) {
    return base
  }
  return normalizeMutationTarget(`${base}/${normalized}`)
}

// Keep bounded, historical dependency hints separate from the current symbol
// view. A change invalidates that view, but is exactly when a test can fail.
function rememberTestLinks(progress, result) {
  if (result.symbols?.length !== 1) return
  const base = /^(?:[a-z]:[\\/]|\/)/iu.test(result.searched_path) ? normalizeMutationTarget(result.searched_path) : ''
  const source = resolveLinkPath(base, result.symbols[0]?.file)
  if (!source) return
  const { tests, dependentTests } = result.impact
  const links = []
  for (const test of Array.isArray(tests) ? tests : []) {
    const resolvedTest = resolveLinkPath(base, test)
    if (resolvedTest) links.push({ source, test: resolvedTest })
  }
  for (const item of Array.isArray(dependentTests) ? dependentTests : []) {
    const resolvedTest = resolveLinkPath(base, item?.file)
    if (!resolvedTest) continue
    links.push({ source, test: resolvedTest })
    const resolvedVia = resolveLinkPath(base, item.via)
    if (resolvedVia) links.push({ source: resolvedVia, test: resolvedTest })
  }
  progress.testLinks = testLinksFrom([...links, ...progress.testLinks])
}

function goalProgress(result) {
  if (result?.completed || result?.plan?.status !== 'approved' || !Array.isArray(result.openSteps)) return null
  const blocked = result.openSteps.filter(step => step?.status === 'blocked').map(step => step.id)
  const next = result.openSteps.find(step => step?.id === result.nextStepId
    && step.status !== 'blocked' && !step.waitingFor?.length
    && (!Array.isArray(result.readyStepIds) || result.readyStepIds.includes(step.id)))
  return {
    planId: label(result.plan.id), nextStepId: label(next?.id), title: label(next?.title),
    blockedSteps: strings(blocked, 6), remaining: result.openSteps.length,
    waitingSteps: strings(result.waitingStepIds, 6),
    alternatives: strings(Array.isArray(result.readyStepIds) ? result.readyStepIds.filter(id => id !== next?.id) : [], 4),
  }
}

function restoredGoal(goal) {
  if (!goal?.planId || !Number.isSafeInteger(goal.remaining) || goal.remaining < 1) return null
  return { planId: label(goal.planId), nextStepId: label(goal.nextStepId), title: label(goal.title),
    blockedSteps: strings(goal.blockedSteps, 6), remaining: goal.remaining,
    waitingSteps: strings(goal.waitingSteps, 6), alternatives: strings(goal.alternatives, 4) }
}

function restoreProgress(raw) {
  const data = raw?.version === 1 ? raw : {}
  return {
    version: 1,
    goal: restoredGoal(data.goal),
    delegation: restoreBatchSummary(data.delegation),
    todos: todosFrom(data.todos),
    reads: Array.isArray(data.reads) ? data.reads.slice(0, MAX_RECENT_FILES).map(readWindow).filter(Boolean) : [],
    queries: strings(data.queries, MAX_RECENT_QUERIES),
    search: restoreSearchMemory(data.search),
    repeated: Number.isSafeInteger(data.repeated) ? Math.max(0, Math.min(16, data.repeated)) : 0,
    impact: normalizeImpact(data.impact),
    testLinks: testLinksFrom(data.testLinks),
  }
}

function observeSearch(progress, call, result) {
  const args = call.args || {}
  const selector = label(args.name || args.pattern || args.glob || args.file || args.path || '.', 96)
  const scope = label(args.file || args.path || '.', 96)
  const filter = label([
    args.pattern && args.glob ? `glob=${args.glob}` : '',
    args.file_type ? `type=${args.file_type}` : '',
    args.language ? `lang=${args.language}` : '',
    args.include_references ? 'impact' : '',
  ].filter(Boolean).join(' '), 64)
  const query = label(`${call.name} ${selector} @ ${scope}${filter ? ` ${filter}` : ''} (${Number(result.total) || 0})`)
  rememberSearch(progress, call, result)
  progress.queries = [query, ...progress.queries.filter(value => value !== query)].slice(0, MAX_RECENT_QUERIES)
  if (call.name !== 'find_symbol' || !result.impact) return
  if (args.include_references === true) rememberTestLinks(progress, result)
  const { callers, tests, dependentTests, truncated } = result.impact
  const related = Array.isArray(dependentTests) ? dependentTests.slice(0, 4).map(item => item?.file) : []
  progress.impact = normalizeImpact({ symbol: args.name, tests, dependentTests: related, partial: truncated,
    callers: Array.isArray(callers) ? callers.slice(0, 4).map(site => `${site?.file}:${site?.line}`) : [] })
}

// Only observed, unambiguous symbol-to-test links may inform this hint.
// A hint is not a tool call, permission grant, or passing test receipt.
function withSuggestedTests(next, links, target, scope) {
  if (next?.action !== 'verify_change' || !target || target === PROJECT_SCOPE_TARGET) return next
  const tests = new Set()
  for (const { source, test } of links) {
    if (test.length <= 240 && targetsMatch(source, target, scope)) tests.add(test)
    if (tests.size === 4) break
  }
  return tests.size ? { ...next, suggestedTests: [...tests] } : next
}

function checkStep(entry) {
  const action = repairAction(entry)
  return {
    action, ...(action === 'change_hypothesis' ? { strategy: repairStrategy(entry) } : {}),
    kind: entry.kind, cwd: label(entry.cwd), command: label(entry.commandScope, 240),
    failures: entry.failures, sameFailureCount: entry.sameFailureCount,
    locations: entry.locations.slice(0, 3).map(site => ({ path: label(site.path), line: site.line })),
  }
}

/** A recommendation never becomes a receipt. Only the verification stage and
 * the mutation contract can settle their respective obligations. */
function planNextWork({ pending, decision, indeterminate, missing, unverified, goal, todos, reads, scope }) {
  if (decision?.index !== undefined) return checkStep(pending[decision.index])
  if (decision?.action === 'restore_check_environment') return { ...decision, kind: indeterminate.kind, code: label(indeterminate.code) }
  if (decision?.action === 'replan_blocked_goal') return { ...decision, planId: goal.planId }
  if (decision) return decision
  if (goal?.nextStepId) return { action: 'continue_goal', stepId: goal.nextStepId, title: goal.title }
  if (missing.length) {
    const ready = missing.find(path => reads.some(read => targetsMatch(path, read.path, scope)))
    return { action: ready ? 'address_read_target' : 'inspect_target', path: label(ready || missing[0]) }
  }
  if (unverified.length) return { action: 'verify_change', path: label(unverified[0]) }
  const todo = todos?.find(item => item.status === 'in_progress') || todos?.find(item => item.status === 'pending')
  if (todo) return { action: 'continue_checklist', item: todo.content }
  return null
}

function verificationStop(checks, locale, steeringLeaseId = null) {
  const exhausted = taskVerificationRepairExhausted(checks)
  if (!exhausted && !hasPendingTaskVerificationRepair(checks)) return null
  return {
    text: taskVerificationRepairBlockerText(checks, { locale }),
    reason: exhausted ? 'task_verification_repair_exhausted' : 'task_verification_repair_pending',
    code: exhausted ? 'TASK_VERIFICATION_REPAIR_EXHAUSTED' : 'TASK_VERIFICATION_REPAIR_PENDING',
    missingRequirements: exhausted
      ? ['verification_failure_repair', 'conclusive_project_verification', 'explicit_recovery_retry']
      : ['conclusive_project_verification', 'rerun_verification_scope'],
    retryable: !exhausted,
    ...(exhausted ? { manualRetryable: true } : {}),
    taskVerification: taskVerificationRepairDetails(checks), steeringLeaseId,
  }
}

function taskProgressFields(progress, { unresolved, decision, pending }) {
  const openItems = progress.todos?.filter(item => item.status !== 'completed').length || 0
  const openSteps = progress.goal?.remaining ?? openItems
  return {
    ...(decision ? { nextAction: decision.action } : {}),
    ...(decision?.action === 'change_hypothesis' ? { repairStrategy: repairStrategy(pending[decision.index]) } : {}),
    ...(openSteps ? { openSteps } : {}),
    ...(unresolved.size ? { pendingChecks: unresolved.size } : {}),
  }
}

/** One instance per execution. The mutable verification maps never leave this
 * closure. All projections are disposable, bounded copies of host observations. */
export function createTaskWork({ job, guards, workspaceRoot = '', maxFailures, locale, userId, acceptance } = {}) {
  const checks = restoreTaskVerificationRepair(guards?.taskVerificationRepair, { maxFailures })
  const recorder = createRepairRecorder({ userId, workspaceRoot, checks })
  const scope = { projectDirectory: workspaceRoot }
  let progress = restoreProgress(guards?.taskProgress)
  let planning = ['skipped', 'triggered', 'succeeded'].includes(guards?.workCyclePlanning)
    ? guards.workCyclePlanning : null
  const drafts = createDraftLedger(job,guards?.draftLedger)
  let milestones = restoreMilestones(guards?.workMilestones)
  const wasRead = (target, line) => progress.reads.some(read => targetsMatch(read.path, target, scope)
    && line > read.offset && line <= read.offset + read.returnedLines)

  function observe(call, result, observation) {
    const savedDraft = drafts.observe(call, result, observation)
    recordMilestone(milestones, call, result, observation, checks.mutationEpoch, savedDraft)
    // A failed group can contain completed work. Keep only the last group's
    // ordered outcomes, not prompts, error bodies or authorization data.
    if (call.name === 'Agent' && result?.executed !== false && !result?.dry_run && !result?.dryRun) {
      const batch = summarizeBatch(result?.runs)
      if (batch) progress.delegation = withDeliveryAcceptance(batch, result.deliveryAcceptance)
    }
    if (result?.ok !== true || result.executed === false || result.dry_run || result.dryRun
      || result.denied || result.cancelled || result.interrupted || result.requiresUserVerification) return
    if (['goal_plan_status', 'goal_step_update', 'goal_plan_rewrite', 'goal_plan_propose'].includes(call.name)) {
      progress.goal = goalProgress(result)
    } else if (call.name === 'manage_todos') {
      const update = checklistUpdate(result, call.args)
      if (update) progress.todos = todosFrom(update)
      if (planning === 'triggered' && observation?.iteration === 0 && observation.executed === true
        && !call.dynamicToolRegistrationId && !result.truncated && !result._truncated
        && update?.length && progress.todos.length === update.length
        && progress.todos.some(item => item.status !== 'completed')) planning = 'succeeded'
    } else if (call.name === 'read_file' && !result.truncated && !result._truncated && typeof result.content === 'string') {
      const read = readWindow({ path: result.absolutePath || result.path || call.args?.path,
        offset: result.offset ?? call.args?.offset, returnedLines: result.returnedLines || result.content.split('\n').length })
      if (!read) return
      const previous = progress.reads.filter(item => !targetsMatch(item.path, read.path, scope) || item.offset !== read.offset)
      progress.reads = [read, ...previous].slice(0, MAX_RECENT_FILES)
    } else if (SEARCH_TOOLS.has(call.name)) {
      observeSearch(progress, call, result)
      return
    }
    progress.repeated = 0
  }

  function mutation(targets) {
    acceptance?.invalidate()
    recorder.clear()
    const change = observeTaskVerificationMutation(checks, targets, { workspaceRoot })
    const affected = [...targets]
    progress.reads = progress.reads.filter(read => !affected.some(target => target === PROJECT_SCOPE_TARGET || targetsMatch(read.path, target, scope)))
    progress.repeated = 0
    progress.queries = []
    progress.search = restoreSearchMemory()
    progress.impact = null
    return change
  }

  function inspection() {
    const { pending, decision } = recovery()
    if (!['diagnose_failure', 'change_hypothesis'].includes(decision?.action)) return null
    const entry = pending[decision.index]
    for (const site of entry.locations) {
      // The diagnostic supplies a line number only. Paths must come from
      // already-observed mutations, never from arbitrary command output.
      const path = entry.mutationTargets.find(target => target !== PROJECT_SCOPE_TARGET && targetsMatch(target, site.path, scope))
      if (path && !wasRead(path, site.line)) return { path, offset: Math.max(0, site.line - 13), limit: 25 }
    }
    return null
  }

  function missingTarget(missing) {
    // Only inspect an explicit project-relative source. The regular resolver,
    // approval and tool gates still decide whether the read can run.
    const target = missing.find(path => typeof path === 'string' && path.length <= 512
      && /\.(?:[cm]?[jt]sx?|py|rs|go|java|css|html?|vue|svelte|c|cc|cpp|h|hpp|cs|rb|php|kt|swift)$/iu.test(path)
      && !/^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)|\p{Cc}/iu.test(path))
    if (!target || progress.reads.some(read => targetsMatch(read.path, target, scope))) return null
    return { path: target, offset: 0, limit: 80 }
  }

  function recovery() {
    const pending = [...checks.pending.values()]
    // A timeout can follow a failed or successful run of the very same scope.
    // Count the outstanding check once and suppress any superseded success.
    const unresolved = new Set([...checks.pending.keys(), ...checks.indeterminate.keys(), ...checks.overflowScopes.keys()])
    const decision = recoveryDecision({ pending, indeterminate: Boolean(checks.lastIndeterminate),
      overflow: checks.verificationOverflowed, goal: progress.goal, repeated: progress.repeated })
    if (decision?.action === 'change_search_strategy' && progress.search.strategy) {
      const suggestedReads = progress.search.hits.filter(hit => !wasRead(hit.file, hit.line))
        .slice(0, 2).map(hit => ({ path: label(hit.file, 300), offset: Math.max(0, hit.line - 13), limit: 25 }))
      return { pending, decision: { ...decision, strategy: progress.search.strategy,
        ...(suggestedReads.length ? { suggestedReads } : {}) }, unresolved }
    }
    return { pending, decision, unresolved }
  }

  function project({ missing = [], changed = [], unverified = [], count = 0, suggestTests = true } = {}) {
    const { pending, decision, unresolved } = recovery()
    const next = planNextWork({ pending, decision, indeterminate: checks.lastIndeterminate,
      missing, unverified, goal: progress.goal, todos: progress.todos, reads: progress.reads, scope })
    const open = progress.todos?.filter(todo => todo.status !== 'completed') || []
    const files = [...changed]
    const checksPassed = [...checks.verified.values()].filter(entry => !unresolved.has(entry.scope)).slice(-4)
      .map(entry => ({ kind: entry.kind, cwd: label(entry.cwd), command: label(entry.commandScope, 160) }))
    return {
      next: suggestTests ? withSuggestedTests(next, progress.testLinks, unverified[0], scope) : next,
      ...(progress.delegation ? { delegation: structuredClone(progress.delegation) } : {}),
      toolResults: count, filesChanged: files.length, changed: strings(files.slice(-6), 6),
      remainingSteps: progress.goal?.remaining || 0, blockedSteps: [...(progress.goal?.blockedSteps || [])],
      ...(progress.goal?.waitingSteps?.length ? { waitingSteps: [...progress.goal.waitingSteps] } : {}),
      ...(progress.goal?.alternatives?.length ? { readyAlternatives: [...progress.goal.alternatives] } : {}),
      remainingTargets: missing.length, missing: strings(missing, 6), unverified: strings(unverified, 5),
      pendingChecks: unresolved.size, checksPassed, openItems: open.length, todos: open.slice(0, 4).map(item => ({ ...item })),
      recentReads: progress.reads.slice(0, 4).map(read => label(read.path)), recentQueries: progress.queries.slice(0, 3),
      impact: progress.impact && structuredClone(progress.impact),
    }
  }

  return Object.freeze({
    acceptance,
    observe, mutation, inspection, missingTarget, project,
    progressFields: () => taskProgressFields(progress, recovery()),
    verificationStop: lease => verificationStop(checks,locale,lease),
    verifiedRepair: recorder.current,
    draftParts: drafts.read,
    steer: () => { drafts.clear(); recorder.clear(); milestones = restoreMilestones(); progress = { ...restoreProgress(), todos: [] } },
    progressMark: () => milestones.ids.length,
    milestoneIteration: () => milestones.iteration,
    researchIteration: () => milestones.researchIteration,
    todos: () => progress.todos && structuredClone(progress.todos),
    recordPlanning(triggered) {
      planning ??= triggered ? 'triggered' : 'skipped'
    },
    planningStatus: () => planning,
    verificationSnapshot: () => serializeTaskVerificationRepair(checks),
    snapshot: () => structuredClone({ ...drafts.snapshot(), taskProgress: progress, taskVerificationRepair: serializeTaskVerificationRepair(checks),
      ...(planning && { workCyclePlanning: planning }),
      ...(milestones.ids.length ? {workMilestones:milestones} : {}) }),
    verify: (call, result, options) => recorder.observe(observeTaskVerificationRepair(checks, call, result, { ...options, workspaceRoot, testLinks: progress.testLinks })),
    mutationEpochs: () => [...checks.mutationTargets],
    pending: () => hasPendingTaskVerificationRepair(checks),
    exhausted: () => taskVerificationRepairExhausted(checks),
    repairPrompt: () => buildTaskVerificationRepairPrompt(checks),
    blocker: () => taskVerificationRepairBlockerText(checks, { locale }),
  })
}
