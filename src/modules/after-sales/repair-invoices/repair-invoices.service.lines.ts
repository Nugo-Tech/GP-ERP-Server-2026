import { Prisma } from "#generated/prisma/client.js"
import { BadRequestError, ForbiddenError } from "#http/errors.js"
import type { PermissionKey } from "#security/permissions.js"
import { lineAmounts, roundMoney } from "#money/lineAmounts.js"
import type { Tx } from "./repair-invoices.service.jobs.js"
import { changesPrices, partPrices, type PartPrice } from "./repair-invoices.rules.js"

/** What decides whether the prices may be changed (changesPrices): the charge sent and kept, and the key it needs. */
export interface PriceGuard {
  charge: Prisma.Decimal | undefined
  keptCharge: Prisma.Decimal
  key: PermissionKey
  granted: readonly PermissionKey[]
}

/** The repair's spare parts, in their order. */
export function partsOf(tx: Tx, repairId: number) {
  return tx.repairPart.findMany({
    where: { repairId, isDeleted: false },
    orderBy: { lineNo: "asc" },
    select: {
      productId: true,
      quantity: true,
      trackingType: true,
      product: { select: { title: true, price: true, cost: true, warrantyMonths: true } },
    },
  })
}

/**
 * Each spare part of the repair with its line, as a repair invoice and a repair quotation both have it: the quantity
 * used, the price (partPrices), the product's title and cost, the VAT rate, no discount, and its amounts as a sales
 * line has them. 403 when they or the service charge change the prices and the user may not (changesPrices).
 */
export async function priceParts(
  tx: Tx,
  repairId: number,
  sent: readonly PartPrice[],
  current: readonly PartPrice[],
  taxRate: Prisma.Decimal,
  guard: PriceGuard,
) {
  const parts = await partsOf(tx, repairId)
  const productPrices = parts.map((part) => ({ productId: part.productId, price: part.product.price }))
  const priced = partPrices(productPrices, sent, current)
  if ("problem" in priced) throw new BadRequestError(priced.problem, { fields: { prices: priced.problem } })
  if (changesPrices(productPrices, sent, current, guard.charge, guard.keptCharge) && !guard.granted.includes(guard.key)) {
    throw new ForbiddenError(
      guard.key,
      "You may not change the prices: the parts keep their price and the repair its service charge. Ask someone who may",
    )
  }

  return parts.map((part, index) => {
    const linePricing = {
      quantity: part.quantity,
      unitPrice: roundMoney(priced.prices[index]!),
      discountType: "none" as const,
      discountValue: new Prisma.Decimal(0),
      taxRate,
    }
    const line = {
      lineNo: index + 1,
      productId: part.productId,
      description: part.product.title,
      unitCost: part.product.cost,
      ...linePricing,
      ...lineAmounts(linePricing),
    }
    return { part, line }
  })
}

/** The invoice's lines: priceParts, with the product's warranty and the part's tracking type. */
export async function buildLines(...args: Parameters<typeof priceParts>) {
  const priced = await priceParts(...args)
  return priced.map(({ part, line }) => ({ ...line, warrantyMonths: part.product.warrantyMonths, trackingType: part.trackingType }))
}
