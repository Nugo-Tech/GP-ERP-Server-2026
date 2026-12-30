import { Prisma } from "#generated/prisma/client.js"
import { BadRequestError } from "#http/errors.js"

// Quantities are Decimal(12, 2): 1.5 m of cable is a quantity. Work with them as with money: Prisma.Decimal arithmetic
// (add, sub, eq, gt), never JS numbers, and never < or === on two Decimals (both compile, and compare text or objects).

export const NO_QUANTITY = new Prisma.Decimal(0)

export const sumQuantities = (quantities: readonly (Prisma.Decimal | number)[]) =>
  quantities.reduce<Prisma.Decimal>((total, quantity) => total.add(quantity), NO_QUANTITY)

/**
 * Only a product with "Sold in fractions" may have decimals in a quantity (docs/database.md → Quantities). Called by
 * every document that takes quantities, so the user hears it while typing the document, and by the stock module.
 */
export function assertQuantityFits(product: { sku: string; soldInFractions: boolean }, quantity: Prisma.Decimal) {
  if (!product.soldInFractions && !quantity.isInteger()) {
    throw new BadRequestError(`${product.sku} is sold in whole units, so its quantity can't be ${quantity.abs()}. To sell parts of a unit, tick "Sold in fractions" on the product.`)
  }
}
