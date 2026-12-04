import test from 'node:test'
import assert from 'node:assert/strict'
import { parseEntries } from '../src/parser.js'
import { summarizeByCurrency } from '../src/ledger.js'
import { formatSummary } from '../src/format.js'

test('parses valid entries, groups by currency with refunds, and formats sorted summary', () => {
  const raw = [
    { currency: 'usd', amount: 12.5 },
    { currency: 'EUR', amount: 10 },
    { currency: 'USD', amount: -2.5 },
    { currency: 'USD', amount: Number.NaN },
    null,
    { currency: '', amount: 5 },
  ]
  const snapshot = structuredClone(raw)
  const parsed = parseEntries(raw)
  assert.deepEqual(raw, snapshot)
  assert.equal(parsed.length, 3)

  const totals = summarizeByCurrency(parsed)
  assert.deepEqual(totals, { USD: 10, EUR: 10 })
  assert.equal(formatSummary(totals), 'EUR: 10.00\nUSD: 10.00')
})
