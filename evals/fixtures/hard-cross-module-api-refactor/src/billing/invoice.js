import { addMoney, createMoney, multiplyMoney } from '../money.js'
import { validateLineItem } from '../validators.js'
import { applyDiscount } from './discounts.js'
import { computeTax } from './tax.js'

export function buildInvoice(order) {
  const currency = order.currency || 'USD'
  let subtotal = createMoney(0, currency)
  const lines = order.items.map((item) => {
    validateLineItem(item)
    const unit = createMoney(item.amount, item.currency || currency)
    const lineTotal = multiplyMoney(unit, item.quantity)
    subtotal = addMoney(subtotal, lineTotal)
    return {
      sku: item.sku,
      description: item.description,
      quantity: item.quantity,
      unitPrice: unit,
      lineTotal,
    }
  })
  const { discountAmount, afterDiscount } = applyDiscount(subtotal, order.discount)
  const tax = computeTax(afterDiscount, order.taxRate)
  const total = addMoney(afterDiscount, tax)
  return {
    orderId: order.orderId,
    currency,
    lines,
    subtotal,
    discountAmount,
    tax,
    total,
  }
}
