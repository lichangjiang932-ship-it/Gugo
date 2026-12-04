import { addMoney, createMoney, subtractMoney } from '../money.js'

export function computeAccountBalance(entries = [], currency = 'USD') {
  let total = createMoney(0, currency)
  for (const entry of entries) {
    const val = createMoney(entry.amount, entry.currency || currency)
    total = entry.kind === 'credit' ? addMoney(total, val) : subtractMoney(total, val)
  }
  return total
}
