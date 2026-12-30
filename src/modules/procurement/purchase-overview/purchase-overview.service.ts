import { Prisma } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { NotFoundError } from "#http/errors.js"
import { paginate } from "#http/pagination.js"
import { NO_QUANTITY, sumQuantities } from "#money/quantities.js"
import type { ApprovalScreen } from "#modules/admin/approvals/approvals.rules.js"
import { getSettings } from "#modules/admin/settings/settings.service.js"
import { parseOrderSearch } from "#modules/sales/sales-overview/sales-overview.rules.search.js"
import { procurementStage, procurementSteps, type Approved } from "./purchase-overview.rules.lifecycle.js"
import type { ListProcurementOrdersQuery } from "./purchase-overview.schema.js"
import { countProcurementOrders, findProcurementOrderIds } from "./purchase-overview.service.query.js"

// The purchase overview: every internal requisition with its purchase order and GRN, read-only. The zod schemas pick
// the fields to send from the rows built here.

const person = { select: { id: true, name: true } } as const
const supplier = { select: { id: true, code: true, name: true } } as const
const lines = { where: { isDeleted: false }, orderBy: { lineNo: "asc" } } as const
const product = { select: { sku: true, title: true } } as const

// What a list row needs. The requisition's or purchase order's line quantities stand in for "ordered" until a GRN
// copies them onto its own lines.
const summaryInclude = {
  supplier,
  creator: person,
  items: { ...lines, select: { lineNo: true, productId: true, quantity: true } },
  purchaseOrder: {
    include: { supplier, creator: person, items: { ...lines, select: { lineNo: true, productId: true, quantity: true } } },
  },
  goodsReceivedNotes: {
    where: { isDeleted: false },
    include: {
      creator: person,
      items: { ...lines, select: { productId: true, orderedQuantity: true, receivedQuantity: true } },
      deliveries: { where: { isDeleted: false }, orderBy: { deliveryNo: "asc" }, include: { creator: person } },
    },
  },
} satisfies Prisma.InternalRequisitionInclude

const detailInclude = {
  ...summaryInclude,
  items: { ...lines, include: { product } },
  purchaseOrder: { include: { supplier, creator: person, items: { ...lines, include: { product } } } },
} satisfies Prisma.InternalRequisitionInclude

const approvalSelect = {
  screen: true,
  documentId: true,
  decision: true,
  isAutomatic: true,
  reason: true,
  createdAt: true,
  creator: person,
} satisfies Prisma.ApprovalSelect

type RequisitionWithDocuments = Prisma.InternalRequisitionGetPayload<{ include: typeof summaryInclude }>
type RequisitionWithProducts = Prisma.InternalRequisitionGetPayload<{ include: typeof detailInclude }>

type ApprovalDecision = Prisma.ApprovalGetPayload<{ select: typeof approvalSelect }>

/**
 * The approve and reject decisions of the orders' requisitions, purchase orders and GRNs, in one query for the whole page
 * (Approval has no foreign key to its document, so Prisma can't include it). Returns a lookup, oldest decision first.
 */
async function approvalsOf(orders: { id: number; purchaseOrder: { id: number } | null; goodsReceivedNotes: { id: number }[] }[]) {
  const decisions: ApprovalDecision[] = await db.approval.findMany({
    where: {
      isDeleted: false,
      OR: [
        { screen: "INTERNAL_REQUISITIONS" satisfies ApprovalScreen, documentId: { in: orders.map((order) => order.id) } },
        {
          screen: "PURCHASE_ORDERS" satisfies ApprovalScreen,
          documentId: { in: orders.flatMap((order) => (order.purchaseOrder ? [order.purchaseOrder.id] : [])) },
        },
        {
          screen: "GOODS_RECEIVED_NOTES" satisfies ApprovalScreen,
          documentId: { in: orders.flatMap((order) => order.goodsReceivedNotes.map((note) => note.id)) },
        },
      ],
    },
    select: approvalSelect,
    orderBy: { id: "asc" },
  })
  const byDocument = new Map<string, ApprovalDecision[]>()
  for (const decision of decisions) {
    const key = `${decision.screen}:${decision.documentId}`
    byDocument.set(key, [...(byDocument.get(key) ?? []), decision])
  }
  return (screen: ApprovalScreen, id: number) => byDocument.get(`${screen}:${id}`) ?? []
}

type Approvals = Awaited<ReturnType<typeof approvalsOf>>

const latestApproval = (decisions: ApprovalDecision[]): Approved | null => decisions.findLast((d) => d.decision === "approved") ?? null

/**
 * The order's documents: its purchase order (unless deleted), its GRN, and the lines goods are received against: the
 * purchase order's for a local requisition (the requisition's until it has one), the requisition's for an international one.
 */
function documentsOf<I, P extends { isDeleted: boolean; items: unknown[] }, G>(order: {
  isInternational: boolean
  items: I[]
  purchaseOrder: P | null
  goodsReceivedNotes: G[]
}) {
  const purchaseOrder = order.purchaseOrder && !order.purchaseOrder.isDeleted ? order.purchaseOrder : null
  const goodsReceivedNote = order.goodsReceivedNotes[0] ?? null
  const fromRequisition = order.isInternational || !purchaseOrder
  const orderLines: (I | P["items"][number])[] = fromRequisition ? order.items : purchaseOrder.items
  return { purchaseOrder, goodsReceivedNote, orderLines, linesFrom: fromRequisition ? ("requisition" as const) : ("purchaseOrder" as const) }
}

