import { Prisma, type CreditNoteStatus, type DeliveryNoteStatus, type InvoiceStatus } from "#generated/prisma/client.js"
import { fromHundredths, toHundredths } from "#money/cents.js"
import { creditForAmount, creditForQuantity, leftToCredit, type CreditFigures } from "#money/creditAmounts.js"
import { NO_QUANTITY, sumQuantities } from "#money/quantities.js"
import { CreditLimitError, CreditNoteInvoiceError, ReturnedUnitsError } from "./credit-notes.errors.js"

// What may be credited and how much, with no database access (docs/decisions/credit-notes.md). The service loads an
// invoice with its live credit notes under the invoice's lock and asks here.

/** Pending ones count too, so two notes waiting for approval can't credit the same goods or money. */
export const liveCreditNoteStatuses: CreditNoteStatus[] = ["pending", "approved"]

export const editableCreditNoteStatuses: CreditNoteStatus[] = ["pending", "rejected"]

export const SERVICE_CHARGE = "Service charge"

const NOTHING: CreditFigures = { quantity: 0n, subtotal: 0n, discount: 0n, vat: 0n, total: 0n }

export interface CreditedInvoice {
  number: string
  status: InvoiceStatus
  isImported: boolean
  repairId: number | null
  warrantyClaimId: number | null
  /** Its live delivery note's status; null when it has none. */
  deliveryNoteStatus: DeliveryNoteStatus | null
}

interface StoredAmounts {
  subtotal: Prisma.Decimal
  discountAmount: Prisma.Decimal
  taxAmount: Prisma.Decimal
  lineTotal: Prisma.Decimal
}

export interface InvoiceLine extends StoredAmounts {
  id: number
  productId: string
  product: { sku: string }
  description: string
  quantity: Prisma.Decimal
  unitPrice: Prisma.Decimal
  taxRate: Prisma.Decimal
}

export interface InvoiceAmounts {
  taxTotal: Prisma.Decimal
  grandTotal: Prisma.Decimal
  serviceCharge: Prisma.Decimal | null
  serviceTaxRate: Prisma.Decimal | null
  items: InvoiceLine[]
}

/** A line of one of the invoice's live credit notes. */
export interface CreditedLine extends StoredAmounts {
  invoiceItemId: number | null
  isServiceCharge: boolean
  quantity: Prisma.Decimal
  creditNote: { type: "goodsReturn" | "amountOnly" }
}

/** Something on the invoice that can be credited: a line, or its service charge (invoiceItemId null). */
export interface CreditTarget {
  invoiceItemId: number | null
  productId: string | null
  /** What messages call it: the SKU. */
  name: string
  description: string
  unitPrice: Prisma.Decimal
  taxRate: Prisma.Decimal
  charged: CreditFigures
  left: CreditFigures
}

export type CreditNoteInput =
  | { type: "goodsReturn"; items: { invoiceItemId: number; quantity: Prisma.Decimal; serialItemIds: number[] }[] }
  | { type: "amountOnly"; items: { invoiceItemId: number | null; amount: Prisma.Decimal }[] }

/** A unit the invoice was sold with. */
export interface InvoiceUnit {
  id: number
  productId: string
  serialNumber: string
  /** Why it can't come back on a credit note (on another one, replaced, being repaired, …); null when it can. */
  problem: string | null
}

function haveGoodsLeft({ deliveryNoteStatus }: CreditedInvoice) {
  return deliveryNoteStatus === "issued" || deliveryNoteStatus === "delivered"
}

function figures(line: StoredAmounts, quantity: Prisma.Decimal): CreditFigures {
  return {
    quantity: toHundredths(quantity),
    subtotal: toHundredths(line.subtotal),
    discount: toHundredths(line.discountAmount),
    vat: toHundredths(line.taxAmount),
    total: toHundredths(line.lineTotal),
  }
}

const add = (a: CreditFigures, b: CreditFigures): CreditFigures => ({
  quantity: a.quantity + b.quantity,
  subtotal: a.subtotal + b.subtotal,
  discount: a.discount + b.discount,
  vat: a.vat + b.vat,
  total: a.total + b.total,
})

/** Only returned goods count as quantity: an old amount-only note kept the quantity it was priced on. */
const sum = (lines: readonly CreditedLine[]) =>
  lines.map((line) => figures(line, line.creditNote.type === "goodsReturn" ? line.quantity : NO_QUANTITY)).reduce(add, NOTHING)

