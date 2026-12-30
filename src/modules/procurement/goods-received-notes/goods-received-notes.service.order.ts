import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { NO_QUANTITY } from "#money/quantities.js"
import type { Actor } from "#security/auth.plugin.js"
import { nextDocumentNumber } from "#modules/system/numbers/numbers.service.js"
import { GoodsReceivedNoteSourceError } from "./goods-received-notes.errors.js"
import { productRef, supplierRef } from "./goods-received-notes.service.js"

// The order a GRN receives against: a local IR's approved purchase order, or an approved international IR (which has no
// PO). The GRN stores the IR, and the PO is the IR's. One GRN per order, ever, made as a draft by the PO's or the IR's
// own action.

const orderLineSelect = {
  where: { isDeleted: false },
  orderBy: { lineNo: "asc" },
  select: { productId: true, quantity: true, product: productRef },
} as const

type Tx = Prisma.TransactionClient

type Order = NonNullable<Awaited<ReturnType<typeof loadOrder>>>

/**
 * The IR with what a GRN receives against: its order lines (the PO's for a local IR, none until it has one; the IR's
 * for an international one), each with what its GRN has received, and the GRN, if it has one (a cancelled one
 * included: one GRN per order, ever). null when the IR doesn't exist or is deleted.
 */
async function loadOrder(reader: Tx | typeof db, internalRequisitionId: number) {
  const requisition = await reader.internalRequisition.findUnique({
    where: { id: internalRequisitionId },
    select: {
      id: true,
      internalRequisitionNumber: true,
      isInternational: true,
      status: true,
      isDeleted: true,
      supplier: supplierRef,
      items: orderLineSelect,
      purchaseOrder: { select: { id: true, purchaseOrderNumber: true, status: true, supplier: supplierRef, items: orderLineSelect } },
      goodsReceivedNotes: {
        where: { isDeleted: false },
        select: {
          id: true,
          grnNumber: true,
          status: true,
          items: { where: { isDeleted: false }, select: { productId: true, receivedQuantity: true } },
        },
      },
    },
  })
  if (!requisition || requisition.isDeleted) return null

  const { purchaseOrder } = requisition
  const note = requisition.goodsReceivedNotes[0] ?? null
  const received = new Map((note?.items ?? []).map((item) => [item.productId, item.receivedQuantity]))
  const orderLines = requisition.isInternational ? requisition.items : (purchaseOrder?.items ?? [])
  const lines = orderLines.map(({ productId, product, quantity }) => ({
    productId,
    product,
    orderedQuantity: quantity,
    receivedQuantity: received.get(productId) ?? NO_QUANTITY,
  }))
  // The goods come from the PO's supplier, which can differ from the IR's.
  return { requisition, purchaseOrder, supplier: (purchaseOrder ?? requisition).supplier, lines, note }
}

/** Why the order's GRN can't be created: it has one already, or its IR or PO isn't approved. null when it can. */
function creationProblem({ requisition, purchaseOrder, note }: Order) {
  const number = requisition.internalRequisitionNumber
  if (note) return `${number} already has ${note.grnNumber}`
  if (requisition.isInternational) return requisition.status === "approved" ? null : `${number} must be approved before its GRN is created`
  if (!purchaseOrder) return `${number} has no purchase order yet`
  return purchaseOrder.status === "approved" ? null : `Purchase order ${purchaseOrder.purchaseOrderNumber} must be approved before its GRN is created`
}

/** What the IR's order has received so far, its GRN, and why its GRN can't be created now, if it can't. */
export async function getOrderReceipt(internalRequisitionId: number) {
  const order = await loadOrder(db, internalRequisitionId)
  if (!order) throw new NotFoundError("Internal requisition", String(internalRequisitionId))
  const { requisition, purchaseOrder, supplier, lines, note } = order
  return {
    internalRequisitionId: requisition.id,
    internalRequisitionNumber: requisition.internalRequisitionNumber,
    isInternational: requisition.isInternational,
    purchaseOrder: purchaseOrder && { id: purchaseOrder.id, purchaseOrderNumber: purchaseOrder.purchaseOrderNumber, status: purchaseOrder.status },
    supplier,
    lines,
    goodsReceivedNote: note && { id: note.id, grnNumber: note.grnNumber, status: note.status },
    blockedReason: creationProblem(order),
  }
}

/**
 * For the PO's and the international IR's "Create draft GRN" / "Finalize and create GRN", in their transaction with
 * the IR row locked: makes the order's GRN as a draft, one line per order line, nothing in stock. Returns its id.
 */
export async function createDraftGoodsReceivedNote(tx: Tx, internalRequisitionId: number, actor: Actor, requestKey?: string) {
  const order = await loadOrder(tx, internalRequisitionId)
  if (!order) throw new BadRequestError(`Internal requisition ${internalRequisitionId} doesn't exist or is deleted`)
  const problem = creationProblem(order)
  if (problem) throw new GoodsReceivedNoteSourceError(problem)

  const note = await tx.goodsReceivedNote.create({
    data: {
      grnNumber: await nextDocumentNumber(tx, "GR", actor.branchId),
      requestKey,
      internalRequisitionId,
      supplierId: order.supplier.id,
      status: "draft",
      branchId: actor.branchId,
      createdBy: actor.id,
    },
  })
  await tx.goodsReceivedNoteItem.createMany({
    data: order.lines.map((line, index) => ({
      goodsReceivedNoteId: note.id,
      lineNo: index + 1,
      productId: line.productId,
      orderedQuantity: line.orderedQuantity,
      createdBy: actor.id,
    })),
  })
  return note.id
}
