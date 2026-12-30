import { Prisma, type TroubleshootAction, type TroubleshootStatus } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, ForbiddenError, NotFoundError } from "#http/errors.js"
import type { Actor } from "#security/auth.plugin.js"
import type { PermissionKey } from "#security/permissions.js"
import { assertActiveCustomer } from "#modules/sales/invoices/invoices.service.js"
import { moveUnitIfStill } from "#modules/warehouse/serial-items/serial-items.service.units.js"
import { LIVE_STATUSES } from "./warranty-invoices.rules.js"

// The warranty claim behind a warranty invoice and a warranty quotation (modules/after-sales/warranty-quotations): locked
// before its document (claim, quotation, invoice, then products and units), and every step written to its history.

export type Tx = Prisma.TransactionClient

export const claimRow = {
  id: true,
  troubleshootNumber: true,
  status: true,
  emailSentAt: true,
  isNonGp: true,
  customerId: true,
  fee: true,
  productId: true,
  oldInvoiceId: true,
  oldInvoiceNumber: true,
  serialItemId: true,
  serialNumber: true,
  model: true,
} satisfies Prisma.TroubleshootSelect

export type Claim = Prisma.TroubleshootGetPayload<{ select: typeof claimRow }>

/** Locks the claim and returns it. */
export async function lockClaim(tx: Tx, id: number): Promise<Claim> {
  await tx.$executeRaw`SELECT 1 FROM "Troubleshoot" WHERE id = ${id} FOR UPDATE`
  const claim = await tx.troubleshoot.findUnique({ where: { id }, select: { ...claimRow, isDeleted: true } })
  if (!claim || claim.isDeleted) throw new NotFoundError("Troubleshoot", String(id))
  return claim
}

/** Locks the invoice's claim, then the invoice, and returns both. 404 for an invoice that isn't a warranty claim's. */
export async function lockInvoice(tx: Tx, id: number) {
  const found = await tx.invoice.findUnique({ where: { id }, select: { warrantyClaimId: true, isDeleted: true } })
  if (!found || found.isDeleted || found.warrantyClaimId === null) throw new NotFoundError("Warranty invoice", String(id))
  const claim = await lockClaim(tx, found.warrantyClaimId)
  await tx.$executeRaw`SELECT 1 FROM "Invoice" WHERE id = ${id} FOR UPDATE`
  const invoice = await tx.invoice.findUniqueOrThrow({
    where: { id },
    select: {
      status: true,
      draftNumber: true,
      invoiceNumber: true,
      branchId: true,
      quotation: { select: { quotationNumber: true } },
      customerId: true,
      serviceCharge: true,
      serviceTaxRate: true,
      grandTotal: true,
      paymentMethod: true,
      paymentDetails: true,
    },
  })
  return { claim, invoice }
}

/**
 * When the faulty unit's warranty ends: the latest end of its product's lines on the invoice it was sold on (a
 * replacement unit's is its warranty invoice). Null when the claim has no GP sale or no product, or the line had none.
 */
export async function faultyWarrantyEnd(reader: Tx | typeof db, claim: { productId: string | null; oldInvoiceId: number | null }) {
  if (claim.productId === null || claim.oldInvoiceId === null) return null
  const line = await reader.invoiceItem.findFirst({
    where: { invoiceId: claim.oldInvoiceId, productId: claim.productId, isDeleted: false, warrantyEndsAt: { not: null } },
    orderBy: { warrantyEndsAt: "desc" },
    select: { warrantyEndsAt: true },
  })
  return line?.warrantyEndsAt ?? null
}

/**
 * The faulty unit, when the system knows it: replaced once its claim is issued, sold again when that is reversed, each
 * with a movement on the warranty invoice. Left alone when it isn't in the status expected (e.g. imported as it was).
 */
export async function markFaultyUnit(tx: Tx, claim: Claim, to: "replaced" | "sold", invoiceId: number, remarks: string, actor: Actor) {
  if (claim.serialItemId === null) return
  const from = to === "replaced" ? "sold" : "replaced"
  await moveUnitIfStill(tx, claim.serialItemId, { from, to, invoiceId, remarks }, actor)
}

/**
 * Moves the claim to its new status (the same one when the step doesn't change it, which still tells open pages
 * through its live event) and writes the step to its history.
 */
export async function recordClaim(
  tx: Tx,
  claim: { id: number; status: TroubleshootStatus },
  action: Exclude<TroubleshootAction, "created" | "replacementConfirmed" | "emailSent" | "feeSet" | "cancelled">, // those are the claim's own steps
  to: TroubleshootStatus,
  actor: Actor,
  detail: string | null,
) {
  await tx.troubleshoot.update({ where: { id: claim.id }, data: { status: to, modifiedBy: actor.id, modifiedAt: new Date() } })
  await tx.troubleshootEvent.create({ data: { troubleshootId: claim.id, action, fromStatus: claim.status, toStatus: to, detail, createdBy: actor.id } })
}

/** The claim's invoice that isn't cancelled, or null. */
export function liveInvoiceOf(tx: Tx, troubleshootId: number) {
  return tx.invoice.findFirst({ where: { warrantyClaimId: troubleshootId, status: { in: [...LIVE_STATUSES] } }, select: { draftNumber: true, invoiceNumber: true } })
}

/** 403 when the change alters the fee and the user may not (`key`: the invoice's or the quotation's CHANGE_FEE). */
export function assertFeeAllowed(changing: boolean, key: PermissionKey, granted: readonly PermissionKey[]) {
  if (changing && !granted.includes(key)) {
    throw new ForbiddenError(key, "You may not change the fee or its VAT: the troubleshoot's fee is kept. Ask someone who may")
  }
}

/**
 * Who gets the replacement: a GP claim's customer (the unit was sold to them; another is refused), or for a non-GP
 * claim the customer picked (required).
 */
export async function customerFor(claim: Claim, customerId: string | undefined) {
  if (claim.customerId !== null) {
    if (customerId !== undefined && customerId !== claim.customerId) {
      throw new BadRequestError("A GP claim's replacement goes to the claim's customer", { fields: { customerId: "The claim's customer" } })
    }
    return claim.customerId
  }
  if (customerId === undefined) {
    throw new BadRequestError("Pick the customer: a non-GP claim's customer has no customer record yet", { fields: { customerId: "Required" } })
  }
  await assertActiveCustomer(customerId)
  return customerId
}
