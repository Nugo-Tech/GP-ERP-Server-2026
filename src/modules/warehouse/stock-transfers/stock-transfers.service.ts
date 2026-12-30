import type { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { paginate, searchWords } from "#http/pagination.js"
import { documentMadeWith } from "#http/requestKey.js"
import type { Actor } from "#security/auth.plugin.js"
import { approveOnSave, listApprovals, recordApproval, savedStatus } from "#modules/admin/approvals/approvals.service.js"
import { nextDocumentNumber } from "#modules/system/numbers/numbers.service.js"
import { lockProducts, receiveForInvoice, receiveTransfer, send, type StockMovementSource } from "#modules/warehouse/stock/stock.service.js"
import { pickedWarehouse } from "#modules/warehouse/warehouses/warehouses.service.js"
import {
  StockTransferNotCancellableError,
  StockTransferNotEditableError,
  StockTransferNotPendingError,
  StockTransferQuantityError,
  StockTransferStatusError,
} from "./stock-transfers.errors.js"
import { changesByProduct, holdingStatuses, reservationDifference } from "./stock-transfers.rules.js"
import type {
  BatchBody,
  CreateStockTransferBody,
  ListStockTransfersQuery,
  StockTransferItemInput,
  UpdateStockTransferBody,
} from "./stock-transfers.schema.js"
import { assertLines, lockInvoicesAndProducts, lockLinesForInvoice, releaseLines, reserveLines } from "./stock-transfers.service.stock.js"

// Stock transfers (docs/plans/warehouses.md §5.4): moving stock from one warehouse to another, like a purchase order
// and its GRN. Making one reserves its lines in the source (the stock module's `reserve`), so they can't be sold or
// taken elsewhere; a shipment sends some of them (on hand and reserved down, in transit up); a receipt takes them in at
// the destination (available there again). A line may move a finalized invoice's committed stock instead
// (`invoiceId`): it stays committed to the invoice the whole way, unless the invoice is cancelled meanwhile, when the
// goods simply become available. Approval is the Admin → Approvals setting (STOCK_TRANSFERS). Nothing is lost in
// transit: once anything is sent the transfer can't be cancelled, only received.
// Locks, always in this order: the transfer, then the invoices its lines name (id order), then the products (id order,
// as invoices and GRNs lock them). Transfers move quantities only: no serial numbers are sent or received
// (docs/plans/serial-numbers.md §C).

type Tx = Prisma.TransactionClient

const SCREEN = "STOCK_TRANSFERS"

const person = { select: { id: true, name: true } } as const

const summaryInclude = { creator: person } satisfies Prisma.StockTransferInclude

const batchInclude = {
  where: { isDeleted: false },
  include: {
    items: { where: { isDeleted: false }, select: { id: true, stockTransferItemId: true, quantity: true }, orderBy: { id: "asc" } },
    creator: person,
  },
} as const

const detailInclude = {
  ...summaryInclude,
  items: {
    where: { isDeleted: false },
    orderBy: { lineNo: "asc" },
    include: {
      product: { select: { sku: true, title: true, imageUrl: true, trackingType: true } },
      invoice: { select: { id: true, invoiceNumber: true } },
    },
  },
  shipments: { ...batchInclude, orderBy: { shipmentNo: "asc" } },
  receipts: { ...batchInclude, orderBy: { receiptNo: "asc" } },
  canceller: person,
} satisfies Prisma.StockTransferInclude

/** Locks the transfer row and returns it with its lines. */
async function lockTransfer(tx: Tx, id: number) {
  await tx.$executeRaw`SELECT 1 FROM "StockTransfer" WHERE id = ${id} FOR UPDATE`
  const transfer = await tx.stockTransfer.findUnique({
    where: { id },
    include: {
      items: {
        where: { isDeleted: false },
        orderBy: { lineNo: "asc" },
        include: { product: { select: { sku: true } } },
      },
    },
  })
  if (!transfer || transfer.isDeleted) throw new NotFoundError("Stock transfer", String(id))
  return transfer
}

type LockedTransfer = Awaited<ReturnType<typeof lockTransfer>>

/** Locks a transfer to approve or reject it: pending only. */
async function lockPendingTransfer(tx: Tx, id: number) {
  const transfer = await lockTransfer(tx, id)
  if (transfer.status !== "pending") throw new StockTransferNotPendingError(transfer.stockTransferNumber, transfer.status)
  return transfer
}

/** Saves a transfer's lines, numbered in the order given. */
async function createLines(tx: Tx, stockTransferId: number, items: readonly StockTransferItemInput[], actor: Actor) {
  await tx.stockTransferItem.createMany({ data: items.map((item, index) => ({ ...item, lineNo: index + 1, stockTransferId, createdBy: actor.id })) })
}

/** Each sent or received line with the transfer's line it names (400 for a line of another transfer). */
function pickLines(transfer: LockedTransfer, items: BatchBody["items"]) {
  return items.map((item) => {
    const line = transfer.items.find((transferLine) => transferLine.id === item.stockTransferItemId)
    if (!line) throw new BadRequestError(`Line ${item.stockTransferItemId} isn't on ${transfer.stockTransferNumber}`)
    return { line, item }
  })
}

function sourceOf(transfer: { id: number; stockTransferNumber: string }, remarks: string): StockMovementSource {
  return { stockTransferId: transfer.id, reference: transfer.stockTransferNumber, remarks }
}

export function listStockTransfers({ q, since, status, warehouseId, ...page }: ListStockTransfersQuery) {
  const where: Prisma.StockTransferWhereInput = {
    AND: [
      ...searchWords(q).map((word) => ({ stockTransferNumber: { contains: word, mode: "insensitive" as const } })),
      since ? { OR: [{ createdAt: { gte: since } }, { status: { in: holdingStatuses } }] } : {},
      warehouseId ? { OR: [{ fromWarehouseId: warehouseId }, { toWarehouseId: warehouseId }] } : {},
    ],
    ...(status && { status }),
    isDeleted: false,
  }
  return paginate(
    page,
    (args) => db.stockTransfer.findMany({ where, include: summaryInclude, orderBy: { id: "desc" }, ...args }),
    () => db.stockTransfer.count({ where }),
  )
}

/** List rows of just these transfers, e.g. the ones a live `stockTransfer` event named. */
export function listStockTransfersByIds(ids: number[]) {
  return db.stockTransfer.findMany({ where: { id: { in: ids }, isDeleted: false }, include: summaryInclude, orderBy: { id: "desc" } })
}

export async function getStockTransfer(id: number) {
  const [transfer, approvals] = await Promise.all([
    db.stockTransfer.findUnique({ where: { id }, include: detailInclude }),
    listApprovals(SCREEN, id),
  ])
  if (!transfer || transfer.isDeleted) throw new NotFoundError("Stock transfer", String(id))
  return { ...transfer, approvals }
}

/**
 * How much of an invoice's committed stock is on transfers (reserved until sent, in transit until received), per
 * product. Cancelling the invoice releases only the rest; its delivery note can't be issued while any is.
 */
export async function invoiceStockOnTransfers(tx: Prisma.TransactionClient, invoiceId: number) {
  const lines = await tx.stockTransferItem.findMany({
    where: { invoiceId, isDeleted: false, stockTransfer: { status: { in: holdingStatuses } } },
    select: { productId: true, quantity: true, receivedQuantity: true, stockTransfer: { select: { stockTransferNumber: true } } },
  })
  return lines
    .map((line) => ({ productId: line.productId, quantity: line.quantity.sub(line.receivedQuantity), stockTransferNumber: line.stockTransfer.stockTransferNumber }))
    .filter((line) => line.quantity.gt(0))
}

/** Saved as pending, or approved when transfers don't need approval; its lines are reserved in the source at once. */
export async function createStockTransfer({ fromWarehouseId, toWarehouseId, remarks, items }: CreateStockTransferBody, actor: Actor, requestKey?: string) {
  const { id } = await db.$transaction(async (tx) => {
    const existingTransferId = await documentMadeWith(tx, "StockTransfer", requestKey)
    if (existingTransferId) return { id: existingTransferId }
    await pickedWarehouse(tx, fromWarehouseId)
    await pickedWarehouse(tx, toWarehouseId)
    await lockInvoicesAndProducts(tx, items)
    await assertLines(tx, items, null)
    const status = await savedStatus(SCREEN, tx)
    const transfer = await tx.stockTransfer.create({
      data: {
        stockTransferNumber: await nextDocumentNumber(tx, "ST", actor.branchId),
        requestKey,
        fromWarehouseId,
        toWarehouseId,
        remarks,
        status,
        branchId: actor.branchId,
        createdBy: actor.id,
      },
    })
    await createLines(tx, transfer.id, items, actor)
    await reserveLines(tx, fromWarehouseId, items, sourceOf(transfer, "Stock transfer made"), actor)
    if (status === "approved") await approveOnSave(tx, SCREEN, transfer.id, actor)
    return transfer
  })
  return getStockTransfer(id)
}

/**
 * Pending and rejected only. `items` replaces every line. The reservation follows: a pending transfer reserves or gives
 * back the difference; a rejected one held nothing, so it reserves its lines again (refused if the stock has gone).
 * Every save sets the status again as on create, so editing a rejected transfer submits it again.
 */
export async function updateStockTransfer(id: number, { items, ...fields }: UpdateStockTransferBody, actor: Actor) {
  await db.$transaction(async (tx) => {
    const before = await lockTransfer(tx, id)
    if (before.status !== "pending" && before.status !== "rejected") throw new StockTransferNotEditableError(before.stockTransferNumber, before.status)
    const fromWarehouseId = fields.fromWarehouseId ?? before.fromWarehouseId
    const toWarehouseId = fields.toWarehouseId ?? before.toWarehouseId
    if (fromWarehouseId === toWarehouseId) throw new BadRequestError("Pick two different warehouses")
    await pickedWarehouse(tx, fromWarehouseId)
    await pickedWarehouse(tx, toWarehouseId)

    const held = before.status === "pending" ? before.items : []
    const lines = items ?? before.items.map(({ productId, quantity, invoiceId }) => ({ productId, quantity, invoiceId }))
    await lockInvoicesAndProducts(tx, [...held, ...lines])
    await assertLines(tx, lines, id)

    const modified = { modifiedBy: actor.id, modifiedAt: new Date() }
    if (items) {
      await tx.stockTransferItem.updateMany({ where: { stockTransferId: id, isDeleted: false }, data: { isDeleted: true, ...modified } })
      await createLines(tx, id, items, actor)
    }
    const status = await savedStatus(SCREEN, tx)
    await tx.stockTransfer.update({ where: { id }, data: { ...fields, status, ...modified } })

    // Give back first, then reserve, so stock freed by a smaller line can go to a bigger one.
    const source = sourceOf(before, before.status === "rejected" ? "Stock transfer resubmitted" : "Stock transfer edited")
    if (fromWarehouseId === before.fromWarehouseId) {
      const { less, more } = reservationDifference(held, lines)
      await releaseLines(tx, fromWarehouseId, less, source, actor)
      await reserveLines(tx, fromWarehouseId, more, source, actor)
    } else {
      await releaseLines(tx, before.fromWarehouseId, held, source, actor)
      await reserveLines(tx, fromWarehouseId, lines, source, actor)
    }
    if (status === "approved") await approveOnSave(tx, SCREEN, id, actor)
  })
  return getStockTransfer(id)
}

/** Approves a pending transfer (no stock moves: it was reserved when made). */
export async function approveStockTransfer(id: number, actor: Actor) {
  await db.$transaction(async (tx) => {
    await lockPendingTransfer(tx, id)
    await tx.stockTransfer.update({ where: { id }, data: { status: "approved", modifiedBy: actor.id, modifiedAt: new Date() } })
    await recordApproval(tx, { screen: SCREEN, documentId: id, decision: "approved" }, actor)
  })
  return getStockTransfer(id)
}

/** Rejects a pending transfer, with a reason, and gives its reservation back. It can be edited and resubmitted. */
export async function rejectStockTransfer(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const transfer = await lockPendingTransfer(tx, id)
    await lockInvoicesAndProducts(tx, transfer.items)
    await releaseLines(tx, transfer.fromWarehouseId, transfer.items, sourceOf(transfer, `Stock transfer rejected: ${reason}`), actor)
    await tx.stockTransfer.update({ where: { id }, data: { status: "rejected", modifiedBy: actor.id, modifiedAt: new Date() } })
    await recordApproval(tx, { screen: SCREEN, documentId: id, decision: "rejected", reason }, actor)
  })
  return getStockTransfer(id)
}

