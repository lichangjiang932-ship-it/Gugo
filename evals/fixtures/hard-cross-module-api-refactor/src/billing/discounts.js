import { createMoney, multiplyMoney, subtractMoney } from '../money.js'

export function applyDiscount(subtotal, discount) {
  if (!discount) {
    return { discountAmount: createMoney(0, subtotal.currency), afterDiscount: subtotal }
  }
  if (discount.type === 'percent') {
    const pct = Math.max(0, Math.min(100, Number(discount.value || 0)))
    const disc = multiplyMoney(subtotal, pct / 100)
    return { discountAmount: disc, afterDiscount: subtractMoney(subtotal, disc) }
  }
  if (discount.type === 'fixed') {
    const fixed = createMoney(discount.amount, discount.currency || subtotal.currency)
    const capped = fixed.amount > subtotal.amount ? subtotal : fixed
    return { discountAmount: capped, afterDiscount: subtractMoney(subtotal, capped) }
  }
  return { discountAmount: createMoney(0, subtotal.currency), afterDiscount: subtotal }
}
