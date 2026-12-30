import { Prisma, type GoodsReceivedNoteStatus } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { NotFoundError } from "#http/errors.js"
import { paginate, searchWords } from "#http/pagination.js"
import { NO_QUANTITY } from "#money/quantities.js"
import type { Actor } from "#security/auth.plugin.js"
import type { ApprovalScreen } from "#modules/admin/approvals/approvals.rules.js"
import { isApprovalRequired, listApprovals } from "#modules/admin/approvals/approvals.service.js"
import { GoodsReceivedNoteQuantityError, GoodsReceivedNoteStatusError } from "./goods-received-notes.errors.js"
import { EDITABLE_STATUSES, lineBalance, NOT_IN_STOCK_STATUSES } from "./goods-received-notes.rules.js"
import type { ListGoodsReceivedNotesQuery } from "./goods-received-notes.schema.js"

// The goods received against one order, the last step of IR → purchase order → GRN (docs/decisions/document-lifecycles.md).
// It is made as a draft from its order (goods-received-notes.service.order.ts). In draft, deliveries are entered
// (goods-received-notes.service.deliveries.ts) and nothing goes into stock. Before its first goods go into stock it is
// submitted and approved (goods-received-notes.service.approval.ts), unless Admin → Approvals says GRNs don't need
// approval. Marking it partially completed puts what was entered into stock (goods-received-notes.service.stock.ts); it
// stays editable (goods-received-notes.service.edit.ts) until it is completed, and later deliveries need no second
// approval. It can be cancelled only while nothing is in stock: goods that moved are corrected by a return.
// Every write locks the IR row first, then the GRN's.
// Deliveries imported from the old system (isImported, scripts/import-old-supply.ts) need no serials.

export const SCREEN = "GOODS_RECEIVED_NOTES" satisfies ApprovalScreen

const person = { select: { id: true, name: true } } as const
export const productRef = { select: { sku: true, title: true, imageUrl: true, trackingType: true } } as const
export const supplierRef = { select: { id: true, code: true, name: true } } as const

const openStatuses: GoodsReceivedNoteStatus[] = [...EDITABLE_STATUSES]
const notInStockStatuses: GoodsReceivedNoteStatus[] = [...NOT_IN_STOCK_STATUSES]

const summaryInclude = {
  internalRequisition: {
    select: {
      id: true,
      internalRequisitionNumber: true,
      isInternational: true,
      purchaseOrder: { select: { id: true, purchaseOrderNumber: true } },
    },
  },
  supplier: supplierRef,
  creator: person,
  deliveries: {
    where: { isDeleted: false },
    orderBy: { deliveryNo: "asc" },
    select: { deliveryNo: true, receivedDate: true, supplierInvoiceNumber: true },
  },
} satisfies Prisma.GoodsReceivedNoteInclude

// The detail also carries what the printed GRN shows.
const detailInclude = {
  ...summaryInclude,
  supplier: {
    select: {
      id: true,
      code: true,
      name: true,
      vatNumber: true,
      email: true,
      phones: true,
      houseNumber: true,
      street: true,
      city: true,
      district: true,
      province: true,
      country: true,
    },
  },
  items: { where: { isDeleted: false }, orderBy: { lineNo: "asc" }, include: { product: productRef } },
  deliveries: {
    where: { isDeleted: false },
    orderBy: { deliveryNo: "asc" },
    select: {
      id: true,
      deliveryNo: true,
      receivedDate: true,
      supplierInvoiceNumber: true,
      remarks: true,
      isImported: true,
      stockedAt: true,
      warehouseId: true,
      creator: person,
      createdAt: true,
      items: {
        where: { isDeleted: false },
        orderBy: { id: "asc" },
        select: { productId: true, quantity: true, remarks: true, product: { select: { sku: true, title: true } } },
      },
    },
  },
  canceller: person,
} satisfies Prisma.GoodsReceivedNoteInclude

type Tx = Prisma.TransactionClient
export type LockedGoodsReceivedNote = Awaited<ReturnType<typeof lockGoodsReceivedNote>>

/** Locks the GRN's IR, then the GRN, and returns the GRN. 404 when it doesn't exist or is deleted. */
export async function lockGoodsReceivedNote(tx: Tx, id: number) {
  const found = await tx.goodsReceivedNote.findUnique({ where: { id }, select: { internalRequisitionId: true, isDeleted: true } })
  if (!found || found.isDeleted) throw new NotFoundError("GRN", String(id))
  await tx.$executeRaw`SELECT 1 FROM "InternalRequisition" WHERE id = ${found.internalRequisitionId} FOR UPDATE`
  await tx.$executeRaw`SELECT 1 FROM "GoodsReceivedNote" WHERE id = ${id} FOR UPDATE`
  return tx.goodsReceivedNote.findUniqueOrThrow({ where: { id }, select: { id: true, grnNumber: true, status: true } })
}

export function linesOf(tx: Tx, goodsReceivedNoteId: number) {
  return tx.goodsReceivedNoteItem.findMany({
    where: { goodsReceivedNoteId, isDeleted: false },
    orderBy: { lineNo: "asc" },
    select: { id: true, productId: true, orderedQuantity: true, receivedQuantity: true, excessReason: true, product: { select: { sku: true } } },
  })
}

export function setStatus(tx: Tx, id: number, data: Prisma.GoodsReceivedNoteUncheckedUpdateInput, actor: Actor) {
  return tx.goodsReceivedNote.update({ where: { id }, data: { ...data, modifiedBy: actor.id, modifiedAt: new Date() } })
}

/** The GRN as the source of its stock movements. */
export function grnSource(note: { id: number; grnNumber: string }, remarks: string) {
  return { goodsReceivedNoteId: note.id, reference: note.grnNumber, remarks }
}

