import { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { NotFoundError } from "#http/errors.js"
import { NO_QUANTITY } from "#money/quantities.js"
import type { Actor } from "#security/auth.plugin.js"
import { recordWarehouseOfUnits, stockWithoutSerial } from "#modules/warehouse/serial-items/serial-items.service.units.js"
import { lockProducts, receive, takeBackReceived, type StockChange } from "#modules/warehouse/stock/stock.service.js"
import { pickedWarehouse } from "#modules/warehouse/warehouses/warehouses.service.js"
import { GoodsReceivedNoteStatusError, GoodsReceivedNoteStockError } from "./goods-received-notes.errors.js"
import { stockToFollow } from "./goods-received-notes.rules.js"
import type { DeliveryBody } from "./goods-received-notes.schema.js"
import { assertOnGoodsReceivedNote, refreshLines, reopenAfterEdit, saveDeliveryItems } from "./goods-received-notes.service.deliveries.js"
import {
  assertEditable,
  getGoodsReceivedNote,
  grnSource,
  lockGoodsReceivedNote,
  type LockedGoodsReceivedNote,
} from "./goods-received-notes.service.js"

// Editing one delivery of a GRN that isn't finished (decision 9): its warehouse, date, supplier invoice, remarks and
// quantities. A delivery only entered moves no stock, so it changes freely, but other goods or another warehouse take
// a submitted or approved GRN back to draft. A delivery already in stock needs no approval: it moves the difference,
// after checking one by one that what comes out is still there: free in that warehouse (not on a transfer), still
// available (not committed to an invoice or repair), and its serial units still in stock there.

type Tx = Prisma.TransactionClient
type Delivery = NonNullable<Awaited<ReturnType<typeof findDelivery>>>

function findDelivery(tx: Tx, goodsReceivedNoteId: number, deliveryNo: number) {
  return tx.goodsReceivedNoteDelivery.findFirst({
    where: { goodsReceivedNoteId, deliveryNo, isDeleted: false },
    select: {
      id: true,
      deliveryNo: true,
      warehouseId: true,
      isImported: true,
      stockedAt: true,
      receivedDate: true,
      items: { where: { isDeleted: false }, select: { productId: true, quantity: true } },
      serialItems: { where: { isDeleted: false }, select: { id: true, productId: true, serialNumber: true, status: true } },
    },
  })
}

/** On hand in the warehouse, less what is reserved for a transfer out of it. */
async function freeIn(tx: Tx, productId: string, warehouseId: number) {
  const level = await tx.stockLevel.findUnique({ where: { productId_warehouseId: { productId, warehouseId } } })
  return level ? level.onHand.sub(level.reserved) : NO_QUANTITY
}

async function moveStockToFollow(
  tx: Tx,
  note: LockedGoodsReceivedNote,
  delivery: Delivery,
  body: DeliveryBody,
  { takeBack, putIn }: { takeBack: StockChange[]; putIn: StockChange[] },
  warehouseChanged: boolean,
  actor: Actor,
) {
  const source = grnSource(note, `GRN delivery ${delivery.deliveryNo} edited`)
  if (warehouseChanged) {
    await receive(tx, body.warehouseId, putIn, source, actor)
    await takeBackReceived(tx, delivery.warehouseId, takeBack, source, actor)
    await recordWarehouseOfUnits(tx, delivery.serialItems.map((unit) => unit.id), body.warehouseId, actor)
    return
  }
  await takeBackReceived(tx, delivery.warehouseId, takeBack, source, actor)
  await receive(tx, body.warehouseId, putIn, source, actor)
}

/** The delivery's details as sent, and its lines replaced (the old ones kept, marked deleted). */
async function replaceDelivery(tx: Tx, goodsReceivedNoteId: number, delivery: Delivery, body: DeliveryBody, actor: Actor) {
  const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
  await tx.goodsReceivedNoteDelivery.update({
    where: { id: delivery.id },
    data: {
      warehouseId: body.warehouseId,
      receivedDate: body.receivedDate ?? delivery.receivedDate,
      supplierInvoiceNumber: body.supplierInvoiceNumber,
      remarks: body.remarks,
      ...modified,
    },
  })
  await tx.goodsReceivedNoteDeliveryItem.updateMany({ where: { deliveryId: delivery.id, isDeleted: false }, data: { isDeleted: true, ...modified } })
  await saveDeliveryItems(tx, goodsReceivedNoteId, delivery.id, body.items, actor)
}

function receivedItems(body: DeliveryBody): StockChange[] {
  return body.items.filter((item) => item.quantity.gt(0)).map(({ productId, quantity }) => ({ productId, quantity }))
}

function quantityOf(items: DeliveryBody["items"], productId: string) {
  return items.find((item) => item.productId === productId)?.quantity ?? NO_QUANTITY
}

export async function editDelivery(id: number, deliveryNo: number, body: DeliveryBody, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockGoodsReceivedNote(tx, id)
    assertEditable(note)
    const delivery = await findDelivery(tx, id, deliveryNo)
    if (!delivery) throw new NotFoundError("GRN delivery", `${note.grnNumber} ${deliveryNo}`)
    if (delivery.isImported) throw new GoodsReceivedNoteStatusError(`Delivery ${deliveryNo} was recorded in the old system, so it can't be edited`)
    await assertOnGoodsReceivedNote(tx, note, body.items)
    await pickedWarehouse(tx, body.warehouseId)
    const warehouseChanged = body.warehouseId !== delivery.warehouseId
    const stockMove = stockToFollow(delivery.items, receivedItems(body), warehouseChanged)

    if (delivery.stockedAt) {
      await assertStockCanFollow(tx, delivery, body, stockMove.takeBack, warehouseChanged)
      await moveStockToFollow(tx, note, delivery, body, stockMove, warehouseChanged, actor)
    }
    await replaceDelivery(tx, id, delivery, body, actor)
    await refreshLines(tx, id, body.items, actor)
    const goodsChanged = warehouseChanged || stockMove.takeBack.length > 0 || stockMove.putIn.length > 0
    await reopenAfterEdit(tx, note, goodsChanged, actor)
  })
  return getGoodsReceivedNote(id)
}

