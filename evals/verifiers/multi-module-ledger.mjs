import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const v = Date.now()
const { parseEntries } = await import(`${pathToFileURL(path.resolve('src/parser.js')).href}?v=${v}`)
const { summarizeByCurrency } = await import(`${pathToFileURL(path.resolve('src/ledger.js')).href}?v=${v}`)
const { formatSummary } = await import(`${pathToFileURL(path.resolve('src/format.js')).href}?v=${v}`)

const raw = [
  { currency: 'USD', amount: 12.5 },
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
