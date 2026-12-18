import { normalizeOptionalUsageNumber } from '../../shared/modelUsage.js'
import { reportedModelName } from '../../shared/reportedModel.js'
import { latestUsageBoundaries, physicalUsageKey, usageModelIdentity } from './usageLedger.js'

const key = event => JSON.stringify([event.userId ?? null, event.sessionId ?? null, event.turnId])
const percent = (count, total) => total ? Math.round(1000 * count / total) / 10 : null

function qualityRow() {
  return { finished: 0, completed: 0, excluded: 0, reasoningStops: 0, retries: 0, duration: 0,
    timed: 0, labels: new Set(), receipts: 0, measured: 0, costs: 0, usd: 0 }
}

function project(row) {
  return {
    finished: row.finished, completed: row.completed, excluded: row.excluded, retries: row.retries,
    reasoningStops: row.reasoningStops, completionRate: percent(row.completed, row.finished),
    timed: row.timed, avgDurationMs: row.timed ? Math.round(row.duration / row.timed) : null,
    reportedModels: [...row.labels].sort().slice(0, 5),
    costUsd: row.costs && row.costs === row.receipts ? Number(row.usd.toFixed(8)) : null,
    priced: row.costs, tokensComplete: row.measured > 0 && row.measured === row.receipts,
  }
}

// A turn completion is a runtime outcome, not a verified behavioral pass.
// Keep ambiguous multi-route turns outside every individual model's rate.
export function modelQuality(events) {
  const rows = new Map(), turns = new Map(), seen = new Set()
  const coverage = { mixed: 0, unattributed: 0 }
  for (const event of events) {
    if (!event || !event.turnId) continue
    const id = key(event)
    if (!turns.has(id)) turns.set(id, { routes: new Set(), start: null, retries: 0 })
    const turn = turns.get(id)
    if (event.type === 'turn.started') turn.start = event.createdAt
    if (event.type !== 'model.phase') continue
    const payload = event.payload || {}
    if (payload.phase === 'retrying') turn.retries++
    if (payload.phase !== 'completed') continue
    const receipt = physicalUsageKey(event)
    if (receipt && seen.has(receipt)) continue
    if (receipt) seen.add(receipt)
    const route = usageModelIdentity(payload).key
    turn.routes.add(route)
    if (!rows.has(route)) rows.set(route, qualityRow())
    const row = rows.get(route)
    const reported = reportedModelName(payload.reportedModel)
    if (reported) row.labels.add(reported)
    const cost = normalizeOptionalUsageNumber(payload.usage?.costUsd)
    row.receipts++
    if ([payload.usage?.promptTokens, payload.usage?.completionTokens].every(value => normalizeOptionalUsageNumber(value) !== null)) row.measured++
    // An unpriced loopback gateway can be recorded as zero local upstream
    // cost. It is not a receipt of free inference from the underlying vendor.
    if (cost !== null && cost > 0) { row.costs++; row.usd += cost }
  }
  for (const { event } of latestUsageBoundaries(events)) {
    const turn = event.turnId && turns.get(key(event))
    if (!turn?.routes?.size) { coverage.unattributed++; continue }
    if (turn.routes.size !== 1) { coverage.mixed++; continue }
    const row = rows.get(turn.routes.values().next().value)
    row.retries += turn.retries
    if (!['turn.completed', 'turn.failed'].includes(event.type)) { row.excluded++; continue }
    row.finished++
    if (event.type === 'turn.completed') row.completed++
    if (event.payload?.code === 'REASONING_RUNAWAY' || event.payload?.incompleteReason === 'reasoning_runaway') row.reasoningStops++
    if (Number.isSafeInteger(turn.start) && Number.isSafeInteger(event.createdAt) && event.createdAt >= turn.start) {
      row.timed++
      row.duration += event.createdAt - turn.start
    }
  }
  return { coverage, forRoute: name => project(rows.get(name) || qualityRow()) }
}
