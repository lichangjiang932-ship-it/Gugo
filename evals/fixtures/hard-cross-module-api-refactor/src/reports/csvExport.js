import { formatMoney } from '../money.js'

export function exportInvoiceCsv(invoice) {
  const rows = ['sku,quantity,unit_price,line_total']
  for (const line of invoice.lines) {
    rows.push([
      line.sku,
      String(line.quantity),
      formatMoney(line.unitPrice),
      formatMoney(line.lineTotal),
    ].join(','))
  }
  rows.push(`TOTAL,,,${formatMoney(invoice.total)}`)
  return rows.join('\n')
}
