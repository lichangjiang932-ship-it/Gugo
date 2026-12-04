export function parseEntries(rows = []) {
  return rows.map((row) => ({
    currency: row.currency.trim().toUpperCase(),
    amount: Number(row.amount),
  }))
}