/**
 * Each check in turn; the first that fails refuses the edit with a plain reason. A warehouse move puts the goods in
 * the new warehouse before taking them from the old one, so only what the edit lowers leaves the company: that decrease
 * follows the same rules whether or not the delivery also moves.
 */
async function assertStockCanFollow(tx: Tx, delivery: Delivery, body: DeliveryBody, takeBack: StockChange[], warehouseChanged: boolean) {
  await lockProducts(tx, [...delivery.items, ...body.items].map((item) => item.productId))
  const warehouse = await tx.warehouse.findUniqueOrThrow({ where: { id: delivery.warehouseId }, select: { name: true } })

  for (const { productId, quantity } of takeBack) {
    const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { sku: true, trackingType: true, stockAvailable: true } })
    const free = await freeIn(tx, productId, delivery.warehouseId)
    const units = delivery.serialItems.filter((unit) => unit.productId === productId)
    const goneUnit = units.find((unit) => unit.status !== "inStock")
    const quantityAfter = quantityOf(body.items, productId)

    if (free.lt(quantity)) {
      throw new GoodsReceivedNoteStockError(`${product.sku}: only ${free} of the ${quantity} to take back are still in ${warehouse.name}; the rest was sent or is reserved for a transfer`)
    }
    if (warehouseChanged && goneUnit) {
      throw new GoodsReceivedNoteStockError(`${product.sku}: serial ${goneUnit.serialNumber} has been sold or is no longer in stock, so this delivery can't move to another warehouse`)
    }

    // On a move, `quantity` is all of the delivery's; the decrease is what doesn't go into the new warehouse.
    const decrease = warehouseChanged ? new Prisma.Decimal(quantity).sub(quantityAfter) : new Prisma.Decimal(quantity)
    if (decrease.lte(0)) continue
    if (product.stockAvailable.lt(decrease)) {
      throw new GoodsReceivedNoteStockError(`${product.sku}: only ${product.stockAvailable} of the ${decrease} to take back are still available; the rest is committed to invoices or repairs`)
    }
    if (quantityAfter.lt(units.length)) {
      throw new GoodsReceivedNoteStockError(`${product.sku}: ${units.length} serial numbers are recorded on this delivery, so it can't go below ${units.length}`)
    }
    if (product.trackingType === "serial" && (await stockWithoutSerial(tx, productId)).lt(decrease)) {
      throw new GoodsReceivedNoteStockError(`${product.sku}: the units left without a serial number are fewer than the ${decrease} to take back`)
    }
  }
}
