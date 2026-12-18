// Supplemental, public contract probes. The original independent verifier
// remains unchanged. Only a catalogue ID and an input variant cross the process
// boundary; never trust a generated module's stdout, messages or object keys.
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const ledger = 'ledger-snapshot-repair'
const cache = 'cache-unknown-repair'
const intervals = 'spec-interval-overlap-repair'
const event = (sequence, tokens, extra = {}) => ({
  userId:'A', sessionId:'S', turnId:'T', type:'turn.completed', at:sequence * 10, sequence, promptTokens:tokens, ...extra,
})

function expectedLedger(events, since) {
  const selected = events.filter(e => since == null || e.at >= since)
  const boundaries = selected.filter(e => e.type.startsWith('turn.'))
  const latest = new Map()
  for (const e of [...boundaries].sort((a,b) => a.sequence - b.sequence)) {
    latest.set(JSON.stringify([e.userId, e.sessionId, e.turnId]), e)
  }
  const counted = since == null ? [...latest.values()] : selected.filter(e => e.type === 'model.phase')
  const promptTokens = counted.reduce((sum, e) => sum + (Number.isFinite(e.promptTokens) && e.promptTokens >= 0 ? e.promptTokens : 0), 0)
  return { turns:latest.size, promptTokens }
}

// Exhaustively minimize small public examples by cardinality. Both list
// orders matter: selecting the last item is not the same as maximal sequence.
function subsets(events, min = 1) {
  const variants = []
  for (let mask = 1; mask < 2 ** events.length; mask++) {
    const items = events.filter((_, i) => mask & (1 << i))
    if (items.length < min) continue
    variants.push(items)
    if (items.length > 1) variants.push([...items].reverse())
  }
  return variants.sort((a,b) => a.length - b.length)
}

function ledgerChecks() {
  const older = event(1,3)
  const next = event(2,7)
  const scope = field => subsets([older, { ...next, [field]:'B' }], 2)
  return [
    ['terminal_boundary','A turn.failed event also carries a cumulative boundary, even when it is the only event.',
      subsets([event(3,9,{type:'turn.failed'}),older])],
    ['paused_boundary','A turn.paused snapshot must not disappear from boundary accounting.', [[{...older,type:'turn.paused'}]]],
    ['sequence_order','Within a scoped turn, use the latest sequence, not timestamp or array position. Do not sum cumulative snapshots.',
      subsets([older, event(2,7,{at:1}), event(4,6,{turnId:'noise'})], 2)],
    ['owner_scope','Equal turn and session identifiers under two different users are distinct.', scope('userId')],
    ['session_scope','Equal turn identifiers in two different sessions are distinct.', scope('sessionId')],
    ['turn_scope','Two turns in one session must remain distinct.', scope('turnId')],
    ['window_boundary','In a date window, count distinct boundary turns but sum only model.phase usage in the window. Use the documented flat event fields.',
      subsets([event(1,3,{type:'model.phase'}),event(2,5,{type:'model.phase'}),event(3,8)],2),20],
    ['counter_domain','Do not coerce text to a number or accept negative token counters.', [[event(1,'7')],[event(1,-3)]]],
  ]
}

function cases(id) {
  if (id === ledger) return ledgerChecks()
  if (id === cache) return [
    ['missing_read','Missing cache counters are unknown, not measured zero.', [[{promptTokens:8}]], {readReported:false,writeReported:false,hitRate:null}],
    ['zero_write','An explicit zero is a reported cache write.', [[{promptTokens:8,cacheCreationTokens:0}]], {readReported:false,writeReported:true,hitRate:null}],
    ['partition','A measured miss count can determine the missing hit count.', [[{promptTokens:8,cacheMissTokens:2}]], {readReported:true,writeReported:false,hitRate:75}],
    ['inconsistent','Reject a hit/miss partition that does not sum to the input.', [[{promptTokens:8,cacheMissTokens:1,cacheHitTokens:1}]], {readReported:false,writeReported:false,hitRate:null}],
  ]
  if (id === intervals) return [
    ['touching','Closed intervals share their endpoint.', [[[1,4],[4,5]],[[4,5],[1,4]]], true],
    ['containment','Containment is symmetric.', [[[2,3],[1,5]],[[1,5],[2,3]]], true],
    ['disjoint','Strictly separated intervals have no common point.', [[[-3,-1],[0,4]]], false],
  ]
  return []
}

const files = new Map([[ledger,'ledger'],[cache,'cache'],[intervals,'interval']])
export const hasProbes = id => files.has(id)

function evaluate(id, api, sample, spec) {
  const args = structuredClone(sample)
  const expected = id === ledger ? expectedLedger(sample,spec) : spec
  const actual = id === ledger ? api.aggregate(args, { since:spec ?? null })
    : id === cache ? api.classify(...args) : api.overlaps(...args)
  return isDeepStrictEqual(actual, expected) && isDeepStrictEqual(args, sample)
}

function canonical(id, variants) {
  const checks = cases(id)
  if (!checks.length || !Array.isArray(variants) || variants.length !== checks.length) return null
  const failed = [], witnesses = {}
  for (const [i, [key,, inputs]] of checks.entries()) {
    const index = variants[i]
    if (!Number.isInteger(index) || index < -1 || index >= inputs.length) return null
    if (index !== -1) {
      failed.push(key)
      witnesses[key] = inputs[index]
    }
  }
  return { total:checks.length, failed, witnesses, variants }
}

export function runProbes(id, api) {
  const variants = cases(id).map(([, , inputs, spec]) => inputs.findIndex(input => {
    try { return !evaluate(id,api,input,spec) } catch { return true }
  }))
  return canonical(id, variants)
}

export function parseProbeResult(id, output) {
  try {
    if (typeof output !== 'string' || output.length > 8192) return null
    return canonical(id, JSON.parse(output)?.variants)
  } catch { return null }
}

export function probeAdvice(id, data) {
  const result = canonical(id, data?.variants)
  if (!result?.failed.length) return ''
  const checks = cases(id)
  return result.failed.slice(0, 4).map(key => {
    const [,rule,,spec] = checks.find(entry => entry[0] === key)
    const options = id === ledger && spec != null ? ' since=' + spec : ''
    return 'Reproduced ' + key + ': ' + rule + ' Synthetic example' + options + ': ' + JSON.stringify(result.witnesses[key])
  }).join('\n')
}

export function compareProbes(before, after) {
  if (!before || !after || before.total !== after.total) return { verdict:'inconclusive' }
  const fixed = before.failed.filter(key => !after.failed.includes(key))
  const regressed = after.failed.filter(key => !before.failed.includes(key))
  const unresolved = before.failed.filter(key => after.failed.includes(key))
  return { fixed, regressed, unresolved, verdict: regressed.length ? 'regressed' : fixed.length ? 'improved' : 'unchanged' }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const id = process.argv[2]
  if (!files.has(id)) throw new Error('Unsupported contract')
  const api = await import(pathToFileURL(path.resolve('src', files.get(id) + '.js')).href)
  process.stdout.write(JSON.stringify(runProbes(id,api)))
}
