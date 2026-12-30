import type { Prisma } from "#generated/prisma/client.js"
import type { Actor } from "#security/auth.plugin.js"
import { quantitiesByProduct } from "#modules/sales/invoices/invoices.rules.js"
import { releasePicksOfUnits } from "#modules/sales/invoices/invoices.service.serials.js"
import { lockUnitRows, moveUnits } from "#modules/warehouse/serial-items/serial-items.service.units.js"
import { lockProducts, returnIssued } from "#modules/warehouse/stock/stock.service.js"
import { pickedWarehouse } from "#modules/warehouse/warehouses/warehouses.service.js"
import { CreditNoteInvoiceError } from "./credit-notes.errors.js"
import { assertReturnedUnits } from "./credit-notes.rules.js"
import { lockCreditedInvoice } from "./credit-notes.service.invoice.js"

/**
 * The goods of an approved credit note come back into its warehouse: on hand and available go up, and its units are in
 * stock there again, off the invoice, with their history kept. Runs in the approving transaction, with the invoice
 * locked. Locks: products, then units, like every other stock change.
 */
export async function returnGoods(
  tx: Prisma.TransactionClient,
  note: { id: number; creditNoteNumber: string; invoiceId: number; warehouseId: number | null },
  actor: Actor,
) {
  if (note.warehouseId === null) throw new CreditNoteInvoiceError(`${note.creditNoteNumber} has no warehouse for its goods`)
  await pickedWarehouse(tx, note.warehouseId)
  const lines = await tx.creditNoteItem.findMany({
    where: { creditNoteId: note.id, isDeleted: false },
    select: { invoiceItemId: true, productId: true, quantity: true, serialItems: { where: { isDeleted: false }, select: { serialItemId: true } } },
  })
  const goods = quantitiesByProduct(lines.flatMap(({ productId, quantity }) => (productId === null ? [] : [{ productId, quantity }])))
  const unitIds = lines.flatMap((line) => line.serialItems.map((item) => item.serialItemId))
  await lockProducts(tx, goods.map(({ productId }) => productId))
  await lockUnitRows(tx, unitIds)

  // While the note waited, one of its units may have been taken in for a repair or a warranty claim.
  const { invoice, targets, units } = await lockCreditedInvoice(tx, note.invoiceId, note.id)
  const items = lines.flatMap(({ invoiceItemId, quantity, serialItems }) =>
    invoiceItemId === null ? [] : [{ invoiceItemId, quantity, serialItemIds: serialItems.map((item) => item.serialItemId) }],
  )
  assertReturnedUnits(invoice.number, targets, units, items)

  const remarks = "Credit note approved"
  await returnIssued(tx, note.warehouseId, goods, { creditNoteId: note.id, reference: note.creditNoteNumber, remarks }, actor)
  await moveUnits(
    tx,
    unitIds,
    { to: "inStock", warehouseId: note.warehouseId, invoiceId: note.invoiceId, remarks: `Returned on ${note.creditNoteNumber}` },
    actor,
  )
  await releasePicksOfUnits(tx, note.invoiceId, unitIds, actor)
}
