import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { ForbiddenError } from "#http/errors.js"
import type { Actor } from "#security/auth.plugin.js"
import type { PermissionKey } from "#security/permissions.js"
import { isApprovalRequired, recordApproval } from "#modules/admin/approvals/approvals.service.js"
import { updateCustomerInvoiceTotals } from "#modules/master-data/customers/customers.service.activity.js"
import {
  DeliveryNoteNotCancelledError,
  InvoiceCancelledError,
  InvoiceCancelRequestedError,
  InvoiceImportedError,
  NoCancelRequestError,
  NotCancelRequesterError,
} from "./invoices.errors.js"
import { assertSalesInvoice, CANCEL_SCREEN, cancelledInvoiceStatuses, cancelledStatusOf, liveDeliveryNotes } from "./invoices.rules.js"
import { getInvoice } from "./invoices.service.js"
import { cancelSaleStock } from "./invoices.service.stock.js"

// Cancelling a sales invoice (docs/decisions/document-lifecycles.md). It never changes the quotation. A finalized invoice
// is cancelled only once its delivery note is (a draft one: the goods never left), which gives its committed stock back.
//
// Only cancelling a finalized invoice can need approval (Admin → Approvals, INVOICE_CANCELLATIONS): its committed stock
// comes back. Then INVOICES.CANCEL only asks (the reason, who and when are kept on the invoice, nothing else changes,
// and the invoice can't be edited, scanned or given a delivery note meanwhile; the request is a `requested` Approval
// row); INVOICES.APPROVE_CANCEL then cancels it, or REJECT_CANCEL clears the request, and the one who asked may
// withdraw it. Otherwise it is cancelled at once, an automatic approval. A draft or prepared invoice is cancelled at
// once, with no approval: nothing was committed.

type LockedInvoice = Awaited<ReturnType<typeof lockInvoiceForCancel>>

