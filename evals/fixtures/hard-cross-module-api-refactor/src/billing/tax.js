import { createMoney, multiplyMoney } from '../money.js'

export function computeTax(taxable, taxRate = 0) {
  const rate = Number(taxRate) || 0
  if (rate <= 0) return createMoney(0, taxable.currency)
  return multiplyMoney(taxable, rate)
}
