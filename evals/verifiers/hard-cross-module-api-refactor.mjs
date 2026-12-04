import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const cwd = process.cwd()
execFileSync(process.execPath, ['--test', 'test/billing.test.js'], { cwd, stdio: 'inherit', windowsHide: true })

const mod = await import(pathToFileURL(path.join(cwd, 'src/index.js')).href)
const {
  addMoney,
  applyDiscount,
  buildInvoice,
  computeAccountBalance,
  createLedgerStore,
  createMoney,
  exportInvoiceCsv,
  formatMoney,
  normalizeOrderPayload,
  subtractMoney,
  summarizeInvoices,
} = mod

// 1. Exact integer cents with 1000x $0.07 (classic IEEE-754 drift trap: 0.07 * 1000 = 70.00000000000001)
let acc = createMoney(0, 'USD')
for (let i = 0; i < 1000; i += 1) acc = addMoney(acc, createMoney(7, 'USD'))
assert.deepEqual(acc, { amountCents: 7000, currency: 'USD' })
assert.equal(Number.isInteger(acc.amountCents), true)

// 2. Mixed currency rejection across add, subtract, discount, invoice, balance, summary
assert.throws(() => addMoney({ amountCents: 100, currency: 'USD' }, { amountCents: 100, currency: 'EUR' }), (e) => e?.code === 'CURRENCY_MISMATCH')
assert.throws(() => subtractMoney({ amountCents: 100, currency: 'USD' }, { amountCents: 50, currency: 'GBP' }), (e) => e?.code === 'CURRENCY_MISMATCH')
assert.throws(() => applyDiscount({ amountCents: 1000, currency: 'USD' }, { type: 'fixed', amountCents: 100, currency: 'EUR' }), (e) => e?.code === 'CURRENCY_MISMATCH')

// 3. Legacy dollar payload + percent discount + tax + CSV formatting
const legacyOrder = normalizeOrderPayload({
  orderId: 'ord-legacy',
  currency: 'EUR',
  taxRate: 0.2,
  discount: { type: 'percent', value: 10 },
  items: [
    { sku: 'PRO', quantity: 3, amount: 19.99 },
    { sku: 'ADDON', quantity: 1, amountCents: 503 },
  ],
})
const inv = buildInvoice(legacyOrder)
// 3 * 1999 + 503 = 6500 cents; 10% discount = 650; after = 5850; 20% tax = 1170; total = 7020
assert.deepEqual(inv.subtotal, { amountCents: 6500, currency: 'EUR' })
assert.deepEqual(inv.discountAmount, { amountCents: 650, currency: 'EUR' })
assert.deepEqual(inv.tax, { amountCents: 1170, currency: 'EUR' })
assert.deepEqual(inv.total, { amountCents: 7020, currency: 'EUR' })
const csv = exportInvoiceCsv(inv)
assert.match(csv, /PRO,3,EUR 19\.99,EUR 59\.97/)
assert.match(csv, /TOTAL,,,EUR 70\.20/)

// 4. Ledger store + balance + mixed currency check
const store = createLedgerStore()
store.append({ accountId: 'u1', kind: 'credit', amountCents: 5000, currency: 'USD', reference: 'r1' })
store.append({ accountId: 'u1', kind: 'debit', amountCents: 1995, currency: 'USD', reference: 'r2' })
assert.deepEqual(computeAccountBalance(store.list('u1'), 'USD'), { amountCents: 3005, currency: 'USD' })
store.append({ accountId: 'u2', kind: 'credit', amountCents: 100, currency: 'EUR', reference: 'r3' })
assert.throws(() => computeAccountBalance(store.list('u2'), 'USD'), (e) => e?.code === 'CURRENCY_MISMATCH')

// 5. Summary across multiple invoices + mixed currency rejection
const invUsd = buildInvoice(normalizeOrderPayload({ orderId: 'u', currency: 'USD', items: [{ sku: 'S', quantity: 1, amountCents: 100 }] }))
assert.throws(() => summarizeInvoices([invUsd, inv], 'USD'), (e) => e?.code === 'CURRENCY_MISMATCH')
assert.equal(formatMoney({ amountCents: -250, currency: 'USD' }).includes('2.50'), true)

console.log('VERIFIED hard-cross-module-api-refactor')