/** What each product has in stock from the GRN's deliveries. */
function stockedQuantities(deliveries: { stockedAt: Date | null; items: { productId: string; quantity: Prisma.Decimal }[] }[]) {
  const stocked = new Map<string, Prisma.Decimal>()
  for (const item of deliveries.filter((delivery) => delivery.stockedAt).flatMap((delivery) => delivery.items)) {
    stocked.set(item.productId, (stocked.get(item.productId) ?? NO_QUANTITY).add(item.quantity))
  }
  return stocked
}

/** Units with serials per product, over the GRN's deliveries. */
async function serialCounts(goodsReceivedNoteId: number) {
  const unitsByProduct = await db.serialItem.groupBy({
    by: ["productId"],
    where: { isDeleted: false, goodsReceivedNoteDelivery: { goodsReceivedNoteId } },
    _count: { _all: true },
  })
  return new Map(unitsByProduct.map((group) => [group.productId, group._count._all]))
}

/** What each product received on imported deliveries (recorded in the old system), whose units need no serials. */
async function importedQuantities(goodsReceivedNoteId: number) {
  const importedByProduct = await db.goodsReceivedNoteDeliveryItem.groupBy({
    by: ["productId"],
    where: { isDeleted: false, delivery: { goodsReceivedNoteId, isImported: true, isDeleted: false } },
    _sum: { quantity: true },
  })
  return new Map(importedByProduct.map((group) => [group.productId, group._sum.quantity ?? NO_QUANTITY]))
}

export function listGoodsReceivedNotes({ q, since, status, supplierId, ...page }: ListGoodsReceivedNotesQuery) {
  const where: Prisma.GoodsReceivedNoteWhereInput = {
    AND: [
      // Every word must match one of these.
      ...searchWords(q).map((word) => {
        const contains = { contains: word, mode: "insensitive" as const }
        return {
          OR: [
            { grnNumber: contains },
            { deliveries: { some: { supplierInvoiceNumber: contains, isDeleted: false } } },
            { internalRequisition: { internalRequisitionNumber: contains } },
            { internalRequisition: { purchaseOrder: { is: { purchaseOrderNumber: contains } } } },
            { supplier: { code: contains } },
            { supplier: { name: contains } },
          ],
        }
      }),
      // Still open: it stays in a list however old it is.
      since ? { OR: [{ createdAt: { gte: since } }, { status: { in: openStatuses } }] } : {},
    ],
    ...(status && { status }),
    ...(supplierId && { supplierId }),
    isDeleted: false,
  }
  return paginate(
    page,
    (args) => db.goodsReceivedNote.findMany({ where, include: summaryInclude, orderBy: { id: "desc" }, ...args }),
    () => db.goodsReceivedNote.count({ where }),
  )
}

/** List rows of just these GRNs, e.g. the ones a live `goodsReceivedNote` event named. */
export function listGoodsReceivedNotesByIds(ids: number[]) {
  return db.goodsReceivedNote.findMany({ where: { id: { in: ids }, isDeleted: false }, include: summaryInclude, orderBy: { id: "desc" } })
}

export async function getGoodsReceivedNote(id: number) {
  const [note, serials, imported, approvals, approvalRequired] = await Promise.all([
    db.goodsReceivedNote.findUnique({ where: { id }, include: detailInclude }),
    serialCounts(id),
    importedQuantities(id),
    listApprovals(SCREEN, id),
    isApprovalRequired(SCREEN),
  ])
  if (!note || note.isDeleted) throw new NotFoundError("GRN", String(id))
  const stocked = stockedQuantities(note.deliveries)
  const items = note.items.map((item) => {
    const isSerial = item.product.trackingType === "serial"
    const stockedQuantity = stocked.get(item.productId) ?? NO_QUANTITY
    const serialsEntered = isSerial ? (serials.get(item.productId) ?? 0) : 0
    return {
      ...item,
      ...lineBalance(item.orderedQuantity, item.receivedQuantity),
      stockedQuantity,
      serialsEntered,
      serialsMissing: isSerial ? Math.max(0, stockedQuantity.sub(imported.get(item.productId) ?? 0).sub(serialsEntered).toNumber()) : 0,
    }
  })
  return {
    ...note,
    items,
    missesSerials: items.some((item) => item.serialsMissing > 0),
    approvals,
    needsApproval: note.status === "draft" && approvalRequired,
  }
}

/** Only while nothing of it is in stock, approved or not. Its PO or IR stays "GRN created" (decision 3). */
export async function cancelGoodsReceivedNote(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const note = await lockGoodsReceivedNote(tx, id)
    if (note.status === "cancelled") throw new GoodsReceivedNoteStatusError(`${note.grnNumber} is already cancelled`)
    if (!notInStockStatuses.includes(note.status)) {
      throw new GoodsReceivedNoteStatusError(`${note.grnNumber} has put goods in stock, so it can't be cancelled. Goods that arrived are corrected with a return.`)
    }

    await setStatus(tx, id, { status: "cancelled", cancelReason: reason, cancelledBy: actor.id, cancelledAt: new Date() }, actor)
  })
  return getGoodsReceivedNote(id)
}

export function assertEditable(note: LockedGoodsReceivedNote) {
  if (!openStatuses.includes(note.status)) throw new GoodsReceivedNoteStatusError(`${note.grnNumber} is finished or cancelled, so it can't be changed`)
}

export function assertSomethingReceived(note: LockedGoodsReceivedNote, lines: { receivedQuantity: Prisma.Decimal }[]) {
  if (lines.every((line) => line.receivedQuantity.isZero())) throw new GoodsReceivedNoteQuantityError(`Nothing has been received on ${note.grnNumber} yet`)
}