/** Locks the invoice and reads what cancelling needs; refuses one that isn't a sale's, is cancelled or was imported. */
async function lockInvoiceForCancel(tx: Prisma.TransactionClient, id: number) {
  await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${id} FOR UPDATE`
  const invoice = await tx.invoice.findUnique({
    where: { id },
    select: {
      status: true,
      invoiceNumber: true,
      isImported: true,
      repairId: true,
      warrantyClaimId: true,
      cancelRequestedBy: true,
      cancelRequestedAt: true,
      cancelReason: true,
      items: { where: { isDeleted: false }, select: { productId: true, quantity: true } },
      deliveryNotes: liveDeliveryNotes,
    },
  })
  assertSalesInvoice(invoice, id)
  if (cancelledInvoiceStatuses.includes(invoice.status)) throw new InvoiceCancelledError(id)
  if (invoice.isImported) throw new InvoiceImportedError(id)
  return invoice
}

/**
 * Cancels it at the stage it is at (cancelled, cancelledAfterPrepared, cancelledAfterFinalized). A draft's or prepared
 * invoice's scanned units are released; a finalized one's committed stock becomes available again and its units go
 * back in stock (its delivery note is cancelled, so the goods never left). The quotation doesn't change.
 */
async function cancelLockedInvoice(tx: Prisma.TransactionClient, id: number, invoice: LockedInvoice, reason: string, actor: Actor) {
  await cancelSaleStock(tx, id, invoice, actor)
  const now = new Date()
  const { customerId } = await tx.invoice.update({
    where: { id },
    data: {
      status: cancelledStatusOf(invoice.status),
      cancelReason: reason,
      cancelledBy: actor.id,
      cancelledAt: now,
      modifiedBy: actor.id,
      modifiedAt: now,
    },
  })
  if (invoice.status === "finalized") await updateCustomerInvoiceTotals(tx, customerId)
}

async function requestCancel(tx: Prisma.TransactionClient, id: number, reason: string, actor: Actor) {
  const now = new Date()
  await tx.invoice.update({
    where: { id },
    data: { cancelReason: reason, cancelRequestedBy: actor.id, cancelRequestedAt: now, modifiedBy: actor.id, modifiedAt: now },
  })
  await recordApproval(tx, { screen: CANCEL_SCREEN, documentId: id, decision: "requested", reason }, actor)
}

/**
 * Cancels the invoice with the reason. A finalized one, once its delivery note is cancelled: at once, or, when that
 * needs approval, it asks (409 INVOICE_CANCEL_REQUESTED when it is already asked). Cancelling a finalized one at once
 * needs INVOICES.CANCEL_FINALIZED; asking doesn't, its approver needs it.
 */
export async function cancelInvoice(id: number, reason: string, actor: Actor, granted: readonly PermissionKey[]) {
  await db.$transaction(async (tx) => {
    const invoice = await lockInvoiceForCancel(tx, id)
    if (invoice.cancelRequestedAt !== null) throw new InvoiceCancelRequestedError(id)
    if (invoice.status !== "finalized") return cancelLockedInvoice(tx, id, invoice, reason, actor)
    assertDeliveryNoteCancelled(invoice)
    if (await isApprovalRequired(CANCEL_SCREEN, tx)) return requestCancel(tx, id, reason, actor)
    assertMayCancelFinalized(granted)
    await cancelLockedInvoice(tx, id, invoice, reason, actor)
    await recordApproval(tx, { screen: CANCEL_SCREEN, documentId: id, decision: "approved", isAutomatic: true }, actor)
  })
  return getInvoice(id)
}

/** Approves the request: the invoice is cancelled with its reason. A finalized one also needs INVOICES.CANCEL_FINALIZED. */
export async function approveCancel(id: number, actor: Actor, granted: readonly PermissionKey[]) {
  await db.$transaction(async (tx) => {
    const invoice = await lockInvoiceForCancel(tx, id)
    if (invoice.cancelRequestedAt === null || invoice.cancelReason === null) throw new NoCancelRequestError(id)
    if (invoice.status === "finalized") {
      assertDeliveryNoteCancelled(invoice)
      assertMayCancelFinalized(granted)
    }
    await cancelLockedInvoice(tx, id, invoice, invoice.cancelReason, actor)
    await recordApproval(tx, { screen: CANCEL_SCREEN, documentId: id, decision: "approved" }, actor)
  })
  return getInvoice(id)
}

/**
 * Rejects the request (with a reason) or, `withdraw`, takes it back (only the one who asked). The invoice stays as it was;
 * the request's reason stays in its Approval history (the `requested` row).
 */
export async function clearCancelRequest(id: number, actor: Actor, decision: { reject: string } | "withdraw") {
  await db.$transaction(async (tx) => {
    const invoice = await lockInvoiceForCancel(tx, id)
    if (invoice.cancelRequestedAt === null) throw new NoCancelRequestError(id)
    if (decision === "withdraw" && invoice.cancelRequestedBy !== actor.id) throw new NotCancelRequesterError(id)
    await tx.invoice.update({
      where: { id },
      data: { cancelReason: null, cancelRequestedBy: null, cancelRequestedAt: null, modifiedBy: actor.id, modifiedAt: new Date() },
    })
    await recordApproval(
      tx,
      decision === "withdraw"
        ? { screen: CANCEL_SCREEN, documentId: id, decision: "withdrawn" }
        : { screen: CANCEL_SCREEN, documentId: id, decision: "rejected", reason: decision.reject },
      actor,
    )
  })
  return getInvoice(id)
}

/** A finalized invoice is cancelled only once its delivery note is (docs/decisions/document-lifecycles.md rule 4). */
function assertDeliveryNoteCancelled(invoice: LockedInvoice) {
  const liveNote = invoice.deliveryNotes[0]
  if (liveNote) throw new DeliveryNoteNotCancelledError(liveNote.deliveryNoteNumber)
}

function assertMayCancelFinalized(granted: readonly PermissionKey[]) {
  if (!granted.includes("INVOICES.CANCEL_FINALIZED")) {
    throw new ForbiddenError("INVOICES.CANCEL_FINALIZED", "You may not cancel a finalized invoice: ask someone who may")
  }
}
