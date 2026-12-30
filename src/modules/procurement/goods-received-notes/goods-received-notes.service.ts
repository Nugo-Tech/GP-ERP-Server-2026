import { Prisma, type GoodsReceivedNoteStatus } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { paginate, searchWords } from "#http/pagination.js"
import { documentMadeWith } from "#http/requestKey.js"
import { NO_QUANTITY, assertQuantityFits } from "#money/quantities.js"
import type { Actor } from "#security/auth.plugin.js"
import type { ApprovalScreen } from "#modules/admin/approvals/approvals.rules.js"
import { approveOnSave, isApprovalRequired, listApprovals } from "#modules/admin/approvals/approvals.service.js"
import { nextDocumentNumber } from "#modules/system/numbers/numbers.service.js"
import { registerUnits } from "#modules/warehouse/serial-items/serial-items.service.units.js"
import { getSettings, today } from "#modules/admin/settings/settings.service.js"
import { lockProducts, receive } from "#modules/warehouse/stock/stock.service.js"
import { pickedWarehouse } from "#modules/warehouse/warehouses/warehouses.service.js"
import {
  GoodsReceivedNoteQuantityError,
  GoodsReceivedNoteSerialsError,
  GoodsReceivedNoteSourceError,
  GoodsReceivedNoteStatusError,
} from "./goods-received-notes.errors.js"
import { EDITABLE_STATUSES, lineBalance, NOT_IN_STOCK_STATUSES, statusAfterEdit } from "./goods-received-notes.rules.js"
import type { AddSerialsBody, DeliveryBody, ListGoodsReceivedNotesQuery } from "./goods-received-notes.schema.js"

// The goods received against one order, the last step of IR → purchase order → GRN (docs/decisions/document-lifecycles.md).
// The "order" is a local IR's approved purchase order, or an approved international IR (which has no PO); the GRN
// stores the IR, and the PO is the IR's. One GRN per order, ever, made as a draft by the PO's or the IR's own action
// (createDraftGoodsReceivedNote). In draft, deliveries are entered and nothing goes into stock. Before its first goods go
// into stock it is submitted and approved (goods-received-notes.service.approval.ts), unless Admin → Approvals says GRNs
// don't need approval. Marking it partially completed puts what was entered into stock; it stays editable
// (goods-received-notes.service.edit.ts) until it is completed, and later deliveries need no second approval. It can be
// cancelled only while nothing is in stock: goods that moved are corrected by a return.
// Every write locks the IR row first, then the GRN's.
// Deliveries imported from the old system (isImported, scripts/import-old-supply.ts) need no serials.

export const SCREEN = "GOODS_RECEIVED_NOTES" satisfies ApprovalScreen

const person = { select: { id: true, name: true } } as const
const productRef = { select: { sku: true, title: true, imageUrl: true, trackingType: true } } as const
const supplierRef = { select: { id: true, code: true, name: true } } as const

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

const orderLineSelect = {
  where: { isDeleted: false },
  orderBy: { lineNo: "asc" },
  select: { productId: true, quantity: true, product: productRef },
} as const

type Tx = Prisma.TransactionClient
type Reader = Tx | typeof db
export type LockedNote = Awaited<ReturnType<typeof lockGoodsReceivedNote>>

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
    serialCounts(db, id),
    importedQuantities(db, id),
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
    const saved = await tx.goodsReceivedNoteDelivery.create({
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
    await saveDeliveryItems(tx, id, saved.id, delivery.items, actor)
    await refreshLines(tx, id, delivery.items, actor)
    await reopenAfterEdit(tx, note, true, actor)
  })
  return getGoodsReceivedNote(id)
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
    let rest = units
    for (const { delivery, missing: gap } of gaps) {
      const chunk = rest.slice(0, Math.max(gap, 0))
      rest = rest.slice(chunk.length)
      if (chunk.length === 0) continue
      const remarks = `${note.grnNumber} delivery ${delivery.deliveryNo}`
      await registerUnits(tx, productId, chunk, { warehouseId, goodsReceivedNoteDeliveryId: delivery.id, remarks }, actor)
    }
  })
  return getGoodsReceivedNote(id)
}

