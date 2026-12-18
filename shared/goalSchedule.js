// Dependency references are stable one-based positions within a single
// revision. They are not database row ids, ordinals, or cross-plan links.
export const MAX_GOAL_STEPS = 64

export function goalDependencies(steps) {
  if (!Array.isArray(steps) || steps.length > MAX_GOAL_STEPS) throw new TypeError('invalid goal step list')
  const graph = steps.map((step, index) => {
    const number = index + 1
    const camel = Object.hasOwn(step || {}, 'dependsOn')
    const snake = Object.hasOwn(step || {}, 'depends_on')
    if (camel && snake) throw new TypeError(`step ${number} has conflicting dependency fields`)
    const refs = camel ? step.dependsOn : snake ? step.depends_on : []
    if (!Array.isArray(refs) || refs.length >= steps.length || new Set(refs).size !== refs.length) {
      throw new TypeError(`step ${number} requires a list of unique prerequisite step numbers`)
    }
    for (const ref of refs) {
      if (!Number.isSafeInteger(ref) || ref < 1 || ref > steps.length || ref === number) {
        throw new TypeError(`step ${number} has an invalid prerequisite; use other step numbers from 1 to ${steps.length}`)
      }
    }
    return [...refs].sort((a, b) => a - b)
  })
  const visited = new Set()
  const visiting = new Set()
  function visit(number) {
    if (visited.has(number)) return
    if (visiting.has(number)) throw new TypeError(`cyclic goal dependency at step ${number}`)
    visiting.add(number)
    for (const parent of graph[number - 1]) visit(parent)
    visiting.delete(number)
    visited.add(number)
  }
  graph.forEach((_, index) => visit(index + 1))
  return graph
}

// Earliest dependency layers for the draft preview. This is not a timeline,
// a promise of parallel execution or an authorization decision.
export function goalStages(steps) {
  const graph = goalDependencies(steps)
  const levels = new Map()
  function level(number) {
    if (!levels.has(number)) {
      const parents = graph[number - 1]
      levels.set(number, parents.length ? 1 + Math.max(...parents.map(level)) : 0)
    }
    return levels.get(number)
  }
  const stages = []
  graph.forEach((_, index) => {
    const depth = level(index + 1)
    ;(stages[depth] ||= []).push(index + 1)
  })
  return stages
}

// Shared by the host transition gate, tool receipt, prompt and two plan UIs.
// Ready means no unresolved prerequisites, NOT permission to execute a tool.
export function scheduleGoalSteps(steps, planStatus) {
  const graph = goalDependencies(steps)
  const entries = steps.map((step, i) => ({
    step, number: i + 1, dependsOn: graph[i],
    waitingFor: graph[i].filter(n => steps[n - 1].status !== 'done' || steps[n - 1].evidenceVerified !== true),
    dependents: [], unlocks: 0,
  }))
  for (const entry of entries) {
    for (const parent of entry.dependsOn) entries[parent - 1].dependents.push(entry.number)
    // A join with several missing inputs is not unlocked by just one of them.
    if (entry.step.status === 'pending' && entry.waitingFor.length === 1) {
      entries[entry.waitingFor[0] - 1].unlocks++
    }
  }
  for (const entry of entries) {
    const consumers = entry.dependents.map(n => steps[n - 1].status)
    entry.canSkip = consumers.every(status => status === 'skipped')
    entry.canReopen = !consumers.some(status => status === 'in_progress' || status === 'done')
  }
  const open = entries.filter(({ step }) => !['done', 'skipped'].includes(step.status))
  const blocked = open.filter(({ step }) => step.status === 'blocked')
  const waiting = open.filter(entry => entry.step.status !== 'blocked' && entry.waitingFor.length)
  const ready = planStatus !== 'approved' ? [] : open.filter(entry =>
    !entry.waitingFor.length && ['pending', 'in_progress'].includes(entry.step.status))
    .sort((a, b) => Number(b.step.status === 'in_progress') - Number(a.step.status === 'in_progress')
      || b.unlocks - a.unlocks || a.number - b.number)
  return { entries, open, blocked, waiting, ready, next: ready[0] || null,
    stalled: planStatus === 'approved' && open.length > 0 && ready.length === 0 }
}