function quantitiesOf({ goodsReceivedNote, orderLines }: {
  goodsReceivedNote: { items: { orderedQuantity: Prisma.Decimal; receivedQuantity: Prisma.Decimal }[] } | null
  orderLines: { quantity: Prisma.Decimal }[]
}) {
  // A GRN holds every order line with what has arrived; before it, nothing has.
  const lineQuantities = goodsReceivedNote
    ? goodsReceivedNote.items.map((item) => ({ ordered: item.orderedQuantity, received: item.receivedQuantity }))
    : orderLines.map((line) => ({ ordered: line.quantity, received: NO_QUANTITY }))
  return {
    ordered: sumQuantities(lineQuantities.map((line) => line.ordered)),
    received: sumQuantities(lineQuantities.map((line) => line.received)),
    // Per line, so a line received over its order (old imported data) doesn't hide another's shortfall.
    outstanding: sumQuantities(lineQuantities.map((line) => Prisma.Decimal.max(0, line.ordered.sub(line.received)))),
  }
}

function toSummary(order: RequisitionWithDocuments, approvals: Approvals) {
  const documents = documentsOf(order)
  const { purchaseOrder, goodsReceivedNote } = documents
  const quantities = quantitiesOf(documents)
  const deliveries = goodsReceivedNote?.deliveries ?? []
  const lifecycle = {
    ...order,
    approved: latestApproval(approvals("INTERNAL_REQUISITIONS", order.id)),
    purchaseOrder: purchaseOrder && { ...purchaseOrder, approved: latestApproval(approvals("PURCHASE_ORDERS", purchaseOrder.id)) },
    goodsReceivedNote: goodsReceivedNote && {
      ...goodsReceivedNote,
      approved: latestApproval(approvals("GOODS_RECEIVED_NOTES", goodsReceivedNote.id)),
    },
  }
  const stage = procurementStage(lifecycle)
  const receivedDates = deliveries.map((d) => d.receivedDate.getTime())
  return {
    id: order.id,
    orderNumber: order.internalRequisitionNumber,
    status: order.status,
    isInternational: order.isInternational,
    createdAt: order.createdAt,
    branchId: order.branchId,
    eta: order.eta,
    supplier: (purchaseOrder ?? order).supplier, // the goods come from the purchase order's supplier
    purchaseOrder,
    goodsReceivedNote,
    supplierInvoiceNumbers: deliveries.flatMap((d) => (d.supplierInvoiceNumber ? [d.supplierInvoiceNumber] : [])),
    quantities,
    lastReceivedDate: receivedDates.length ? new Date(Math.max(...receivedDates)) : null,
    stage,
    steps: procurementSteps(lifecycle, stage),
  }
}

function toDetail(order: RequisitionWithProducts, approvals: Approvals) {
  const { purchaseOrder, goodsReceivedNote, orderLines, linesFrom } = documentsOf(order)
  const received = new Map((goodsReceivedNote?.items ?? []).map((item) => [item.productId, item.receivedQuantity]))
  const priced = new Map((purchaseOrder?.items ?? []).map((item) => [item.productId, item]))
  return {
    ...toSummary(order, approvals),
    creator: order.creator,
    cancelReason: order.cancelReason,
    cancelledAt: order.cancelledAt,
    approvals: [
      ...approvals("INTERNAL_REQUISITIONS", order.id).map((a) => ({ ...a, document: "requisition" as const })),
      ...(purchaseOrder ? approvals("PURCHASE_ORDERS", purchaseOrder.id) : []).map((a) => ({ ...a, document: "purchaseOrder" as const })),
      ...(goodsReceivedNote ? approvals("GOODS_RECEIVED_NOTES", goodsReceivedNote.id) : []).map((a) => ({ ...a, document: "goodsReceivedNote" as const })),
    ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    deliveries: goodsReceivedNote?.deliveries ?? [],
    lines: orderLines.map((line) => {
      const receivedQuantity = received.get(line.productId) ?? NO_QUANTITY
      const poLine = linesFrom === "purchaseOrder" ? priced.get(line.productId) : undefined
      return {
        lineNo: line.lineNo,
        productId: line.productId,
        sku: line.product.sku,
        title: line.product.title,
        orderedQuantity: line.quantity,
        receivedQuantity,
        outstandingQuantity: Prisma.Decimal.max(0, line.quantity.sub(receivedQuantity)),
        unitPrice: poLine?.unitPrice ?? null,
        lineTotal: poLine?.lineTotal ?? null,
      }
    }),
    linesFrom,
  }
}

export async function listProcurementOrders({ q, sort, show, branch, ...page }: ListProcurementOrdersQuery) {
  const { timezone } = await getSettings()
  const filter = { search: parseOrderSearch(q), sort, show, branchId: branch, timezone }
  return paginate(
    page,
    async (args) => {
      const ids = await findProcurementOrderIds(filter, args)
      const orders = await db.internalRequisition.findMany({ where: { id: { in: ids } }, include: summaryInclude })
      const approvals = await approvalsOf(orders)
      const ordersById = new Map(orders.map((order) => [order.id, order]))
      // In the page's order, which findMany doesn't keep.
      return ids.flatMap((id) => {
        const order = ordersById.get(id)
        return order ? [toSummary(order, approvals)] : []
      })
    },
    () => countProcurementOrders(filter),
  )
}

export async function getProcurementOrder(id: number) {
  const order = await db.internalRequisition.findUnique({ where: { id }, include: detailInclude })
  if (!order || order.isDeleted) throw new NotFoundError("Procurement order", String(id))
  return toDetail(order, await approvalsOf([order]))
}
