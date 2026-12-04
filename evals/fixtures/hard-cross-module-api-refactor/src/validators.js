import { billingError } from './errors.js'

export function validateLineItem(item) {
  if (!item || typeof item !== 'object') {
    throw billingError('INVALID_LINE_ITEM', 'Line item must be an object')
  }
  if (!String(item.sku || '').trim()) {
    throw billingError('INVALID_LINE_ITEM', 'Line item requires sku')
  }
  if (!Number.isInteger(item.quantity) || item.quantity < 1) {
    throw billingError('INVALID_LINE_ITEM', 'Line item quantity must be a positive integer')
  }
  if (typeof item.amount !== 'number' || !Number.isFinite(item.amount) || item.amount < 0) {
    throw billingError('INVALID_LINE_ITEM', 'Line item amount must be a non-negative finite number')
  }
  return true
}
