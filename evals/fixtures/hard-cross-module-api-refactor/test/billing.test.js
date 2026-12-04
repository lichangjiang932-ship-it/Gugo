import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addMoney,
  buildInvoice,
  computeAccountBalance,
  createLedgerStore,
  createMoney,
  exportInvoiceCsv,
  formatMoney,
  normalizeOrderPayload,
  summarizeInvoices,
} from '../src/index.js'

test('money arithmetic uses exact integer amountCents with zero penny drift', () => {
  const a = createMoney(10, 'USD')
  const b = createMoney(20, 'USD')
  assert.deepEqual(addMoney(a, b), { amountCents: 30, currency: 'USD' })
  assert.equal(formatMoney({ amountCents: 1234, currency: 'USD' }), '$12.34')
  assert.equal(formatMoney({ amountCents: 1234, currency: 'EUR' }), 'EUR 12.34')
})

test('mixed-currency arithmetic throws CURRENCY_MISMATCH', () => {
  assert.throws(
    () => addMoney({ amountCents: 100, currency: 'USD' }, { amountCents: 100, currency: 'EUR' }),
    (err) => err?.code === 'CURRENCY_MISMATCH',
  )
})

test('legacy dollar payload ingests accurately into integer amountCents and computes invoice + CSV', () => {
  const order = normalizeOrderPayload({
    orderId: 'ord-1',
    currency: 'USD',
    taxRate: 0.1,
    items: [
      { sku: 'A', quantity: 1, amount: 0.1 },
      { sku: 'B', quantity: 1, amount: 0.2 },
    ],
  })
  const invoice = buildInvoice(order)
  assert.deepEqual(invoice.subtotal, { amountCents: 30, currency: 'USD' })
  assert.deepEqual(invoice.tax, { amountCents: 3, currency: 'USD' })
  assert.deepEqual(invoice.total, { amountCents: 33, currency: 'USD' })
  const csv = exportInvoiceCsv(invoice)
  assert.match(csv, /A,1,\$0\.10,\$0\.10/)
  assert.match(csv, /TOTAL,,,\$0\.33/)
})

test('ledger store and balance track integer cents accurately', () => {
  const store = createLedgerStore()
  store.append({ accountId: 'acc-1', kind: 'credit', amountCents: 1000, currency: 'USD', reference: 'dep' })
  store.append({ accountId: 'acc-1', kind: 'debit', amountCents: 255, currency: 'USD', reference: 'fee' })
  const bal = computeAccountBalance(store.list('acc-1'), 'USD')
  assert.deepEqual(bal, { amountCents: 745, currency: 'USD' })

  const summary = summarizeInvoices([
    buildInvoice(normalizeOrderPayload({ orderId: 'o1', items: [{ sku: 'X', quantity: 1, amountCents: 700 }] })),
    buildInvoice(normalizeOrderPayload({ orderId: 'o2', items: [{ sku: 'Y', quantity: 1, amountCents: 300 }] })),
  ], 'USD')
  assert.deepEqual(summary.grandTotal, { amountCents: 1000, currency: 'USD' })
  assert.equal(summary.formattedGrandTotal, '$10.00')
})
