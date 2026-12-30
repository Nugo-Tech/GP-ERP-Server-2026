import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import type { Actor } from "#security/auth.plugin.js"
import { approveOnSave, isApprovalRequired } from "#modules/admin/approvals/approvals.service.js"
import { lockProducts, receive } from "#modules/warehouse/stock/stock.service.js"
import { GoodsReceivedNoteQuantityError, GoodsReceivedNoteStatusError } from "./goods-received-notes.errors.js"
import {
  assertEditable,
  assertSomethingReceived,
  getGoodsReceivedNote,
  grnSource,
  linesOf,
  lockGoodsReceivedNote,
  SCREEN,
  setStatus,
  type LockedGoodsReceivedNote,
} from "./goods-received-notes.service.js"

// Putting a GRN's entered deliveries into stock: marking it partially completed (it stays editable), or completing it.

type Tx = Prisma.TransactionClient

function deliveriesNotInStock(tx: Tx, goodsReceivedNoteId: number) {
  return tx.goodsReceivedNoteDelivery.findMany({
    where: { goodsReceivedNoteId, isDeleted: false, stockedAt: null },
    orderBy: { deliveryNo: "asc" },
    select: { id: true, deliveryNo: true, warehouseId: true, items: { where: { isDeleted: false }, select: { productId: true, quantity: true } } },
  })
}

/** Each entered delivery's goods into its warehouse's stock, and the delivery marked as in stock. */
async function putInStock(tx: Tx, note: LockedGoodsReceivedNote, deliveries: Awaited<ReturnType<typeof deliveriesNotInStock>>, actor: Actor) {
  await lockProducts(tx, deliveries.flatMap((delivery) => delivery.items.map((item) => item.productId)))
  const now = new Date()
  for (const delivery of deliveries) {
    await receive(tx, delivery.warehouseId, delivery.items, grnSource(note, `GRN delivery ${delivery.deliveryNo}`), actor)
    await tx.goodsReceivedNoteDelivery.update({ where: { id: delivery.id }, data: { stockedAt: now, modifiedBy: actor.id, modifiedAt: now } })
  }
}

/** Puts every delivery entered since the last time into stock; the GRN stays editable. */
export async function markPartiallyCompleted(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockGoodsReceivedNote(tx, id)
    assertEditable(note)
    const entered = await deliveriesNotInStock(tx, id)
    if (entered.length === 0) throw new GoodsReceivedNoteQuantityError(`${note.grnNumber} has nothing new to put in stock. Enter what arrived first.`)

    await assertApproved(tx, note, actor)
    await putInStock(tx, note, entered, actor)
    await setStatus(tx, id, { status: "partiallyCompleted" }, actor)
  })
  return getGoodsReceivedNote(id)
}

/** Final: everything ordered arrived. Puts what is still only entered into stock. */
export async function completeGoodsReceivedNote(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockGoodsReceivedNote(tx, id)
    assertEditable(note)
    const lines = await linesOf(tx, id)
    assertSomethingReceived(note, lines)
    const short = lines.find((line) => line.receivedQuantity.lt(line.orderedQuantity))
    if (short) {
      throw new GoodsReceivedNoteQuantityError(
        `${short.product.sku} is short by ${short.orderedQuantity.sub(short.receivedQuantity)}. Complete it as an incomplete delivery, with a reason.`,
      )
    }

    await assertApproved(tx, note, actor)
    await putInStock(tx, note, await deliveriesNotInStock(tx, id), actor)
    await setStatus(tx, id, { status: "completed" }, actor)
  })
  return getGoodsReceivedNote(id)
}

/** Final with goods still short, and the reason. Puts what is still only entered into stock. */
export async function completeIncompleteGoodsReceivedNote(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockGoodsReceivedNote(tx, id)
    assertEditable(note)
    const lines = await linesOf(tx, id)
    assertSomethingReceived(note, lines)
    if (lines.every((line) => line.receivedQuantity.gte(line.orderedQuantity))) {
      throw new GoodsReceivedNoteQuantityError(`Everything ordered on ${note.grnNumber} has arrived. Complete it instead.`)
    }

    await assertApproved(tx, note, actor)
    await putInStock(tx, note, await deliveriesNotInStock(tx, id), actor)
    await setStatus(tx, id, { status: "completedIncomplete", incompleteReason: reason }, actor)
  })
  return getGoodsReceivedNote(id)
}

/**
 * Goods go into stock only once the GRN is approved; one approval covers every later delivery. A draft goes through
 * while GRNs don't need approval, approved automatically.
 */
async function assertApproved(tx: Tx, note: LockedGoodsReceivedNote, actor: Actor) {
  if (note.status === "approved" || note.status === "partiallyCompleted") return
  if (note.status === "pending") throw new GoodsReceivedNoteStatusError(`${note.grnNumber} is waiting for approval. Its goods can go into stock once it is approved.`)
  if (note.status === "rejected") throw new GoodsReceivedNoteStatusError(`${note.grnNumber} was rejected. Correct its deliveries and submit it for approval again.`)
  if (await isApprovalRequired(SCREEN, tx)) {
    throw new GoodsReceivedNoteStatusError(`${note.grnNumber} must be approved before its goods go into stock. Submit it for approval first.`)
  }
  await approveOnSave(tx, SCREEN, note.id, actor)
}
