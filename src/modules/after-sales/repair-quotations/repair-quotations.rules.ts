import type { DiscountType, InvoicePaymentMethod, Prisma, QuotationStatus, VatMethod } from "#generated/prisma/client.js"
import { confirmationProblem } from "#modules/after-sales/repair-invoices/repair-invoices.rules.js"
import { confirmedStatuses, editableStatuses, openQuotationStatuses } from "#modules/sales/quotations/quotations.rules.js"

// The rules of a repair's quotation (docs/plans/after-sales-quotations.md); a warranty claim's follows the same ones
// (modules/after-sales/warranty-quotations). Its amounts are its invoice's (repairInvoiceTotals in
// repair-invoices.rules.ts). Plain functions with no database access, so repair-quotations.rules.test.ts can check them.

/** Which status each action needs. invoiceCreated is cancelled only once its invoice is (assertInvoicesCancelled). */
export const ALLOWED_FROM = {
  edit: editableStatuses,
  confirm: editableStatuses,
  undoConfirmation: confirmedStatuses,
  cancel: [...openQuotationStatuses, "invoiceCreated"],
} as const satisfies Record<string, readonly QuotationStatus[]>

export const STATUS_WORDS: Record<QuotationStatus, string> = {
  active: "active",
  expired: "expired",
  paymentConfirmed: "payment confirmed",
  creditConfirmed: "credit confirmed",
  invoiceCreated: "already invoiced",
  cancelled: "cancelled",
  cancelledAfterCredit: "cancelled",
  cancelledAfterPayment: "cancelled",
  cancelledAfterFinalized: "cancelled",
}

/**
 * The service charge a quotation keeps unless the user may change prices (changesPrices): its own (`current`, when
 * editing), else the repair's. While the repair has none it is free to type, and the repair's own is never another
 * price. Null when there is none yet: it must be typed.
 */
export function keptCharge(repairCharge: Prisma.Decimal | null, sent: Prisma.Decimal | undefined, current: Prisma.Decimal | null = null) {
  if (sent !== undefined && (repairCharge === null || sent.equals(repairCharge))) return sent
  return current ?? repairCharge
}

/** What an invoice takes from its quotation's confirmation. */
export interface QuotedConfirmation {
  status: QuotationStatus
  grandTotal: Prisma.Decimal
  confirmedById: string | null
  confirmedAt: Date | null
}

/** The status an invoice made from a quotation starts with, and who confirmed it and when. */
export interface InvoiceStart {
  status: "draft" | "paymentConfirmed" | "creditConfirmed"
  confirmedBy: string | null
  confirmedAt: Date | null
}

/**
 * How an invoice made from a quotation starts: confirmed by the same person at the same time, so nobody confirms the
 * same payment twice. A free one (0.00) has nothing to confirm and starts as a draft (canFinalize). A `problem` when the
 * old system didn't say who confirmed an imported one; null when it isn't confirmed.
 */
export function invoiceStart({ status, grandTotal, confirmedById, confirmedAt }: QuotedConfirmation): InvoiceStart | { problem: string } | null {
  if (grandTotal.isZero()) return { status: "draft", confirmedBy: null, confirmedAt: null }
  if (status !== "paymentConfirmed" && status !== "creditConfirmed") return null
  if (confirmedById === null || confirmedAt === null) {
    return { problem: "The old system didn't record who confirmed this quotation: undo its confirmation, then confirm it again" }
  }
  return { status, confirmedBy: confirmedById, confirmedAt }
}

/** Why the invoice's payment method doesn't fit the confirmation it starts with, or null. */
export function quotedMethodProblem(status: InvoiceStart["status"], method: InvoicePaymentMethod | null) {
  if (status === "draft") return null
  if (method === null) return "Choose how it was paid"
  if (confirmationProblem(status === "creditConfirmed" ? "credit" : "payment", method) === null) return null
  return status === "creditConfirmed"
    ? "The quotation's credit is confirmed, so the payment method is Credit"
    : "The quotation's payment is confirmed, so the payment method can't be Credit"
}

/** A quotation line's columns that its invoice line has too. */
interface QuotedLine {
  lineNo: number
  productId: string
  description: string
  quantity: Prisma.Decimal
  unitPrice: Prisma.Decimal
  discountType: DiscountType
  discountValue: Prisma.Decimal
  taxRate: Prisma.Decimal
  subtotal: Prisma.Decimal
  discountAmount: Prisma.Decimal
  taxAmount: Prisma.Decimal
  lineTotal: Prisma.Decimal
}

/** An invoice line as quoted: copied, never worked out again, so the customer pays what was agreed to the cent. */
export function quotedLine(line: QuotedLine): QuotedLine {
  const { lineNo, productId, description, quantity, unitPrice, discountType, discountValue, taxRate, subtotal, discountAmount, taxAmount, lineTotal } = line
  return { lineNo, productId, description, quantity, unitPrice, discountType, discountValue, taxRate, subtotal, discountAmount, taxAmount, lineTotal }
}

interface QuotedTotals {
  customerId: string
  serviceCharge: Prisma.Decimal | null
  serviceTaxRate: Prisma.Decimal | null
  subtotal: Prisma.Decimal
  discountTotal: Prisma.Decimal
  taxTotal: Prisma.Decimal
  grandTotal: Prisma.Decimal
  vatMethod: VatMethod
  calculationVersion: number
}

/** An invoice's customer, charge and totals as quoted, and how they were worked out. */
export function quotedTotals(quotation: QuotedTotals): QuotedTotals {
  const { customerId, serviceCharge, serviceTaxRate, subtotal, discountTotal, taxTotal, grandTotal, vatMethod, calculationVersion } = quotation
  return { customerId, serviceCharge, serviceTaxRate, subtotal, discountTotal, taxTotal, grandTotal, vatMethod, calculationVersion }
}

/** What an edit of an invoice sends that its quotation agreed. `undefined` means not sent. */
export interface AgreedChange {
  customerId?: string
  serviceCharge?: Prisma.Decimal | null
  prices?: readonly { productId: string; unitPrice: Prisma.Decimal }[]
}

function isSameCharge(a: Prisma.Decimal | null, b: Prisma.Decimal | null) {
  if (a === null || b === null) return a === b
  return a.equals(b)
}

/** Whether an edit changes what the quotation agreed: the customer, a price or the charge. Sending the same isn't a change. */
export function changesAgreed(
  sent: AgreedChange,
  agreed: { customerId: string; serviceCharge: Prisma.Decimal | null; lines: readonly { productId: string; unitPrice: Prisma.Decimal }[] },
) {
  if (sent.customerId !== undefined && sent.customerId !== agreed.customerId) return true
  if (sent.serviceCharge !== undefined && !isSameCharge(sent.serviceCharge, agreed.serviceCharge)) return true
  return (sent.prices ?? []).some((price) => {
    const lines = agreed.lines.filter((line) => line.productId === price.productId)
    return lines.length === 0 || lines.some((line) => !line.unitPrice.equals(price.unitPrice))
  })
}