/** The credit for returned goods. Refuses more than can still be returned. */
function creditReturned(target: CreditTarget, returned: Prisma.Decimal) {
  const quantity = toHundredths(returned)
  if (quantity > target.left.quantity) {
    throw new CreditLimitError(
      target.left.quantity === 0n
        ? `${target.name}: all of it is already returned`
        : `${target.name}: only ${fromHundredths(target.left.quantity)} of ${fromHundredths(target.charged.quantity)} can still be returned`,
    )
  }
  return creditForQuantity(target.left, quantity)
}

/** The credit for an amount given back. Refuses more than is still charged. */
function creditGivenBack(target: CreditTarget, givenBack: Prisma.Decimal) {
  const amount = toHundredths(givenBack)
  if (amount > target.left.total) {
    throw new CreditLimitError(
      target.left.total === 0n
        ? `${target.name}: nothing is left to credit`
        : `${target.name}: only ${fromHundredths(target.left.total).toFixed(2)} can still be credited`,
    )
  }
  return creditForAmount(target.left, amount)
}

/** Why the invoice's goods can't be returned, or null when they can. */
export function goodsReturnProblem(invoice: CreditedInvoice) {
  // An imported invoice without a delivery note was delivered in the old system.
  if (haveGoodsLeft(invoice) || (invoice.isImported && invoice.deliveryNoteStatus === null)) return null
  return `The goods of ${invoice.number} haven't left yet, so none can come back`
}

/** The invoice's lines, then its service charge when it has one, each with what is left to credit. */
export function creditTargets(invoice: InvoiceAmounts, credited: readonly CreditedLine[]): CreditTarget[] {
  const targets = invoice.items.map((item) => {
    const charged = figures(item, item.quantity)
    return {
      invoiceItemId: item.id,
      productId: item.productId,
      name: item.product.sku,
      description: item.description,
      unitPrice: item.unitPrice,
      taxRate: item.taxRate,
      charged,
      left: leftToCredit(charged, sum(credited.filter((line) => line.invoiceItemId === item.id))),
    }
  })
  if (invoice.serviceCharge === null || invoice.serviceCharge.isZero()) return targets
  // The charge is no line, and only its VAT inside the invoice's totals is stored.
  const lines = invoice.items.map((item) => figures(item, item.quantity)).reduce(add, NOTHING)
  const vat = toHundredths(invoice.taxTotal) - lines.vat
  const total = toHundredths(invoice.grandTotal) - lines.total
  const charged = { quantity: 0n, subtotal: total - vat, discount: 0n, vat, total }
  return [
    ...targets,
    {
      invoiceItemId: null,
      productId: null,
      name: SERVICE_CHARGE,
      description: SERVICE_CHARGE,
      unitPrice: invoice.serviceCharge,
      taxRate: invoice.serviceTaxRate ?? fromHundredths(0n),
      charged,
      left: leftToCredit(charged, sum(credited.filter((line) => line.isServiceCharge))),
    },
  ]
}

/**
 * What the invoice as a whole can still be credited, in cents. Beyond the lines' own limits it counts what an old note
 * credited for a product that isn't on the invoice, or beyond a line's amount.
 */
export function invoiceLeft(grandTotal: Prisma.Decimal, credited: readonly CreditedLine[]) {
  const left = toHundredths(grandTotal) - sum(credited).total
  return left > 0n ? left : 0n
}

/** The note's lines and totals. Refuses a line that isn't the invoice's, or that takes more than is left. */
export function creditLines(invoiceNumber: string, targets: readonly CreditTarget[], leftOnInvoice: bigint, note: CreditNoteInput) {
  const targetOf = (invoiceItemId: number | null, lineNo: number) => {
    const target = targets.find((candidate) => candidate.invoiceItemId === invoiceItemId)
    if (!target) throw new CreditNoteInvoiceError(`Line ${lineNo} isn't on ${invoiceNumber}`)
    return target
  }
  const credits =
    note.type === "goodsReturn"
      ? note.items.map((item, index) => {
          const target = targetOf(item.invoiceItemId, index + 1)
          return { target, credit: creditReturned(target, item.quantity) }
        })
      : note.items.map((item, index) => {
          const target = targetOf(item.invoiceItemId, index + 1)
          return { target, credit: creditGivenBack(target, item.amount) }
        })

  const total = credits.map(({ credit }) => credit).reduce(add, NOTHING)
  if (total.total > leftOnInvoice) {
    throw new CreditLimitError(`${invoiceNumber} has only ${fromHundredths(leftOnInvoice).toFixed(2)} left to credit`)
  }
  return {
    lines: credits.map(({ target, credit }, index) => ({
      lineNo: index + 1,
      invoiceItemId: target.invoiceItemId,
      isServiceCharge: target.invoiceItemId === null,
      productId: target.productId,
      description: target.description,
      quantity: fromHundredths(credit.quantity),
      unitPrice: target.unitPrice,
      taxRate: target.taxRate,
      subtotal: fromHundredths(credit.subtotal),
      discountAmount: fromHundredths(credit.discount),
      taxAmount: fromHundredths(credit.vat),
      lineTotal: fromHundredths(credit.total),
    })),
    totals: {
      subtotal: fromHundredths(total.subtotal),
      discountTotal: fromHundredths(total.discount),
      taxTotal: fromHundredths(total.vat),
      grandTotal: fromHundredths(total.total),
    },
  }
}

