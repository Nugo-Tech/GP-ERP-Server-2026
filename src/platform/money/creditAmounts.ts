// How much a credit note gives back on an invoice line.
//
// The rules and why: docs/decisions/credit-notes.md. In short: a credit is a share of what is still left of the line's
// STORED amounts, never worked out from its unit price. Each credit takes its share of the remainder, rounded half up,
// and the last one takes all of it, so crediting a line in any number of notes comes to exactly what was charged.
//
// This file is copied, character for character, into the client (GP-ERP-Client/src/pages/MoneyDocuments/creditAmounts.ts),
// which uses it to preview the figures the server will save. Change both together, or the client's check:amounts fails.
// No imports, so it runs the same anywhere. Money is whole cents and quantities hundredths of a unit, never a floating-point number.

/** A line's (or the service charge's) amounts: as charged, credited so far, left to credit, or one credit. */
export interface CreditFigures {
  quantity: bigint
  subtotal: bigint
  discount: bigint
  vat: bigint
  /** subtotal − discount + vat */
  total: bigint
}

const atLeastZero = (value: bigint) => (value > 0n ? value : 0n)
const atMost = (value: bigint, limit: bigint) => (value < limit ? value : limit)

/** part ÷ whole of `value`, rounded half up. None is negative, and whole is never 0. */
function share(value: bigint, part: bigint, whole: bigint): bigint {
  return (value * part * 2n + whole) / (2n * whole)
}

/**
 * What can still be credited: charged − credited. Old notes were priced on their own and a few credited more than was
 * charged, so nothing goes below 0 and the figures still add up.
 */
export function leftToCredit(charged: CreditFigures, credited: CreditFigures): CreditFigures {
  const total = atLeastZero(charged.total - credited.total)
  const vat = atMost(atLeastZero(charged.vat - credited.vat), total)
  const discount = atLeastZero(charged.discount - credited.discount)
  return { quantity: atLeastZero(charged.quantity - credited.quantity), subtotal: total - vat + discount, discount, vat, total }
}

/** Goods returned: `quantity` units' share of what is left. The last units take all of it. 0 < quantity ≤ left.quantity. */
export function creditForQuantity(left: CreditFigures, quantity: bigint): CreditFigures {
  if (quantity <= 0n || quantity > left.quantity) throw new Error(`Can't credit ${quantity} of ${left.quantity}`)
  const subtotal = share(left.subtotal, quantity, left.quantity)
  const discount = share(left.discount, quantity, left.quantity)
  const vat = share(left.vat, quantity, left.quantity)
  return { quantity, subtotal, discount, vat, total: subtotal - discount + vat }
}

/** An amount only, VAT included: split into VAT and discount as what is left is. No goods. 0 < total ≤ left.total. */
export function creditForAmount(left: CreditFigures, total: bigint): CreditFigures {
  if (total <= 0n || total > left.total) throw new Error(`Can't credit ${total} of ${left.total}`)
  const vat = share(left.vat, total, left.total)
  const discount = share(left.discount, total, left.total)
  return { quantity: 0n, subtotal: total - vat + discount, discount, vat, total }
}