/** Locks the GRN's IR, then the GRN, and returns the GRN. 404 when it doesn't exist or is deleted. */
export async function lockGoodsReceivedNote(tx: Tx, id: number) {
  const found = await tx.goodsReceivedNote.findUnique({ where: { id }, select: { internalRequisitionId: true, isDeleted: true } })
  if (!found || found.isDeleted) throw new NotFoundError("GRN", String(id))
  await tx.$executeRaw`SELECT 1 FROM "InternalRequisition" WHERE id = ${found.internalRequisitionId} FOR UPDATE`
  await tx.$executeRaw`SELECT 1 FROM "GoodsReceivedNote" WHERE id = ${id} FOR UPDATE`
  return tx.goodsReceivedNote.findUniqueOrThrow({ where: { id }, select: { id: true, grnNumber: true, status: true } })
}

export function assertEditable(note: LockedNote) {
  if (!openStatuses.includes(note.status)) throw new GoodsReceivedNoteStatusError(`${note.grnNumber} is finished or cancelled, so it can't be changed`)
}

export function assertSomethingReceived(note: LockedNote, lines: { receivedQuantity: Prisma.Decimal }[]) {
  if (lines.every((line) => line.receivedQuantity.isZero())) throw new GoodsReceivedNoteQuantityError(`Nothing has been received on ${note.grnNumber} yet`)
}

/**
 * Goods go into stock only once the GRN is approved; one approval covers every later delivery. A draft goes through
 * while GRNs don't need approval, approved automatically.
 */
async function assertApproved(tx: Tx, note: LockedNote, actor: Actor) {
  if (note.status === "approved" || note.status === "partiallyCompleted") return
  if (note.status === "pending") throw new GoodsReceivedNoteStatusError(`${note.grnNumber} is waiting for approval. Its goods can go into stock once it is approved.`)
  if (note.status === "rejected") throw new GoodsReceivedNoteStatusError(`${note.grnNumber} was rejected. Correct its deliveries and submit it for approval again.`)
  if (await isApprovalRequired(SCREEN, tx)) {
    throw new GoodsReceivedNoteStatusError(`${note.grnNumber} must be approved before its goods go into stock. Submit it for approval first.`)
  }
  await approveOnSave(tx, SCREEN, note.id, actor)
}

/** After a delivery is entered or edited: back to draft when it must be approved (again). */
export async function reopenAfterEdit(tx: Tx, note: LockedNote, goodsChanged: boolean, actor: Actor) {
  const status = statusAfterEdit(note.status, goodsChanged)
  if (status !== note.status) await setStatus(tx, note.id, { status }, actor)
}

/** Every product sent is a line of the GRN. */
export async function assertOnGoodsReceivedNote(tx: Tx, note: LockedNote, items: DeliveryBody["items"]) {
  const lines = await tx.goodsReceivedNoteItem.findMany({ where: { goodsReceivedNoteId: note.id, isDeleted: false }, select: { productId: true, product: { select: { sku: true, soldInFractions: true } } } })
  const stranger = items.find((item) => !lines.some((line) => line.productId === item.productId))
  if (stranger) throw new BadRequestError(`Product ${stranger.productId} isn't on ${note.grnNumber}`)
  for (const line of lines) assertQuantityFits(line.product, items.find((item) => item.productId === line.productId)?.quantity ?? NO_QUANTITY)
}

