import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError } from "#http/errors.js"
import { documentMadeWith } from "#http/requestKey.js"
import { NO_QUANTITY, assertQuantityFits } from "#money/quantities.js"
import type { Actor } from "#security/auth.plugin.js"
import { getSettings, today } from "#modules/admin/settings/settings.service.js"
import { pickedWarehouse } from "#modules/warehouse/warehouses/warehouses.service.js"
import { GoodsReceivedNoteQuantityError } from "./goods-received-notes.errors.js"
import { lineBalance, statusAfterEdit } from "./goods-received-notes.rules.js"
import type { DeliveryBody } from "./goods-received-notes.schema.js"
import {
  assertEditable,
  getGoodsReceivedNote,
  linesOf,
  lockGoodsReceivedNote,
  setStatus,
  type LockedGoodsReceivedNote,
} from "./goods-received-notes.service.js"

// Entering a delivery (a batch of goods that arrived), and the steps it shares with editing one
// (goods-received-notes.service.edit.ts): its lines, the GRN lines' received totals, and the status after it.

type Tx = Prisma.TransactionClient

/** The delivery's lines: what came of each product, on its GRN line (lines with 0 aren't stored). */
export async function saveDeliveryItems(tx: Tx, goodsReceivedNoteId: number, deliveryId: number, items: DeliveryBody["items"], actor: Actor) {
  const lines = await tx.goodsReceivedNoteItem.findMany({ where: { goodsReceivedNoteId, isDeleted: false }, select: { id: true, productId: true } })
  await tx.goodsReceivedNoteDeliveryItem.createMany({
    data: items
      .filter((item) => item.quantity.gt(0))
      .flatMap(({ productId, quantity, remarks }) => {
        const line = lines.find((noteLine) => noteLine.productId === productId)
        return line ? [{ deliveryId, goodsReceivedNoteItemId: line.id, productId, quantity, remarks, createdBy: actor.id }] : []
      }),
  })
}

/**
 * Sets each line's received total from its deliveries, and its excess reason: one given now or kept from before,
 * required while more than ordered has arrived, cleared once it hasn't.
 */
export async function refreshLines(tx: Tx, goodsReceivedNoteId: number, given: DeliveryBody["items"], actor: Actor) {
  const [lines, totals] = await Promise.all([
    linesOf(tx, goodsReceivedNoteId),
    tx.goodsReceivedNoteDeliveryItem.groupBy({
      by: ["productId"],
      where: { isDeleted: false, delivery: { goodsReceivedNoteId, isDeleted: false } },
      _sum: { quantity: true },
    }),
  ])
  const now = new Date()
  for (const line of lines) {
    const receivedQuantity = totals.find((total) => total.productId === line.productId)?._sum.quantity ?? NO_QUANTITY
    const { excessQuantity } = lineBalance(line.orderedQuantity, receivedQuantity)
    const reason = given.find((item) => item.productId === line.productId)?.excessReason ?? line.excessReason
    if (excessQuantity.gt(0) && !reason) {
      throw new GoodsReceivedNoteQuantityError(`${line.product.sku}: ${excessQuantity} more than ordered. Give a reason for the excess.`)
    }
    await tx.goodsReceivedNoteItem.update({
      where: { id: line.id },
      data: { receivedQuantity, excessReason: excessQuantity.gt(0) ? reason : null, modifiedBy: actor.id, modifiedAt: now },
    })
  }
}

/** After a delivery is entered or edited: back to draft when it must be approved (again). */
export async function reopenAfterEdit(tx: Tx, note: LockedGoodsReceivedNote, goodsChanged: boolean, actor: Actor) {
  const status = statusAfterEdit(note.status, goodsChanged)
  if (status !== note.status) await setStatus(tx, note.id, { status }, actor)
}

/**
 * Enters one batch of goods that arrived. Nothing goes into stock until the GRN is marked partially completed or
 * completed. On a GRN submitted or approved before anything is in stock, it has to be submitted again.
 */
export async function addDelivery(id: number, delivery: DeliveryBody, actor: Actor, requestKey?: string) {
  const { timezone } = await getSettings()
  await db.$transaction(async (tx) => {
    if (await documentMadeWith(tx, "GoodsReceivedNoteDelivery", requestKey)) return
    const note = await lockGoodsReceivedNote(tx, id)
    assertEditable(note)
    await assertOnGoodsReceivedNote(tx, note, delivery.items)
    await pickedWarehouse(tx, delivery.warehouseId)

    const deliveryNo = (await tx.goodsReceivedNoteDelivery.count({ where: { goodsReceivedNoteId: id } })) + 1
    const { id: deliveryId } = await tx.goodsReceivedNoteDelivery.create({
      data: {
        goodsReceivedNoteId: id,
        deliveryNo,
        requestKey,
        warehouseId: delivery.warehouseId,
        receivedDate: delivery.receivedDate ?? today(timezone),
        supplierInvoiceNumber: delivery.supplierInvoiceNumber,
        remarks: delivery.remarks,
        createdBy: actor.id,
      },
    })
    await saveDeliveryItems(tx, id, deliveryId, delivery.items, actor)
    await refreshLines(tx, id, delivery.items, actor)
    await reopenAfterEdit(tx, note, true, actor)
  })
  return getGoodsReceivedNote(id)
}

/** Every product sent is a line of the GRN. */
export async function assertOnGoodsReceivedNote(tx: Tx, note: LockedGoodsReceivedNote, items: DeliveryBody["items"]) {
  const lines = await tx.goodsReceivedNoteItem.findMany({
    where: { goodsReceivedNoteId: note.id, isDeleted: false },
    select: { productId: true, product: { select: { sku: true, soldInFractions: true } } },
  })
  const unknownItem = items.find((item) => !lines.some((line) => line.productId === item.productId))
  if (unknownItem) throw new BadRequestError(`Product ${unknownItem.productId} isn't on ${note.grnNumber}`)
  for (const line of lines) assertQuantityFits(line.product, items.find((item) => item.productId === line.productId)?.quantity ?? NO_QUANTITY)
}