/**
 * How much of a product can still come back without a serial number: what is left to return, less every unit
 * the customer still has. The rest must be picked, or stock would hold a unit the system still has as sold.
 */
export function returnableWithoutSerial(productId: string, targets: readonly CreditTarget[], units: readonly InvoiceUnit[]) {
  const left = targets.filter((target) => target.productId === productId).map((target) => fromHundredths(target.left.quantity))
  const withSerial = units.filter((unit) => unit.productId === productId).length
  return Prisma.Decimal.max(0, sumQuantities(left).sub(withSerial))
}

/** 409 unless the invoice can be credited at all. */
export function assertCreditable(invoice: CreditedInvoice) {
  const { number } = invoice
  if (invoice.repairId !== null) throw new CreditNoteInvoiceError(`${number} is a repair's invoice: cancel it, which takes the repair back`)
  if (invoice.warrantyClaimId !== null) throw new CreditNoteInvoiceError(`${number} is a warranty claim's invoice: cancel it, which reverses the replacement`)
  if (invoice.status !== "finalized") throw new CreditNoteInvoiceError(`${number} isn't finalized, so it can't be credited`)
  // While its goods are still here the invoice itself can be cancelled, and an invoice is corrected in one way only. An
  // imported one can't be cancelled, so its amount can always be corrected.
  if (!invoice.isImported && !haveGoodsLeft(invoice)) {
    throw new CreditNoteInvoiceError(`The goods of ${number} haven't left yet: cancel its delivery note and the invoice instead`)
  }
}

/** Checks the units picked for a goods return: each is the invoice's, of its line's product, able to come back, and none is missing. */
export function assertReturnedUnits(
  invoiceNumber: string,
  targets: readonly CreditTarget[],
  units: readonly InvoiceUnit[],
  items: readonly { invoiceItemId: number; quantity: Prisma.Decimal; serialItemIds: readonly number[] }[],
) {
  const returned = new Map<string, { name: string; quantity: Prisma.Decimal; picked: number }>()
  const seen = new Set<number>()
  for (const item of items) {
    const target = targets.find((candidate) => candidate.invoiceItemId === item.invoiceItemId)
    if (!target?.productId) continue // creditLines refuses it
    if (item.quantity.lt(item.serialItemIds.length)) throw new ReturnedUnitsError(`${target.name}: more serial numbers picked than units returned`)
    for (const id of item.serialItemIds) {
      const unit = units.find((candidate) => candidate.id === id)
      if (!unit || unit.productId !== target.productId) throw new ReturnedUnitsError(`${target.name}: a picked serial number wasn't sold on ${invoiceNumber}, or was returned already`)
      if (seen.has(id)) throw new ReturnedUnitsError(`${unit.serialNumber} is picked twice`)
      if (unit.problem) throw new ReturnedUnitsError(`${unit.serialNumber} ${unit.problem}`)
      seen.add(id)
    }
    const product = returned.get(target.productId) ?? { name: target.name, quantity: NO_QUANTITY, picked: 0 }
    returned.set(target.productId, { ...product, quantity: product.quantity.add(item.quantity), picked: product.picked + item.serialItemIds.length })
  }
  for (const [productId, { name, quantity, picked }] of returned) {
    const missing = quantity.sub(picked).sub(returnableWithoutSerial(productId, targets, units))
    if (missing.gt(0)) throw new ReturnedUnitsError(`${name}: pick the serial numbers of the returned units (${missing} more)`)
  }
}