/** Cancels a transfer nothing has been sent of, with a reason; a pending or approved one gives its reservation back. */
export async function cancelStockTransfer(id: number, reason: string, actor: Actor) {
  await db.$transaction(async (tx) => {
    const transfer = await lockTransfer(tx, id)
    if (!["pending", "approved", "rejected"].includes(transfer.status)) {
      throw new StockTransferNotCancellableError(transfer.stockTransferNumber, transfer.status)
    }
    if (transfer.status !== "rejected") {
      await lockInvoicesAndProducts(tx, transfer.items)
      await releaseLines(tx, transfer.fromWarehouseId, transfer.items, sourceOf(transfer, `Stock transfer cancelled: ${reason}`), actor)
    }
    const now = new Date()
    await tx.stockTransfer.update({
      where: { id },
      data: { status: "cancelled", cancelReason: reason, cancelledBy: actor.id, cancelledAt: now, modifiedBy: actor.id, modifiedAt: now },
    })
  })
  return getStockTransfer(id)
}

/** Sends a shipment: per line, up to what is still to send. Its goods leave the source (on hand and reserved down) and are in transit. */
export async function sendShipment(id: number, { remarks, items }: BatchBody, actor: Actor, requestKey?: string) {
  await db.$transaction(async (tx) => {
    if (await documentMadeWith(tx, "StockTransferShipment", requestKey)) return
    const transfer = await lockTransfer(tx, id)
    if (transfer.status !== "approved" && transfer.status !== "inTransit") {
      throw new StockTransferStatusError(`${transfer.stockTransferNumber} is ${transfer.status}: only an approved transfer can be sent`)
    }
    const lines = pickLines(transfer, items)
    await lockProducts(tx, lines.map(({ line }) => line.productId))

    const shipment = await tx.stockTransferShipment.create({
      data: {
        stockTransferId: id,
        shipmentNo: (await tx.stockTransferShipment.count({ where: { stockTransferId: id } })) + 1,
        requestKey,
        remarks,
        createdBy: actor.id,
      },
    })
    for (const { line, item } of lines) {
      const left = line.quantity.sub(line.sentQuantity)
      if (item.quantity.gt(left)) {
        throw new StockTransferQuantityError(`${line.product.sku}: ${item.quantity} to send, but only ${left} left on line ${line.lineNo}`)
      }
      await tx.stockTransferItem.update({
        where: { id: line.id },
        data: { sentQuantity: { increment: item.quantity }, modifiedBy: actor.id, modifiedAt: new Date() },
      })
    }
    await tx.stockTransferShipmentItem.createMany({
      data: lines.map(({ line, item }) => ({ shipmentId: shipment.id, stockTransferItemId: line.id, quantity: item.quantity, createdBy: actor.id })),
    })
    const sent = lines.map(({ line, item }) => ({ productId: line.productId, quantity: item.quantity }))
    const source = sourceOf(transfer, `Sent on ${transfer.stockTransferNumber} (shipment ${shipment.shipmentNo})`)
    await send(tx, transfer.fromWarehouseId, changesByProduct(sent), source, actor)
    await tx.stockTransfer.update({ where: { id }, data: { status: "inTransit", modifiedBy: actor.id, modifiedAt: new Date() } })
  })
  return getStockTransfer(id)
}

