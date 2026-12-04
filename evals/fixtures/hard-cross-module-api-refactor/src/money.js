// Legacy floating-point money helpers — causes penny drift and ignores currency!
export function createMoney(amount, currency = 'USD') {
  return { amount: Number(amount), currency }
}

export function addMoney(a, b) {
  return { amount: a.amount + b.amount, currency: a.currency }
}

export function subtractMoney(a, b) {
  return { amount: a.amount - b.amount, currency: a.currency }
}

export function multiplyMoney(m, factor) {
  return { amount: m.amount * factor, currency: m.currency }
}

export function formatMoney(m) {
  const val = Number(m.amount).toFixed(2)
  return m.currency === 'USD' ? `$${val}` : `${m.currency} ${val}`
}
