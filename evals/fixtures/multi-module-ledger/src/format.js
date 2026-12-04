export function formatSummary(totals = {}) {
  return Object.entries(totals)
    .map(([currency, amount]) => `${currency}: ${amount}`)
    .join('\n')
}
