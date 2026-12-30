import type { Prisma, StockTransferStatus } from "#generated/prisma/client.js"
import { NO_QUANTITY } from "#money/quantities.js"
import type { StockChange } from "#modules/warehouse/stock/stock.service.js"

/** While a transfer is in one of these, its lines hold their stock: reserved until sent, in transit until received. */
export const holdingStatuses: StockTransferStatus[] = ["pending", "approved", "inTransit"]

/** What a transfer line moves: a product's available stock, or what an invoice has committed of it. */
export interface TransferLine {
  productId: string
  quantity: Prisma.Decimal
  invoiceId: number | null
}

/** What a pending transfer must give back (`less`) and reserve (`more`) to go from `held` to `wanted`, per product and invoice. */
export function reservationDifference(held: readonly TransferLine[], wanted: readonly TransferLine[]) {
  const key = (line: TransferLine) => `${line.productId}|${line.invoiceId ?? ""}`
  const totals = new Map<string, TransferLine>()
  for (const line of held) totals.set(key(line), { ...line, quantity: (totals.get(key(line))?.quantity ?? NO_QUANTITY).sub(line.quantity) })
  for (const line of wanted) totals.set(key(line), { ...line, quantity: (totals.get(key(line))?.quantity ?? NO_QUANTITY).add(line.quantity) })
  const changes = [...totals.values()]
  return {
    less: changes.filter((line) => line.quantity.lt(0)).map((line) => ({ ...line, quantity: line.quantity.neg() })),
    more: changes.filter((line) => line.quantity.gt(0)),
  }
}

/** One change per product, quantities added up (the stock module takes each product once per movement). */
export function changesByProduct(lines: readonly { productId: string; quantity: Prisma.Decimal }[]): StockChange[] {
  const totals = new Map<string, Prisma.Decimal>()
  for (const { productId, quantity } of lines) totals.set(productId, (totals.get(productId) ?? NO_QUANTITY).add(quantity))
  return [...totals].map(([productId, quantity]) => ({ productId, quantity }))
}
