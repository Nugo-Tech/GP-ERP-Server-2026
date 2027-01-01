import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { logger } from "#core/logger.js"

// What a customer's invoices say about them. Only finalized sales invoices count (owner's rule): never cancelled ones,
// and never repair or warranty invoices.
//
// A customer is active with such an invoice from the last ACTIVE_DAYS days, or while they are new.
// updateCustomerActivity applies it to everyone each midnight (modules/system/schedules). Confirming payment or credit on
// a sales quotation makes the customer active at once; the next midnight corrects it if nothing was finalized.

/** How long a customer stays active after their last finalized sales invoice. Change it here only. */
export const ACTIVE_DAYS = 365

/** How long a new customer is active without any invoice. Change it here only. */
export const NEW_CUSTOMER_MONTHS = 3

const DAY_MS = 24 * 60 * 60 * 1000

const finalizedSale = { type: "sales", status: "finalized", isDeleted: false } satisfies Prisma.InvoiceWhereInput

const log = logger.child({ module: "customers" })

/** Customers who should be active now. */
export function activeCustomerWhere() {
  const newSince = new Date()
  newSince.setUTCMonth(newSince.getUTCMonth() - NEW_CUSTOMER_MONTHS)
  const activeSince = new Date(Date.now() - ACTIVE_DAYS * DAY_MS)
  return {
    OR: [{ createdAt: { gte: newSince } }, { invoices: { some: { ...finalizedSale, finalizedAt: { gte: activeSince } } } }],
  } satisfies Prisma.CustomerWhereInput
}

/** Corrects every customer whose status is wrong, either way; returns how many changed. */
export async function updateCustomerActivity() {
  const shouldBeActive = activeCustomerWhere()
  const deactivated = await db.customer.updateMany({ where: { isActive: true, NOT: shouldBeActive }, data: { isActive: false } })
  const activated = await db.customer.updateMany({ where: { isActive: false, ...shouldBeActive }, data: { isActive: true } })
  const changes = { activated: activated.count, deactivated: deactivated.count }
  log.info(changes, "checked every customer's active status")
  return changes
}

/**
 * Counts the customer's finalized sales invoices again and saves the count and the last one's date. Called in the
 * transaction that finalizes a sales invoice or cancels a finalized one. The lock makes two invoices of one customer
 * finalized at the same moment count each other.
 */
export async function updateCustomerInvoiceTotals(tx: Prisma.TransactionClient, id: string) {
  await tx.$executeRaw`SELECT 1 FROM "Customer" WHERE id = ${id} FOR NO KEY UPDATE`
  const invoices = await tx.invoice.aggregate({ where: { customerId: id, ...finalizedSale }, _count: true, _max: { finalizedAt: true } })
  await tx.customer.update({ where: { id }, data: { totalInvoices: invoices._count, lastInvoiceDate: invoices._max.finalizedAt } })
}

/** Makes an inactive customer active, in the transaction that confirms payment or credit on their sales quotation. */
export async function activateCustomer(tx: Prisma.TransactionClient, id: string) {
  await tx.customer.updateMany({ where: { id, isActive: false }, data: { isActive: true } })
}
