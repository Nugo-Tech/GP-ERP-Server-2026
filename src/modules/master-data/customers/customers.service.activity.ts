import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { logger } from "#core/logger.js"

// A customer is active while they have a finalized invoice from the last ACTIVE_DAYS days (owner's rule); cancelled
// invoices don't count. updateCustomerActivity applies it to everyone each midnight (modules/system/schedules).
// Confirming a payment or credit makes the customer active at once; if that is undone, the next midnight corrects it.

/** How long a customer stays active after their last finalized invoice. Change it here only. */
export const ACTIVE_DAYS = 365

const DAY_MS = 24 * 60 * 60 * 1000

const log = logger.child({ module: "customers" })

/** The finalized invoices that keep a customer active. */
export const recentInvoiceWhere = () =>
  ({
    status: "finalized",
    isDeleted: false,
    finalizedAt: { gte: new Date(Date.now() - ACTIVE_DAYS * DAY_MS) },
  }) satisfies Prisma.InvoiceWhereInput

/** Corrects every customer whose status doesn't match their invoices, either way; returns how many changed. */
export async function updateCustomerActivity() {
  const recentInvoice = recentInvoiceWhere()
  const deactivated = await db.customer.updateMany({
    where: { isActive: true, invoices: { none: recentInvoice } },
    data: { isActive: false },
  })
  const activated = await db.customer.updateMany({
    where: { isActive: false, invoices: { some: recentInvoice } },
    data: { isActive: true },
  })
  const changes = { activated: activated.count, deactivated: deactivated.count }
  log.info(changes, "checked every customer's active status")
  return changes
}

/** Makes an inactive customer active, in the transaction that confirms their payment or credit. */
export async function activateCustomer(tx: Prisma.TransactionClient, id: string) {
  await tx.customer.updateMany({ where: { id, isActive: false }, data: { isActive: true } })
}
