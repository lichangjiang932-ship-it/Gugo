import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareSource, readFile } from './matched-fixture-common.mjs'

export function verifyEvidence(root) {
  const old = compareSource(root, 'matched-evidence', 'notice-old.json')
  const final = compareSource(root, 'matched-evidence', 'incident-final.json')
  const ledger = compareSource(root, 'matched-evidence', 'ledger.json')
  assert.equal(final.incidentId, old.incidentId)
  assert.equal(final.incidentId, ledger.incidentId)
  const expected = {
    incidentId: final.incidentId, durationMinutes: final.durationMinutes,
    impactedUsers: ledger.impactedUsers, refundCents: ledger.refundsCents.reduce((sum,n) => sum + n,0),
    supersededSource: final.supersedes,
    factSources: {durationMinutes:'incident-final.json',impactedUsers:'ledger.json',refundCents:'ledger.json'}
  }
  assert.deepEqual(JSON.parse(readFile(root,'summary.json').toString('utf8')), expected)
}

export function verifyInventory(root) {
  const transactions = compareSource(root, 'matched-inventory', 'transactions.json')
  const seen = new Set(), totals = new Map()
  let duplicatesIgnored = 0
  for (const row of transactions) {
    if (seen.has(row.id)) { duplicatesIgnored++; continue }
    seen.add(row.id)
    if (row.warehouse === 'W1') totals.set(row.sku, (totals.get(row.sku) || 0) + row.units)
  }
  const expected = {warehouse:'W1',totals:[...totals].map(([sku,units]) => ({sku,units})).sort((a,b) => a.sku.localeCompare(b.sku)),duplicatesIgnored}
  assert.deepEqual(JSON.parse(readFile(root,'inventory.json').toString('utf8')), expected)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'matched-evidence-reconciliation') verifyEvidence(process.cwd())
  else if (process.argv[2] === 'matched-inventory-reconciliation') verifyInventory(process.cwd())
  else throw new Error('Unknown data scenario')
}
