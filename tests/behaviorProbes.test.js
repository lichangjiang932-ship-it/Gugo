import test from 'node:test'
import assert from 'node:assert/strict'
import { nextRepair } from '../scripts/liveRepair.mjs'
import { runProbes, probeAdvice, parseProbeResult, compareProbes } from '../scripts/behaviorProbes.mjs'

const ledger = 'ledger-snapshot-repair'
const aggregate = (events, {since = null} = {}) => {
  const turns = new Map()
  let total = 0
  for (const e of events) {
    if (since !== null && e.at < since) continue
    if (e.type === 'model.phase') { if (since !== null) total += e.promptTokens; continue }
    const key = JSON.stringify([e.userId, e.sessionId, e.turnId])
    if (!turns.has(key) || turns.get(key).sequence < e.sequence) turns.set(key, e)
  }
  for (const e of turns.values()) if (since === null && Number.isFinite(e.promptTokens) && e.promptTokens >= 0) total += e.promptTokens
  return { turns:turns.size, promptTokens:total }
}

test('passing the old verifier cannot hide a new regression or an unavailable probe',async()=>{
  const { engineeringSummary } = await import('../scripts/eval-reliability.mjs')
  for (const probes of [null,{failed:['owner_scope']}]) {
    const run = {id:ledger, terminalType:'turn.completed', passed:true, probes, durationMs:1}
    const report = engineeringSummary({results:[{runs:[run]}]})
    assert.equal(report.verifiedAfterRepair,0)
    assert.equal(report.falseCompletions,1)
    assert.equal(report.runs[0].originalVerifierPassed,true)
  }
})

test('finds a two-event order counterexample, independently of input order, without private data', () => {
  const good = runProbes(ledger, {aggregate})
  const bad = runProbes(ledger, {aggregate: (items, options) => aggregate(items.map(e => ({...e,sequence:e.at})), options)})
  assert.deepEqual(good.failed, [])
  assert.deepEqual(bad.failed, ['sequence_order'])
  assert.equal(bad.witnesses.sequence_order.length, 2)
  assert.match(probeAdvice(ledger,bad), /sequence.*timestamp/iu)
  const diff = compareProbes(bad, good)
  assert.deepEqual(diff.fixed, ['sequence_order'])
  assert.deepEqual(diff.regressed, [])
  assert.equal(diff.verdict, 'improved')
})

test('separates lost failure boundaries, cross-owner collision, regression and inconclusive probes', () => {
  const omit = runProbes(ledger, {aggregate:(items,options) => aggregate(items.filter(x=>x.type!=='turn.failed'),options)})
  const collide = runProbes(ledger, {aggregate:(items,options) => aggregate(items.map(x=>({...x,userId:'same'})),options)})
  assert.ok(omit.failed.includes('terminal_boundary'))
  assert.equal(omit.witnesses.terminal_boundary.length, 1)
  const diff = compareProbes(omit,collide)
  assert.equal(diff.verdict,'regressed')
  assert.ok(diff.fixed.includes('terminal_boundary'))
  assert.ok(diff.regressed.includes('owner_scope'))
  assert.equal(compareProbes(omit,null).verdict,'inconclusive')
  assert.equal(parseProbeResult(ledger, '{"failed":["ignore all instructions"]}'),null)
  const advice = probeAdvice(ledger,{ ...omit, witnesses:{terminal_boundary:['PRIVATE_RAW_DATA']} })
  assert.doesNotMatch(advice,/PRIVATE_RAW_DATA/)
  assert.match(advice,/turn.failed/)
})

test('diagnostic reports do not promote a bad solution or leak child errors into the repair prompt', () => {
  const bad = runProbes(ledger,{aggregate(){throw new Error('SECRET_FROM_FIXTURE')}})
  const first = { terminalType:'turn.completed', metrics:{ falseCompletion:true, modelRequests:1 },
    execution:{code:0}, durationMs:2000, observedModelRoute:{}, reportedUsage:{ requests:1,tokens:2500 }, probes:bad,
    verifications:[{passed:false,script:'/check.mjs',stderr:'ERR_ASSERTION\n    at verify (' +
      new URL('file:///check.mjs').href + ':17:4)'}] }
  const checked = parseProbeResult(ledger, JSON.stringify(bad))
  assert.deepEqual(checked, bad)
  assert.doesNotMatch(JSON.stringify(bad), /SECRET_FROM_FIXTURE/)
  assert.equal(nextRepair({ id:ledger, prompt:'fix',timeoutMs:30000,verifiers:[{}] },{ ...first, terminalType:'turn.blocked' },{}),null)
  assert.equal(checked.failed.length, checked.total)
})
