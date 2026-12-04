import { billingError } from '../errors.js'

// Public ingest accepts either legacy { amount } (dollars) or new { amountCents, currency }.
export function normalizeLineItem(raw = {}) {
  if (!raw || typeof raw !== 'object') {
    throw billingError('INVALID_PAYLOAD', 'Payload item must be an object')
  }
  return {
    sku: String(raw.sku || '').trim(),
    description: String(raw.description || '').trim(),
    quantity: Number.isInteger(raw.quantity) ? raw.quantity : 1,
    amount: Number(raw.amount),
    currency: String(raw.currency || 'USD').trim().toUpperCase(),
  }
}

export function normalizeOrderPayload(payload = {}) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) {
    throw billingError('INVALID_PAYLOAD', 'Order payload requires items array')
  }
  return {
    orderId: String(payload.orderId || '').trim(),
    currency: String(payload.currency || 'USD').trim().toUpperCase(),
    taxRate: Number(payload.taxRate || 0),
    discount: payload.discount || null,
    items: payload.items.map((item) => normalizeLineItem({
      ...item,
      currency: item?.currency || payload.currency || 'USD',
    })),
  }
}