/**
 * Receives goods at the destination: per line, up to what is in transit (any shipment). They are on hand there and
 * available, or committed again to the invoice whose stock the line moves (if it is still finalized). Completed once
 * every line is fully sent and received.
 */
export async function receiveGoods(id: number, { remarks, items }: BatchBody, actor: Actor, requestKey?: string) {
  await db.$transaction(async (tx) => {
    if (await documentMadeWith(tx, "StockTransferReceipt", requestKey)) return
    const transfer = await lockTransfer(tx, id)
    if (transfer.status !== "inTransit") {
      throw new StockTransferStatusError(`${transfer.stockTransferNumber} is ${transfer.status}: there is nothing in transit to receive`)
    }
    const lines = pickLines(transfer, items)
    const invoiceLineIds = await lockLinesForInvoice(tx, lines.map(({ line }) => line))
    await lockProducts(tx, lines.map(({ line }) => line.productId))

    const receipt = await tx.stockTransferReceipt.create({
      data: {
        stockTransferId: id,
        receiptNo: (await tx.stockTransferReceipt.count({ where: { stockTransferId: id } })) + 1,
        requestKey,
        remarks,
        createdBy: actor.id,
      },
    })
    for (const { line, item } of lines) {
      const inTransit = line.sentQuantity.sub(line.receivedQuantity)
      if (item.quantity.gt(inTransit)) {
        throw new StockTransferQuantityError(`${line.product.sku}: ${item.quantity} received, but only ${inTransit} in transit on line ${line.lineNo}`)
      }
      await tx.stockTransferItem.update({
        where: { id: line.id },
        data: { receivedQuantity: { increment: item.quantity }, modifiedBy: actor.id, modifiedAt: new Date() },
      })
    }
    await tx.stockTransferReceiptItem.createMany({
      data: lines.map(({ line, item }) => ({ receiptId: receipt.id, stockTransferItemId: line.id, quantity: item.quantity, createdBy: actor.id })),
    })
    const received = lines.map(({ line, item }) => ({ productId: line.productId, quantity: item.quantity, isForInvoice: invoiceLineIds.has(line.id) }))
    const source = sourceOf(transfer, `Received on ${transfer.stockTransferNumber} (receipt ${receipt.receiptNo})`)
    await receiveTransfer(tx, transfer.toWarehouseId, changesByProduct(received.filter((change) => !change.isForInvoice)), source, actor)
    await receiveForInvoice(tx, transfer.toWarehouseId, changesByProduct(received.filter((change) => change.isForInvoice)), source, actor)

    const openLineCount = await tx.stockTransferItem.count({
      where: { stockTransferId: id, isDeleted: false, receivedQuantity: { lt: tx.stockTransferItem.fields.quantity } },
    })
    if (openLineCount === 0) await tx.stockTransfer.update({ where: { id }, data: { status: "completed", modifiedBy: actor.id, modifiedAt: new Date() } })
  })
  return getStockTransfer(id)
}
