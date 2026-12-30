import { Prisma, type GoodsReceivedNoteStatus } from "#generated/prisma/client.js"
import { NO_QUANTITY } from "#money/quantities.js"
import type { StockChange } from "#modules/warehouse/stock/stock.service.js"

// Pure GRN rules: no database.

/** Nothing of these is in stock yet, so they can still be cancelled (decision 6). */
export const NOT_IN_STOCK_STATUSES = ["draft", "pending", "approved", "rejected"] as const

export const EDITABLE_STATUSES = [...NOT_IN_STOCK_STATUSES, "partiallyCompleted"] as const

/**
 * The status after a delivery is entered or edited. An approval covers what the approver saw: other quantities or
 * another warehouse take a pending or approved GRN back to draft, to be submitted again. Once goods are in stock the
 * GRN has been approved for good (decision 7).
 */
export function statusAfterEdit(status: GoodsReceivedNoteStatus, goodsChanged: boolean): GoodsReceivedNoteStatus {
  if (status === "rejected") return "draft"
  if ((status === "pending" || status === "approved") && goodsChanged) return "draft"
  return status
}

/** Short −N or Excess +N of a line: any quantity may arrive. */
export function lineBalance(orderedQuantity: Prisma.Decimal, receivedQuantity: Prisma.Decimal) {
  return {
    shortQuantity: Prisma.Decimal.max(0, orderedQuantity.sub(receivedQuantity)),
    excessQuantity: Prisma.Decimal.max(0, receivedQuantity.sub(orderedQuantity)),
  }
}

/**
 * The stock an edit of a delivery already in stock moves: moved to another warehouse, everything comes out of the old
 * one and goes into the new one; otherwise only each product's difference comes out or goes in.
 */
export function stockToFollow(before: readonly StockChange[], after: readonly StockChange[], warehouseChanged: boolean) {
  if (warehouseChanged) return { takeBack: [...before], putIn: [...after] }
  const productIds = [...new Set([...before, ...after].map((change) => change.productId))]
  const quantityIn = (changes: readonly StockChange[], productId: string) =>
    new Prisma.Decimal(changes.find((change) => change.productId === productId)?.quantity ?? NO_QUANTITY)
  const differences = productIds.map((productId) => ({ productId, difference: quantityIn(after, productId).sub(quantityIn(before, productId)) }))
  return {
    takeBack: differences.filter((d) => d.difference.lt(0)).map((d) => ({ productId: d.productId, quantity: d.difference.neg() })),
    putIn: differences.filter((d) => d.difference.gt(0)).map((d) => ({ productId: d.productId, quantity: d.difference })),
  }
}
