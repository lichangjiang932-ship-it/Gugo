import { addMoney, createMoney, formatMoney } from '../money.js'

export function summarizeInvoices(invoices = [], currency = 'USD') {
  let grandTotal = createMoney(0, currency)
  let totalTax = createMoney(0, currency)
  for (const inv of invoices) {
    grandTotal = addMoney(grandTotal, inv.total)
    totalTax = addMoney(totalTax, inv.tax)
  }
  return {
    count: invoices.length,
    currency,
    grandTotal,
    totalTax,
    formattedGrandTotal: formatMoney(grandTotal),
  }
}