/** The delivery's lines: what came of each product, on its GRN line (lines with 0 aren't stored). */
export async function saveDeliveryItems(tx: Tx, goodsReceivedNoteId: number, deliveryId: number, items: DeliveryBody["items"], actor: Actor) {
  const lines = await tx.goodsReceivedNoteItem.findMany({ where: { goodsReceivedNoteId, isDeleted: false }, select: { id: true, productId: true } })
  await tx.goodsReceivedNoteDeliveryItem.createMany({
    data: items
      .filter((item) => item.quantity.gt(0))
      .flatMap(({ productId, quantity, remarks }) => {
        const line = lines.find((row) => row.productId === productId)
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

/** The GRN as the source of its stock movements. */
export function grnSource(note: { id: number; grnNumber: string }, remarks: string) {
  return { goodsReceivedNoteId: note.id, reference: note.grnNumber, remarks }
}

type Order = NonNullable<Awaited<ReturnType<typeof loadOrder>>>

/**
 * The IR with what a GRN receives against: its order lines (the PO's for a local IR, none until it has one; the IR's
 * for an international one), each with what its GRN has received, and the GRN, if it has one (a cancelled one
 * included: one GRN per order, ever). null when the IR doesn't exist or is deleted.
 */
async function loadOrder(reader: Reader, internalRequisitionId: number) {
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

export function linesOf(tx: Tx, goodsReceivedNoteId: number) {
  return tx.goodsReceivedNoteItem.findMany({
    where: { goodsReceivedNoteId, isDeleted: false },
    orderBy: { lineNo: "asc" },
    select: { id: true, productId: true, orderedQuantity: true, receivedQuantity: true, excessReason: true, product: { select: { sku: true } } },
  })
}

function deliveriesNotInStock(tx: Tx, goodsReceivedNoteId: number) {
  return tx.goodsReceivedNoteDelivery.findMany({
    where: { goodsReceivedNoteId, isDeleted: false, stockedAt: null },
    orderBy: { deliveryNo: "asc" },
    select: { id: true, deliveryNo: true, warehouseId: true, items: { where: { isDeleted: false }, select: { productId: true, quantity: true } } },
  })
}

/** Each entered delivery's goods into its warehouse's stock, and the delivery marked as in stock. */
async function putInStock(tx: Tx, note: LockedNote, deliveries: Awaited<ReturnType<typeof deliveriesNotInStock>>, actor: Actor) {
  await lockProducts(tx, deliveries.flatMap((delivery) => delivery.items.map((item) => item.productId)))
  const now = new Date()
  for (const delivery of deliveries) {
    await receive(tx, delivery.warehouseId, delivery.items, grnSource(note, `GRN delivery ${delivery.deliveryNo}`), actor)
    await tx.goodsReceivedNoteDelivery.update({ where: { id: delivery.id }, data: { stockedAt: now, modifiedBy: actor.id, modifiedAt: now } })
  }
}

export function setStatus(tx: Tx, id: number, data: Prisma.GoodsReceivedNoteUncheckedUpdateInput, actor: Actor) {
  return tx.goodsReceivedNote.update({ where: { id }, data: { ...data, modifiedBy: actor.id, modifiedAt: new Date() } })
}

/** For each delivery in stock (not imported), oldest first: how many of the product's units still miss a serial. */
async function serialGaps(tx: Tx, goodsReceivedNoteId: number, productId: string) {
  const [delivered, entered] = await Promise.all([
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
  return delivered.map(({ quantity, delivery }) => ({
    delivery,
    missing: quantity.toNumber() - (entered.find((row) => row.goodsReceivedNoteDeliveryId === delivery.id)?._count._all ?? 0),
  }))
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
async function serialCounts(reader: Reader, goodsReceivedNoteId: number) {
  const rows = await reader.serialItem.groupBy({
    by: ["productId"],
    where: { isDeleted: false, goodsReceivedNoteDelivery: { goodsReceivedNoteId } },
    _count: { _all: true },
  })
  return new Map(rows.map((row) => [row.productId, row._count._all]))
}

/** What each product received on imported deliveries (recorded in the old system), whose units need no serials. */
async function importedQuantities(reader: Reader, goodsReceivedNoteId: number) {
  const rows = await reader.goodsReceivedNoteDeliveryItem.groupBy({
    by: ["productId"],
    where: { isDeleted: false, delivery: { goodsReceivedNoteId, isImported: true, isDeleted: false } },
    _sum: { quantity: true },
  })
  return new Map(rows.map((row) => [row.productId, row._sum.quantity ?? NO_QUANTITY]))
}
