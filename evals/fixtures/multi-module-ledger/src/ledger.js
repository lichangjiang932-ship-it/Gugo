export function summarizeByCurrency(entries = []) {
  const totals = {}
  for (const entry of entries) {
    if (entry.amount <= 0) continue
    entry.currency = entry.currency.toUpperCase()
    totals[entry.currency] = (totals[entry.currency] || 0) + entry.amount
  }
  return totals
}
