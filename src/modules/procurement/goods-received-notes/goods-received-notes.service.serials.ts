import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError } from "#http/errors.js"
import type { Actor } from "#security/auth.plugin.js"
import { registerUnits } from "#modules/warehouse/serial-items/serial-items.service.units.js"
import { pickedWarehouse } from "#modules/warehouse/warehouses/warehouses.service.js"
import { GoodsReceivedNoteSerialsError, GoodsReceivedNoteStatusError } from "./goods-received-notes.errors.js"
import type { AddSerialsBody } from "./goods-received-notes.schema.js"
import { getGoodsReceivedNote, lockGoodsReceivedNote } from "./goods-received-notes.service.js"

// Serial numbers for a GRN's goods already in stock: optional, and added at any time.

/** For each delivery in stock (not imported), oldest first: how many of the product's units still miss a serial. */
async function serialGaps(tx: Prisma.TransactionClient, goodsReceivedNoteId: number, productId: string) {
  const [deliveredItems, unitsByDelivery] = await Promise.all([
    tx.goodsReceivedNoteDeliveryItem.findMany({
      where: { productId, isDeleted: false, delivery: { goodsReceivedNoteId, isImported: false, isDeleted: false, stockedAt: { not: null } } },
      select: { quantity: true, delivery: { select: { id: true, deliveryNo: true } } },
      orderBy: { delivery: { deliveryNo: "asc" } },
    }),
    tx.serialItem.groupBy({
      by: ["goodsReceivedNoteDeliveryId"],
      where: { productId, isDeleted: false, goodsReceivedNoteDelivery: { goodsReceivedNoteId } },
      _count: { _all: true },
    }),
  ])
  return deliveredItems.map(({ quantity, delivery }) => ({
    delivery,
    missing: quantity.toNumber() - (unitsByDelivery.find((group) => group.goodsReceivedNoteDeliveryId === delivery.id)?._count._all ?? 0),
  }))
}

/**
 * Serials for units of a serial-tracked line already in stock: each becomes a unit, last seen in the picked warehouse,
 * on the oldest delivery in stock that still misses serials for the product. Moves no stock. Any status but cancelled:
 * serials stay optional and can be added at any time.
 */
export async function addSerials(id: number, { warehouseId, productId, units }: AddSerialsBody, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockGoodsReceivedNote(tx, id)
    if (note.status === "cancelled") throw new GoodsReceivedNoteStatusError(`${note.grnNumber} is cancelled`)
    const line = await tx.goodsReceivedNoteItem.findFirst({
      where: { goodsReceivedNoteId: id, productId, isDeleted: false },
      select: { product: { select: { sku: true, trackingType: true } } },
    })
    if (!line) throw new BadRequestError(`Product ${productId} isn't on ${note.grnNumber}`)
    if (line.product.trackingType !== "serial") throw new GoodsReceivedNoteSerialsError(`${line.product.sku} isn't tracked by serial number`)
    const gaps = await serialGaps(tx, id, productId)
    const missing = gaps.reduce((total, gap) => total + gap.missing, 0)
    if (units.length > missing) {
      throw new GoodsReceivedNoteSerialsError(`${line.product.sku}: ${missing} serial(s) of goods in stock still to add, ${units.length} given`)
    }

    await pickedWarehouse(tx, warehouseId)
    let unitsLeft = units
    for (const gap of gaps) {
      const deliveryUnits = unitsLeft.slice(0, Math.max(gap.missing, 0))
      unitsLeft = unitsLeft.slice(deliveryUnits.length)
      if (deliveryUnits.length === 0) continue
      const remarks = `${note.grnNumber} delivery ${gap.delivery.deliveryNo}`
      await registerUnits(tx, productId, deliveryUnits, { warehouseId, goodsReceivedNoteDeliveryId: gap.delivery.id, remarks }, actor)
    }
  })
  return getGoodsReceivedNote(id)
}
