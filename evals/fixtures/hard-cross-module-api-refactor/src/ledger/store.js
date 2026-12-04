export function createLedgerStore() {
  const entries = []
  return {
    append(entry) {
      const record = {
        id: `led-${entries.length + 1}`,
        accountId: String(entry.accountId || ''),
        kind: entry.kind === 'credit' ? 'credit' : 'debit',
        amount: entry.amount,
        currency: entry.currency || 'USD',
        reference: String(entry.reference || ''),
      }
      entries.push(record)
      return { ...record }
    },
    list(accountId = null) {
      return (accountId ? entries.filter((e) => e.accountId === accountId) : entries)
        .map((e) => ({ ...e }))
    },
  }
}
