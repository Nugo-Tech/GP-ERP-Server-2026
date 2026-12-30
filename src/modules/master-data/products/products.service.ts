import type { Prisma, Product } from "#generated/prisma/client.js"
import { db } from "#core/db.js"
import { BadRequestError, NotFoundError } from "#http/errors.js"
import { type SyncQuery, paginate, selectOf, syncWindow } from "#http/pagination.js"
import { NO_QUANTITY } from "#money/quantities.js"
import type { Actor } from "#security/auth.plugin.js"
import { stockLevelsOnHand, withStockOnHand } from "#modules/warehouse/stock/stock.service.js"
import { ProductHasFractionsError, ProductHasStockError } from "./products.errors.js"
import { assertFractionsAllowed } from "./products.rules.js"
import type { CreateProductBody, ListProductsQuery, UpdateProductBody } from "./products.schema.js"
import { productRow } from "./products.schema.js"

// Product holds the current price, cost and stock; every change to them is also recorded as a movement, in the same
// transaction, so the movement tables are the full history and the product row is always their latest value. Price
// and cost change on the product form; stock only through documents (GRNs, invoices) and stock adjustments
// (products.service.adjustments.ts). The tracking type can change at any time: document lines keep the one they were made
// with (docs/plans/serial-numbers.md §C).
// Every product returned carries its on hand per warehouse (`stockOnHand`), read through the stockLevels relation.

/** For a full product: `include` it, then pass the product through withStockOnHand. */
const withStockLevels = { stockLevels: stockLevelsOnHand } satisfies Prisma.ProductInclude

/** A row of the list every client keeps (productRow). */
const rowSelect = { ...selectOf(productRow.omit({ stockOnHand: true })), stockLevels: stockLevelsOnHand } satisfies Prisma.ProductSelect

export function listProducts({ sku, categoryId, includeDeleted, ...page }: ListProductsQuery) {
  const where: Prisma.ProductWhereInput = {
    ...(sku && { sku: { contains: sku, mode: "insensitive" } }),
    ...(categoryId && { categoryId }),
    ...(!includeDeleted && { isDeleted: false }),
  }
  return paginate(
    page,
    async (args) => (await db.product.findMany({ where, include: withStockLevels, orderBy: { createdAt: "desc" }, ...args })).map(withStockOnHand),
    () => db.product.count({ where }),
  )
}

/** The list every client keeps: every live row, or the rows changed since its last sync (pagination.ts → Sync). */
export async function syncProducts(query: SyncQuery) {
  const { where, syncedAt } = await syncWindow(query)
  const rows = await db.product.findMany({ where, select: rowSelect, orderBy: { createdAt: "desc" } })
  return { rows: rows.map(withStockOnHand), syncedAt }
}

/**
 * Just these products, e.g. the ones a live `product` event named. Deleted ones too (`isDeleted`), so a client
 * keeping the list can take them out.
 */
export async function listProductsByIds(ids: string[]) {
  const rows = await db.product.findMany({ where: { id: { in: ids } }, select: rowSelect, orderBy: { id: "asc" } })
  return rows.map(withStockOnHand)
}

export async function getProduct(id: string) {
  const product = await db.product.findUnique({ where: { id }, include: withStockLevels })
  if (!product) throw new NotFoundError("Product", id)
  return withStockOnHand(product)
}

export async function createProduct(data: CreateProductBody, actor: Actor) {
  assertFractionsAllowed(data)
  await assertActiveCategory(data.categoryId)
  return db.$transaction(async (tx) => {
    const product = await tx.product.create({ data: { ...data, createdBy: actor.id }, include: withStockLevels })
    await recordMovements(tx, null, product, actor, "Opening values")
    return withStockOnHand(product)
  })
}

// Duplicate sku → P2002 → 409 (platform/http/error-handler.plugin.ts).
export async function updateProduct(id: string, data: UpdateProductBody, actor: Actor) {
  if (data.categoryId) await assertActiveCategory(data.categoryId)
  return db.$transaction(async (tx) => {
    // Locks the row, so two edits at once can't both record the same "previous" value.
    await tx.$executeRaw`SELECT 1 FROM "Product" WHERE id = ${id} FOR UPDATE`
    const before = await tx.product.findUnique({ where: { id } })
    if (!before) throw new NotFoundError("Product", id)
    if (data.isDeleted === true && !before.isDeleted) await assertNoStock(tx, before)
    const soldInFractions = data.soldInFractions ?? before.soldInFractions
    assertFractionsAllowed({ trackingType: data.trackingType ?? before.trackingType, soldInFractions })
    if (before.soldInFractions && !soldInFractions) await assertWholeStock(tx, before)
    const product = await tx.product.update({
      where: { id },
      data: { ...data, modifiedBy: actor.id, modifiedAt: new Date() },
      include: withStockLevels,
    })
    await recordMovements(tx, before, product, actor, "Edited on the product form")
    return withStockOnHand(product)
  })
}

/**
 * Refuses deleting a product that still holds stock (on hand in any warehouse, which includes what is committed or
 * reserved, or in transit). Runs under the product's row lock, which every stock movement takes too.
 */
export async function assertNoStock(tx: Prisma.TransactionClient, product: Pick<Product, "id" | "sku" | "stockInTransit">) {
  const { _sum } = await tx.stockLevel.aggregate({ where: { productId: product.id }, _sum: { onHand: true } })
  const onHand = _sum.onHand ?? NO_QUANTITY
  if (onHand.gt(0) || product.stockInTransit.gt(0)) throw new ProductHasStockError(product.sku, onHand.toNumber(), product.stockInTransit.toNumber())
}

/** Refuses while any stock figure of the product isn't whole. Runs under the product's row lock, like assertNoStock. */
async function assertWholeStock(tx: Prisma.TransactionClient, product: Product) {
  const levels = await tx.stockLevel.findMany({ where: { productId: product.id }, select: { onHand: true, reserved: true } })
  const figures = [product.stockAvailable, product.stockCommitted, product.stockInTransit, ...levels.flatMap((level) => [level.onHand, level.reserved])]
  if (figures.some((figure) => !figure.isInteger())) throw new ProductHasFractionsError(product.sku)
}

/** Products are never deleted: they're deactivated, so their history stays. `PATCH { isDeleted: false }` restores one. */
export async function deleteProduct(id: string, actor: Actor) {
  await updateProduct(id, { isDeleted: true }, actor)
}

/**
 * Writes a movement for each of price and cost that differs between `before` (null = new product) and `after`.
 * `actor.id` null = the system (e.g. a product created by the Contentful sync).
 */
export async function recordMovements(tx: Prisma.TransactionClient, before: Product | null, after: Product, actor: { id: string | null }, remarks: string) {
  const audit = { productId: after.id, remarks, createdBy: actor.id }
  if (!before || !after.price.equals(before.price)) {
    await tx.priceMovement.create({ data: { ...audit, previousPrice: before?.price ?? null, price: after.price } })
  }
  if (!before || !after.cost.equals(before.cost)) {
    await tx.costMovement.create({ data: { ...audit, previousCost: before?.cost ?? null, cost: after.cost } })
  }
}

async function assertActiveCategory(id: string) {
  const category = await db.category.findUnique({ where: { id }, select: { isDeleted: true } })
  if (!category || category.isDeleted) throw new BadRequestError(`Category ${id} doesn't exist or is deleted`)
}
