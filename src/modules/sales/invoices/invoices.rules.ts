import type { InvoicePaymentMethod, InvoiceStatus, Prisma, SalesDocumentType } from "#generated/prisma/client.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { NO_QUANTITY } from "#money/quantities.js"
import { InvoiceCancelRequestedError, InvoiceNotDraftError, RepairInvoiceError, WarrantyInvoiceError } from "./invoices.errors.js"

// Plain rules with no database access, so invoices.rules.test.ts can check them directly. Also used by repair and
// warranty claims' invoices.

/** Until finalized, an invoice can be edited and scanned (docs/decisions/document-lifecycles.md rule 9). */
export const editableStatuses: InvoiceStatus[] = ["draft", "prepared"]

export const cancelledInvoiceStatuses: InvoiceStatus[] = ["cancelled", "cancelledAfterPrepared", "cancelledAfterFinalized"]

/** The Admin → Approvals screen that says whether cancelling a finalized invoice needs approval. */
export const CANCEL_SCREEN = "INVOICE_CANCELLATIONS"

/**
 * The scanned units an invoice and its delivery note show: the ones still on it, and the ones that came back on an
 * approved credit note (their picks are released), since both documents printed them.
 */
export const shownPicks = {
  isDeleted: false,
  OR: [
    { releasedAt: null },
    { creditNoteUnits: { some: { isDeleted: false, creditNoteItem: { isDeleted: false, creditNote: { status: "approved" } } } } },
  ],
} satisfies Prisma.InvoiceSerialItemWhereInput

/** An invoice's delivery note that isn't cancelled: at most one (DeliveryNote_invoiceId_live_key). */
export const liveDeliveryNotes = {
  where: { status: { not: "cancelled" } },
  select: { deliveryNoteNumber: true },
} satisfies Prisma.Invoice$deliveryNotesArgs

export interface StockNeed {
  productId: string
  quantity: Prisma.Decimal
}

export interface StockLevel {
  id: string
  sku: string
  stockAvailable: Prisma.Decimal
}

/**
 * Why the payment fields don't fit, as { field: message }. A repair's or warranty claim's invoice may have no payment
 * method: it may be free.
 */
export function paymentProblems(type: SalesDocumentType, method: InvoicePaymentMethod | null, details: string | null) {
  const problems: Record<string, string> = {}
  if (!method && type === "sales") problems.paymentMethod = "Choose the payment method"
  if (details && method !== "cheque" && method !== "bankTransfer") {
    problems.paymentDetails = "Only for a cheque or a bank transfer"
  }
  return problems
}

/** 400 with every payment problem, each under its field. */
export function assertPayment(type: SalesDocumentType, method: InvoicePaymentMethod | null, details: string | null) {
  const problems = paymentProblems(type, method, details)
  if (Object.keys(problems).length > 0) throw new BadRequestError(Object.values(problems).join(". "), { fields: problems })
}

/** The status a cancelled invoice gets: it says the stage it was cancelled at. */
export function cancelledStatusOf(status: InvoiceStatus): InvoiceStatus {
  if (status === "finalized") return "cancelledAfterFinalized"
  if (status === "prepared") return "cancelledAfterPrepared"
  return "cancelled"
}

/**
 * The quantity of each product the lines need, added up (a product may be on more than one line), in product id
 * order, so stock rows are always locked in the same order.
 */
export function quantitiesByProduct(lines: readonly StockNeed[]): StockNeed[] {
  const totals = new Map<string, Prisma.Decimal>()
  for (const { productId, quantity } of lines) totals.set(productId, (totals.get(productId) ?? NO_QUANTITY).add(quantity))
  return [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([productId, quantity]) => ({ productId, quantity }))
}

/** Whether two sets of lines need the same goods: what the item preparer prepared is products and quantities. */
export function sameGoods(a: readonly StockNeed[], b: readonly StockNeed[]) {
  const before = quantitiesByProduct(a)
  const after = quantitiesByProduct(b)
  return before.length === after.length && before.every((need, i) => need.productId === after[i]!.productId && need.quantity.eq(after[i]!.quantity))
}

/** The products that don't have enough available. Empty when every line can be met. */
export function stockShortages(needs: readonly StockNeed[], levels: readonly StockLevel[]) {
  const byId = new Map(levels.map((level) => [level.id, level]))
  return needs.flatMap(({ productId, quantity }) => {
    const level = byId.get(productId)
    const available = level?.stockAvailable ?? NO_QUANTITY
    return quantity.gt(available) ? [{ productId, sku: level?.sku ?? productId, needed: quantity.toNumber(), available: available.toNumber() }] : []
  })
}

/** The date `months` later; a day the month doesn't have becomes its last (31 Jan + 1 month → 28/29 Feb). */
export function addMonths(day: Date, months: number) {
  const target = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + months, 1))
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
  target.setUTCDate(Math.min(day.getUTCDate(), lastDay))
  return target
}

/**
 * 404 when there is no invoice, 409 for a repair's or warranty claim's: those have pages and actions of their own, and the
 * code tells a link that knows only the invoice's id (a unit's, a claim's old invoice) which one to open.
 */
export function assertSalesInvoice<Invoice extends { repairId: number | null; warrantyClaimId: number | null }>(
  invoice: Invoice | null,
  id: number,
): asserts invoice is Invoice {
  if (!invoice) throw new NotFoundError("Invoice", String(id))
  if (invoice.repairId !== null) throw new RepairInvoiceError(id)
  if (invoice.warrantyClaimId !== null) throw new WarrantyInvoiceError(id)
}

/** 409 once the invoice is finalized or cancelled, or while a request to cancel it waits. */
export function assertEditableInvoice(invoice: { status: InvoiceStatus; cancelRequestedAt: Date | null }, id: number) {
  if (!editableStatuses.includes(invoice.status)) throw new InvoiceNotDraftError(id)
  if (invoice.cancelRequestedAt !== null) throw new InvoiceCancelRequestedError(id)
}
