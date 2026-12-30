import type { QuotationStatus } from "#generated/prisma/client.js"

// The status rules of every quotation (docs/decisions/document-lifecycles.md): a sale's, and a repair's or warranty
// claim's (modules/after-sales/repair-quotations, warranty-quotations). Pure, so they can be unit-tested. Which
// permission each change of a sales quotation needs: quotations.rules.permissions.ts.

/** Still needs someone: not yet invoiced or cancelled. `since` keeps these in a list however old they are. */
export const openQuotationStatuses: QuotationStatus[] = ["active", "expired", "creditConfirmed", "paymentConfirmed"]

/** Expired is only a mark: the quotation is edited and continued as if it were active. */
export const editableStatuses: QuotationStatus[] = ["active", "expired"]

export const confirmedStatuses: QuotationStatus[] = ["paymentConfirmed", "creditConfirmed"]

/**
 * The status a cancelled quotation gets: it keeps the confirmation it had (cancelledAfterCredit/Payment), so the
 * client still sees how far it got. Cancelling one that's already cancelled leaves it as it is.
 */
export function cancelledStatusOf(current: QuotationStatus): QuotationStatus {
  switch (current) {
    case "creditConfirmed":
      return "cancelledAfterCredit"
    case "paymentConfirmed":
      return "cancelledAfterPayment"
    case "invoiceCreated":
      return "cancelledAfterFinalized"
    case "cancelledAfterCredit":
    case "cancelledAfterPayment":
      return current
    default:
      return "cancelled"
  }
}
